/**
 * Morphit chat — structured payload encode/decode (Phase F).
 *
 * Buyers and sellers exchange receiving addresses for the traded
 * asset (BTC, XMR, BLURT, USDT, USDC, DAI, BCH, LTC, DASH, DOGE, ZEC, ARRR, DCR, SOL, ETH, XRP, ECX, HIVE, STEEM, BTS) and "funds sent"
 * acknowledgments inside encrypted chat messages.  The chat layer
 * below this module treats the inner plaintext as an opaque
 * string — encryption, broadcast, and indexer storage don't care
 * about its shape.  This module is the structured shape that
 * rides inside the plaintext.
 *
 * ─── Wire format ───────────────────────────────────────────────
 *
 * Inside the encrypted plaintext, structured messages are JSON.
 * Plain-text user messages stay as-is — the renderer attempts
 * JSON.parse and falls back to plaintext rendering when parse
 * fails or the parsed object doesn't shape-match.
 *
 * Address handoff:
 *   {
 *     "v": 1,
 *     "kind": "morphit_addr",
 *     "method": "btc" | "xmr",
 *     "address": string,
 *     "amount"?: string,         // e.g. "0.005"
 *     "order_permlink"?: string, // pin to a specific trade
 *     "note"?: string            // optional free-text, ≤100 chars
 *   }
 *
 * Funds-sent acknowledgment:
 *   {
 *     "v": 1,
 *     "kind": "morphit_funds_sent",
 *     "method": "btc" | "xmr",
 *     "txid": string,
 *     "amount"?: string,
 *     "order_permlink"?: string,
 *     "note"?: string
 *   }
 *
 * ─── Validation philosophy ────────────────────────────────────
 *
 * We do CHEAP SHAPE checks here: regex against known address
 * formats, length bounds, charset.  We do NOT verify
 * checksums (Base58Check for BTC P2PKH/P2SH, bech32 for SegWit,
 * monero crypto-checksum for XMR).  Reasons:
 *
 *   1. Bundle size.  bitcoinjs-lib + monero-js add ~300kB to
 *      the chat chunk on top of libsodium's ~250kB; we already
 *      lazy-load chat to keep the inbox tiny, so doubling its
 *      chunk would walk back the Phase E.5 wins.
 *
 *   2. The paying wallet checks most formats.  For checksummed
 *      formats (Base58Check, bech32, Monero, mixed-case EIP-55) a
 *      typo'd address is a wallet rejection, not a lost payment.
 *      NOT for all: Solana addresses (and SPL tokens) carry no
 *      checksum, and an all-lowercase EVM address skips EIP-55,
 *      so a typo there that keeps the shape sends funds to a
 *      wrong address.  Copy-paste, and the QR code, matter there.
 *
 *   3. The cheap shape check still catches the most likely class
 *      of error (paste went wrong, truncated address, mistyped
 *      prefix) before the message leaves the sender's composer.
 *
 * ─── Versioning ───────────────────────────────────────────────
 *
 * `v: 1` is the only currently-defined version.  Future schema
 * changes (new fields, new kinds) bump v.  Decoders MUST
 * gracefully handle v > known: render as plaintext fallback so
 * older clients don't crash on newer messages.  We expose the
 * `decodePayload` return type with this distinction so callers
 * can render appropriately.
 */

/** per-network address/txid cross-validators
 *  imported from the canonical networks module.  Used by the
 *  decoder to defend against hostile peers sending a mismatched
 *  `network` + `address` combination (asset-wide shape passes
 *  but per-network shape fails).  networks.ts has no imports
 *  itself, so no circular-dep risk. */
import type { AssetTicker, SameTickerSet } from '@morphit/asset-registry';
import {
	validateUsdtAddress,
	validateUsdtTxid,
	validateUsdcAddress,
	validateUsdcTxid,
	validateDaiAddress,
	validateDaiTxid,
	type UsdtNetwork,
	type UsdcNetwork,
	type DaiNetwork
} from '$lib/assets/networks';

const MAX_NOTE_LEN = 100;
const MAX_AMOUNT_LEN = 32; // "1234567890.123456789" is plenty

/** BTC mainnet address regexes. Cheap shape check only — no
 *  checksum verify (see module header). */
// P2PKH: starts with 1, length 26-35, base58 alphabet (no 0,O,I,l).
const BTC_P2PKH_RE = /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/;
// P2SH: starts with 3, same charset.
const BTC_P2SH_RE = /^3[1-9A-HJ-NP-Za-km-z]{25,34}$/;
// Bech32 (SegWit v0+v1): bc1, lowercase letters + digits except
// 1, b, i, o.  v0 = 42 chars total, v1 (taproot) = 62 chars total.
const BTC_BECH32_RE = /^bc1[023456789acdefghjklmnpqrstuvwxyz]{6,87}$/;

/** XMR mainnet address regexes. */
// Standard: starts with 4, base58 alphabet, exactly 95 chars.
const XMR_STANDARD_RE = /^4[0-9AB][1-9A-HJ-NP-Za-km-z]{93}$/;
// Subaddress: starts with 8, exactly 95 chars.
const XMR_SUBADDRESS_RE = /^8[0-9A-B][1-9A-HJ-NP-Za-km-z]{93}$/;
// Integrated address: starts with 4, exactly 106 chars.  Includes
// 8-byte payment ID encoded in the address.  The network byte for
// integrated mainnet (19) differs from standard mainnet (18), so
// the 2nd-char constraint of standard addresses ([0-9AB]) doesn't
// hold here — real integrated addresses begin with patterns like
// `4L`, `4Lj`, etc.  Just require length + base58 alphabet.
const XMR_INTEGRATED_RE = /^4[1-9A-HJ-NP-Za-km-z]{105}$/;

/** BTC txid: 64 lowercase hex chars (sha256d of the transaction). */
const BTC_TXID_RE = /^[0-9a-f]{64}$/;
/** XMR txid: 64 lowercase hex chars (Keccak-256 of tx data). */
const XMR_TXID_RE = /^[0-9a-f]{64}$/;
/** BLURT txid: 40 lowercase hex chars (Steem/Hive convention —
 *  truncated SHA-256 of the serialized transaction). */
const BLURT_TXID_RE = /^[0-9a-f]{40}$/;

/** BCH mainnet address regexes (BCH addition).
 *  Accept both CashAddr (modern BCH standard) and legacy P2PKH/
 *  P2SH (still emitted by some BCH wallets).  See the canonical
 *  registry's BCH addressShape doc-comment for full rationale. */
// CashAddr WITH `bitcoincash:` prefix: 12-char prefix + 42-char
// body (q or p start + 41 lowercase base32 chars).
const BCH_CASHADDR_PREFIXED_RE = /^bitcoincash:[qp][a-z0-9]{41}$/;
// CashAddr WITHOUT prefix: same 42-char body alone.  Most modern
// BCH wallets emit this form by default.
const BCH_CASHADDR_BARE_RE = /^[qp][a-z0-9]{41}$/;
// Legacy P2PKH: starts with 1, 26-35 chars total (same shape as
// BTC legacy — chain history before the 2017 fork shares it).
const BCH_LEGACY_P2PKH_RE = /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/;
// Legacy P2SH: starts with 3, same charset.
const BCH_LEGACY_P2SH_RE = /^3[1-9A-HJ-NP-Za-km-z]{25,34}$/;

/** BCH txid: 64 lowercase hex chars (sha256d of the transaction —
 *  same hash function as BTC). */
const BCH_TXID_RE = /^[0-9a-f]{64}$/;

/** LTC address regexes.
 *  LTC has three address-shape eras:
 *  (1) Legacy P2PKH starting with `L` (unambiguous with BTC's `1`).
 *  (2) Legacy P2SH — two variants: modern `M`-prefix (introduced
 *      2017 to disambiguate) and deprecated `3`-prefix (still
 *      valid on the LTC chain; BTC-shape ambiguous — see
 *      ADR-0025 §4 for the accepted tradeoff matching ADR-0024 §4
 *      for BCH).  Recipient wallet does chain-binding on receive.
 *  (3) Bech32 / Bech32m with `ltc1` prefix (segwit + taproot).
 *  Permissive shape check — not a checksum. */
const LTC_LEGACY_P2PKH_RE = /^L[1-9A-HJ-NP-Za-km-z]{25,34}$/;
const LTC_LEGACY_P2SH_M_RE = /^M[1-9A-HJ-NP-Za-km-z]{25,34}$/;
const LTC_LEGACY_P2SH_3_RE = /^3[1-9A-HJ-NP-Za-km-z]{25,34}$/;
const LTC_BECH32_RE = /^ltc1[02-9ac-hj-np-z]{6,87}$/;

/** LTC txid: 64 lowercase hex chars (sha256d, same as BTC/BCH). */
const LTC_TXID_RE = /^[0-9a-f]{64}$/;

/** DASH address regex.  Two formats coexist on the chain:
 *
 *  (1) P2PKH — starts with `X`, base58, 34 chars total.  Most
 *      DASH addresses in the wild use this form.
 *  (2) P2SH — starts with `7`, base58, 34 chars total.  Multisig
 *      and smart-contract addresses; rarer in P2P trading flow.
 *
 *  Both share the same length and base58 alphabet — the version
 *  byte distinguishes them.  Dash deliberately chose `X`/`7`
 *  prefixes to be unambiguous with BTC's `1`/`3` (no cross-chain
 *  mis-send shape collision).  There's no bech32-equivalent
 *  native to Dash — the chain stayed on base58 throughout its
 *  evolution.
 *
 *  Permissive shape check — not a checksum (recipient wallet
 *  does chain-binding on receive). */
const DASH_P2PKH_RE = /^X[1-9A-HJ-NP-Za-km-z]{33}$/;
const DASH_P2SH_RE = /^7[1-9A-HJ-NP-Za-km-z]{33}$/;

/** DASH txid: 64 lowercase hex chars (sha256d, same as BTC family). */
const DASH_TXID_RE = /^[0-9a-f]{64}$/;

/** DOGE address.  Two formats:
 *  - P2PKH (overwhelmingly common): `D` + 33 base58 chars
 *    (version byte 0x1E).
 *  - P2SH (multi-sig, rare on DOGE): `9` or `A` + 33 base58 chars
 *    (version byte 0x16).
 *  No bech32 — Dogecoin Core has not activated segwit as of
 *  2026-05; the chain stayed on pre-segwit legacy semantics.
 *  Permissive shape check — not a checksum (recipient wallet
 *  does chain-binding on receive). */
const DOGE_P2PKH_RE = /^D[1-9A-HJ-NP-Za-km-z]{33}$/;
const DOGE_P2SH_RE = /^[9A][1-9A-HJ-NP-Za-km-z]{33}$/;

/** DOGE txid: 64 lowercase hex chars (sha256d, same as BTC family). */
const DOGE_TXID_RE = /^[0-9a-f]{64}$/;

/** ZEC address.  Four formats coexist:
 *
 *  - t1 (transparent P2PKH): base58, `t1` prefix + 33 base58 chars
 *    = 35 chars total.  Looks like a Bitcoin legacy address.
 *  - t3 (transparent P2SH, multi-sig): base58, `t3` prefix + 33
 *    base58 chars = 35 chars total.
 *  - zs1 (Sapling shielded): bech32, `zs1` prefix + 75 bech32
 *    data chars = 78 chars total.  Uses zero-knowledge proofs to
 *    hide sender/recipient/amount.
 *  - u1 (Unified Address, bundles Orchard receivers + optional
 *    Sapling/transparent): bech32m, `u1` prefix + variable
 *    length, typically 90–300 chars depending on what's bundled.
 *
 *  Per-address privacy: senders and receivers pick the address
 *  type that matches their preferred posture.  All four are
 *  first-class on the protocol.  Permissive shape check;
 *  chain-binding happens on the receiving wallet side.
 *
 *  Bech32 alphabet excludes `1`, `b`, `i`, `o` to avoid visual
 *  ambiguity (we use [02-9ac-hj-np-z] for the bech32 data
 *  portion, matching the LTC MWEB pattern).
 */
const ZEC_T_RE = /^t[13][1-9A-HJ-NP-Za-km-z]{33}$/;
const ZEC_ZS_RE = /^zs1[02-9ac-hj-np-z]{75}$/;
const ZEC_U_RE = /^u1[02-9ac-hj-np-z]{30,300}$/;

/** ZEC txid: 64 lowercase hex chars.  Both transparent and
 *  shielded transactions surface a 64-char hex txid on chain;
 *  shielded inputs/outputs are hidden inside the tx but the
 *  txid itself is canonical and shareable. */
const ZEC_TXID_RE = /^[0-9a-f]{64}$/;

/** ARRR address.  Pirate Chain forked from
 *  the Zcash codebase and ships chain-level default-shielded
 *  transactions.  Two address formats receive, both shielded:
 *
 *  - `zs1` (Sapling): bech32, `zs1` prefix + 75 bech32
 *    data chars = 78 chars total.
 *  - `pirate1` (Ironwood, Pirate Chain 6.0, mainnet since
 *    2026-10-03): bech32, `pirate1` prefix + 75 bech32 data
 *    chars = 82 chars total.
 *
 *  No transparent (t1/t3) format — Pirate Chain forcibly
 *  migrated all transparent funds to the shielded pool early
 *  in the chain's life.  No Unified Address (u1) format.
 *
 *  A `zs1` address is visually indistinguishable from a Zcash
 *  Sapling one; context (order asset field, instance config)
 *  disambiguates which chain receives the transaction.  A
 *  `pirate1` address is Pirate Chain's alone.
 *
 *  Permissive shape check; chain-binding happens on the
 *  receiving wallet side.  Bech32 alphabet excludes `1`, `b`,
 *  `i`, `o` to avoid visual ambiguity (we use [02-9ac-hj-np-z]
 *  for the data portion, matching the LTC MWEB / ZEC Sapling
 *  patterns).
 */
const ARRR_ZS_RE = /^zs1[02-9ac-hj-np-z]{75}$/;
const ARRR_IRONWOOD_RE = /^pirate1[02-9ac-hj-np-z]{75}$/;

/** ARRR txid: 64 lowercase hex chars.  Same shape as ZEC and
 *  the BTC family on the wire; shielded payload is hidden inside
 *  the tx but the txid itself is canonical and shareable. */
const ARRR_TXID_RE = /^[0-9a-f]{64}$/;

/** DCR address.  Decred uses base58check
 *  with two address types for receiving payments:
 *
 *  - `Ds` P2PKH-Secp256k1: bech58check, `Ds` prefix + 33 base58
 *    data chars = 35 chars total.  Most common receive format.
 *  - `Dc` P2SH: same shape but `Dc` prefix.  Used for multisig
 *    and escrow scripts.
 *
 *  Other prefixes (`Dp` extended pubkey, `Dr` extended privkey,
 *  `De` Edwards-curve) are NOT used for receiving regular
 *  payments — they would be incorrect to share as trade
 *  destinations and are rejected by this regex.
 *
 *  Permissive shape check; chain-binding happens on the receiving
 *  wallet side.  Base58 alphabet excludes `0`, `O`, `I`, `l` to
 *  avoid visual ambiguity (we use [1-9A-HJ-NP-Za-km-z] for the
 *  data portion, matching the BTC/DASH/DOGE/ZEC-transparent
 *  patterns).
 */
const DCR_RE = /^D[sc][1-9A-HJ-NP-Za-km-z]{33}$/;

/** DCR txid: 64 lowercase hex chars.  Same shape as the BTC
 *  family — Decred forked from a Bitcoin-derived codebase and
 *  inherited the SHA-256 32-byte txid convention. */
const DCR_TXID_RE = /^[0-9a-f]{64}$/;

/** SOL address.  Solana public keys are 32
 *  bytes encoded as base58, surfacing as 32-44 character strings
 *  (most addresses are exactly 44 chars but length varies based
 *  on leading-zero byte count of the key material).
 *
 *  Same character class as USDT and USDC SPL token-account
 *  addresses — context disambiguates at the order layer via the
 *  asset field (LL #50 same-format-different-chain pattern,
 *  covered by address-shape-overlap-smoke; a later change adds SOL
 *  specimens to that smoke's allowlist).
 *
 *  PROGRAM-DERIVED ADDRESSES (PDAs) match this regex but are
 *  off-curve — they have no associated private key and can only
 *  be controlled by the owning on-chain program.  Sending SOL to
 *  a PDA generally works at the protocol level but the recipient
 *  cannot move funds out unless the program has a withdraw
 *  instruction.  Morphit accepts the shape; receiver-side wallet
 *  UX is responsible for PDA-destination warnings.
 *
 *  WRAPPED SOL (wSOL) addresses use the mint
 *  `So11111111111111111111111111111111111111112` — those are
 *  SPL-token forms for DEX interoperability, not regular receive
 *  addresses.  Morphit users trade native SOL.
 */
const SOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** SOL txid.  Solana transaction signatures
 *  are 64 bytes encoded as base58, surfacing as 87-88 char
 *  strings.  Notably DIFFERENT from the BTC family's 64-hex
 *  format — Solana uses base58 throughout (addresses,
 *  signatures, mint addresses). */
const SOL_TXID_RE = /^[1-9A-HJ-NP-Za-km-z]{87,88}$/;

/** ETH address.  Ethereum addresses are
 *  20-byte hex with 0x prefix — exactly 42 chars total.  Both
 *  lowercase and EIP-55 mixed-case checksum forms accepted.
 *
 *  SAME shape as USDT-ERC20, USDC-ERC20, DAI-ERC20, USDC-Base,
 *  USDC-Polygon, USDC-Arbitrum, DAI-Polygon, DAI-Arbitrum,
 *  DAI-Base — every EVM token-account address.
 *  address-shape-overlap-smoke extended with ETH
 *  specimens; the asset field (and network field for multi-
 *  network assets) disambiguates per LL #50.
 *
 *  CONTRACT-ADDRESS DESTINATIONS match this regex but are
 *  smart-contract accounts not EOAs.  Sending ETH to a contract
 *  without a payable receive()/fallback() function may revert.
 *  Morphit accepts the shape; receiver-side wallet UX is
 *  responsible for contract-destination warnings.
 *
 *  ENS NAMES (alice.eth) NOT accepted — Morphit requires raw
 *  0x addresses to avoid centralized RPC dependency for ENS
 *  resolution (violates distributed-no-SPOF design priority).
 */
const ETH_RE = /^0x[a-fA-F0-9]{40}$/;

/** ETH txid.  Ethereum transaction hashes are
 *  32 bytes hex with 0x prefix — exactly 66 chars (or 64 hex
 *  chars without prefix).  SAME shape as the EVM stablecoin
 *  txid forms (USDT-ERC20, USDC-ERC20, DAI-ERC20, USDC-Base,
 *  etc).  Asset field disambiguates at order layer. */
const ETH_TXID_RE = /^(0x)?[a-fA-F0-9]{64}$/;

/** XRP address.  XRPL addresses start with
 *  'r' followed by 24-34 base58 chars.  XRPL's base58 alphabet
 *  is technically different from Bitcoin's (some chars are
 *  swapped) but the Bitcoin charset is a superset.
 *
 *  DESTINATION TAGS: XRPL has a 32-bit integer destination tag that
 *  exchanges use to route XRP to user accounts under their omnibus
 *  wallet.  Morphit does NOT carry one: the address payload has no
 *  tag field and the `ripple:` URI never includes `dt=`.  Sending to
 *  an exchange-hosted address that requires a tag, without it,
 *  practically loses the funds (recoverable via exchange support at
 *  best) — so an XRP address shared here must be one that needs no
 *  tag (a self-custody wallet).
 *
 *  RESERVE REQUIREMENT: XRPL accounts need ≥1 XRP base reserve
 *  to exist.  Sending less to a never-funded address fails.
 *
 *  Address-prefix 'r' is unique among Morphit assets — no other
 *  asset starts with 'r' as its required first character.
 */
const XRP_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

/** XRP txid.  XRPL transaction hashes are 256-
 *  bit (32 bytes) hex, conventionally uppercase but case-
 *  insensitive on the chain.  64 hex chars, NO 0x prefix.  Same
 *  shape as BTC family but XRPL convention is uppercase. */
const XRP_TXID_RE = /^[a-fA-F0-9]{64}$/;

/** BLURT "address" is actually a Blurt account name — the
 *  recipient field in a transfer op.  Uses the same canonical
 *  account-name regex as the rest of Morphit (post chat-audit
 *  C-19 fix): lowercase letter start, lowercase + digit + dot
 *  + dash interior, 3..16 chars, dots allowed for multi-segment
 *  names.  The chain enforces stricter rules (no consecutive
 *  dots etc.) but the user's wallet does the final validation
 *  when they actually send. */
const BLURT_ACCOUNT_RE = /^[a-z][a-z0-9.-]{1,14}[a-z0-9]$/;

/** HIVE and STEEM "addresses" are account names too (is_valid_account_name
 *  in both chains' code): 3-16 characters, dot-separated parts of at least 3,
 *  each starting with a letter and ending with a letter or digit, letters,
 *  digits and dashes between.  Each such name is a valid Blurt name too, so
 *  the same name can be an account on all three chains, which is why the
 *  chat card names the coin in words. */
const HIVE_STEEM_ACCOUNT_RE = /^(?=.{3,16}$)[a-z][a-z0-9-]+[a-z0-9](?:\.[a-z][a-z0-9-]+[a-z0-9])*$/;

/** A BitShares account name (bitshares-core is_valid_name): 1-63
 *  characters, dot-separated labels, each starting with a letter and ending
 *  with a letter or digit, letters, digits and dashes between. */
const BTS_ACCOUNT_RE =
	/^(?=.{1,63}$)[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z](?:[a-z0-9-]*[a-z0-9])?)*$/;

/** HIVE, STEEM and BTS transaction ids: 40 hex characters (RIPEMD-160, the
 *  Graphene format Blurt shares).  Either case is accepted (explorers show
 *  them lowercase). */
const GRAPHENE_TXID_RE = /^[0-9a-fA-F]{40}$/;

/** Order permlink: matches the orderbook's permlink shape — a
 *  Blurt permlink, lowercase alphanumeric + dash, 3..256 chars.
 *  Bounded so payloads can't sneak large strings into the
 *  256-codepoint plaintext budget via this field. */
const ORDER_PERMLINK_RE = /^[a-z0-9][a-z0-9-]{2,255}$/;

/** BLURT payment memo (Phase F.4).
 *
 *  When the seller shares a BLURT address, an opaque random
 *  token is auto-generated and pinned to the address payload.
 *  The buyer's wallet uses it as the on-chain transfer memo,
 *  letting the seller match incoming transfers to specific
 *  trades — even when multiple unrelated transfers land in the
 *  same account around the same time.
 *
 *  Crucially, the memo is NOT the order permlink — that would
 *  leak trade identity to anyone scraping the public chain.
 *  The token is opaque (random base32-ish), only meaningful
 *  inside the encrypted chat where both parties saw it.
 *
 *  Format: lowercase alphanumeric, 6..32 chars.  We GENERATE
 *  8-char tokens (40 bits entropy, negligible collision risk
 *  at expected scale) but accept anything in the range so
 *  pasted/legacy/future-format memos all decode.
 *
 *  Lowercase-only is intentional: mobile keyboards
 *  autocapitalize, and chain memo strings are case-sensitive.
 *  Lowercase eliminates a class of "looked right, paid wrong
 *  memo" UX failures. */
const MEMO_RE = /^[a-z0-9]{6,32}$/;
/** Generated-memo length.  See MEMO_RE comment for rationale. */
const GENERATED_MEMO_LEN = 8;

/** Amount string: positive number with optional decimal, no
 *  units (the method tells us the unit).  Bounded. */
const AMOUNT_RE = /^\d{1,12}(?:\.\d{1,12})?$/;

/** Add cryptographic-RNG jitter to the trailing 6 decimals of a
 *  Monero amount, raising the amount slightly to defeat amount-
 *  correlation attacks on the public Monero chain.
 *
 *  Why this exists: even though Monero hides sender/receiver via
 *  ring signatures, the transferred amount is encrypted but
 *  bit-identical to whoever knows the view key (recipient + audit
 *  trail observers).  When the same exact amount appears in two
 *  rings (Eve→Alice, Alice→Eve), the matching value lets a
 *  passive observer correlate the two rings.  See
 *  openmonero.com/knowledge/how-bad-actors-try-to-track-monero
 *  for the canonical writeup of this class of attack.
 *
 *  Defense: instead of sending exactly 0.5 XMR, send
 *  0.500000847261 XMR — the leading digits still convey the
 *  trade amount in human-readable form, but the trailing 6
 *  decimals are random per transaction, so two "0.5 XMR" trades
 *  are distinct on-chain.
 *
 *  Constraints:
 *    - Round UP only (jitter is non-negative).  Never underpay
 *      the seller: a seller checking "did I receive at least the
 *      agreed amount?" must never see less than the base.
 *      Asymmetric jitter means a "0.5" trade pays at most an
 *      extra 999_999 piconeros ≈ 0.000001 XMR ≈ trivial cost.
 *    - 12-decimal precision matches XMR's piconero granularity.
 *      Amounts smaller than 1 piconero (10^-12 XMR) cannot be
 *      represented on-chain, so jitter is in piconero units.
 *    - We use crypto.getRandomValues, not Math.random — the
 *      latter's predictable PRNG state could let an observer
 *      correlate jitters across a single user's transactions.
 *    - Idempotent ON the input string + RNG state.  Caller must
 *      memoize per-trade so the same trade always gets the same
 *      jittered amount on both sides (seller share, buyer echo,
 *      seller verify).  We don't memoize internally because the
 *      caller's lifetime model (Svelte component) is the right
 *      place.
 *
 *  Returns a normalized string at 12-decimal precision.  Throws
 *  on malformed input. */
export function jitterMoneroAmount(base: string): string {
	if (!AMOUNT_RE.test(base)) {
		throw new Error('jitterMoneroAmount: invalid base amount');
	}
	// Parse base into integer-piconero representation (bigint).
	// 1 XMR = 10^12 piconero.
	const [whole = '0', frac = ''] = base.split('.');
	const fracPadded = (frac + '000000000000').slice(0, 12);
	const basePico = BigInt(whole) * 1_000_000_000_000n + BigInt(fracPadded);

	// Generate 6 random bytes (48 bits, < 2^53 so exact in a JS
	// number), fold into 0..(10^6 - 1) — i.e., up to 999_999
	// piconero of jitter ≈ 1 microXMR maximum.  The modulo bias is
	// negligible (2^48 / 10^6 ≈ 2.8e8 buckets); we're not generating
	// cryptographic keys, we're just spreading values.
	const buf = new Uint8Array(6);
	crypto.getRandomValues(buf);
	let r = 0;
	for (const b of buf) r = r * 256 + b;
	const jitterPico = BigInt(r % 1_000_000);
	const totalPico = basePico + jitterPico;

	// Format back to "W.FFFFFFFFFFFF" with 12-decimal precision.
	const wholeOut = totalPico / 1_000_000_000_000n;
	const fracOut = totalPico % 1_000_000_000_000n;
	const fracStr = fracOut.toString().padStart(12, '0');
	return `${wholeOut.toString()}.${fracStr}`;
}

/** Amount-jitter for stablecoin chains
 *  (USDT, USDC, DAI).  Same defense as jitterUtxoAmount +
 *  jitterMoneroAmount but calibrated to 6-decimal stablecoin
 *  precision.  DAI uses 18-decimal underlying token math; the
 *  jitter clamps to display precision so the user-visible
 *  effect is uniform across all three stablecoins.
 *
 *  Why this exists for stablecoins: even though USDT and USDC
 *  carry separate centralization concerns (Circle/Tether can
 *  freeze addresses on regulatory request — documented in their
 *  per-asset privacy guides), and DAI carries the more-nuanced
 *  PSM/USDC backing dependency + MKR governance upgradeability
 *  path documented in its own guide, the SEPARATE amount-
 *  correlation linkability attack still applies to all three.
 *  An observer with knowledge of an off-platform agreed price
 *  ("I'm buying $5,000 of DAI for $5,000 cash") can correlate
 *  the on-chain transfer with the agreement by matching the
 *  exact amount.  Adding 0-999 micro-stablecoin of jitter —
 *  about a tenth of a US cent maximum — breaks the exact-match
 *  correlation without imposing any meaningful cost.  All
 *  threats are real and independent; jitter addresses one of
 *  them.
 *
 *  Previously, this function didn't exist and stablecoins fell
 *  through `jitterAmountForAsset` to a pass-through (`return
 *  base`).  That was the wrong call — the original rationale
 *  ("USDT's privacy issue is centralization not amount-
 *  correlation; jitter doesn't address Tether freezes") was an
 *  incomplete argument; the absence of jitter benefit on the
 *  freeze threat doesn't refute the jitter benefit on the
 *  correlation threat.  A later change fixed the gap.
 *
 *  Jitter range: up to 999 micro-units of the stablecoin (6
 *  decimals).  At a 1:1 USD peg that's $0.000001 to $0.000999 —
 *  effectively a sub-cent rounding, less than the gas fee on
 *  any of the supported chains.
 *
 *  Same caveats as the UTXO and XMR versions: round-UP-only
 *  (never underpay), CSPRNG-derived (not Math.random), the
 *  caller is responsible for caching so seller-share, buyer-
 *  echo, and seller-verify all see the same value. */
export function jitterStablecoinAmount(base: string): string {
	if (!AMOUNT_RE.test(base)) {
		throw new Error('jitterStablecoinAmount: invalid base amount');
	}
	// Parse base into integer-microunit representation (bigint).
	// 1 USDT/USDC = 10^6 micro-units on every supported network.
	// DAI uses 18-decimal token math underneath, but the jitter
	// clamps to 6-decimal display precision so the user-visible
	// effect is uniform across all three stablecoins (about $0.001
	// maximum jitter regardless of which one).
	const [whole = '0', frac = ''] = base.split('.');
	const fracPadded = (frac + '000000').slice(0, 6);
	const baseMicro = BigInt(whole) * 1_000_000n + BigInt(fracPadded);

	// Generate 2 random bytes, fold into 0..(1000 - 1).  Modulo
	// bias is negligible at this scale.
	const buf = new Uint8Array(2);
	crypto.getRandomValues(buf);
	const r = ((buf[0] ?? 0) << 8) | (buf[1] ?? 0);
	const jitterMicro = BigInt(r % 1000);
	const totalMicro = baseMicro + jitterMicro;

	// Format back to "W.FFFFFF" with 6-decimal precision.
	const wholeOut = totalMicro / 1_000_000n;
	const fracOut = totalMicro % 1_000_000n;
	const fracStr = fracOut.toString().padStart(6, '0');
	return `${wholeOut.toString()}.${fracStr}`;
}

/** Amount-jitter for transparent UTXO chains
 *  (BTC, BCH, LTC, DASH, DOGE, ZEC, ARRR, DCR, ECX — all 9 UTXO
 *  assets ride this same function; SOL/ETH/XRP have their own
 *  per-asset jitter functions because their unit precision and
 *  network semantics differ).  Same defense as jitterMoneroAmount
 *  but calibrated to satoshi precision (8 decimals).
 *
 *  Why this exists for transparent chains: every order Morphit
 *  posts has an exact amount derived from the fiat-amount +
 *  market-price calculation.  When that exact amount appears on
 *  the public chain a few minutes after the order was posted,
 *  any chain observer can trivially correlate the order to the
 *  on-chain payment — defeating much of the privacy buyers/
 *  sellers might otherwise have.  Adding small random jitter to
 *  the on-chain amount breaks that exact-match correlation.
 *
 *  Jitter range: up to 999 satoshis.  At prices that's
 *  ~$0.50 for BTC, ~$0.005 for BCH, ~$0.001 for LTC — small
 *  enough to be an implicit tip the seller absorbs, large enough
 *  to fully decorrelate against amount-matching heuristics.
 *
 *  Same caveats as the XMR version: round-UP-only (never
 *  underpay), CSPRNG-derived (not Math.random), idempotent on
 *  caller-side memoization (component lifetime is the right
 *  place to cache so seller-share/buyer-echo/seller-verify all
 *  see the same value). */
export function jitterUtxoAmount(base: string): string {
	if (!AMOUNT_RE.test(base)) {
		throw new Error('jitterUtxoAmount: invalid base amount');
	}
	// Parse base into integer-satoshi representation (bigint).
	// 1 BTC/BCH/LTC = 10^8 satoshi (litoshi for LTC, same scale).
	const [whole = '0', frac = ''] = base.split('.');
	const fracPadded = (frac + '00000000').slice(0, 8);
	const baseSat = BigInt(whole) * 100_000_000n + BigInt(fracPadded);

	// Generate 2 random bytes, fold into 0..(1000 - 1).  Modulo
	// bias is negligible at this scale.
	const buf = new Uint8Array(2);
	crypto.getRandomValues(buf);
	const r = ((buf[0] ?? 0) << 8) | (buf[1] ?? 0);
	const jitterSat = BigInt(r % 1000);
	const totalSat = baseSat + jitterSat;

	// Format back to "W.FFFFFFFF" with 8-decimal precision.
	const wholeOut = totalSat / 100_000_000n;
	const fracOut = totalSat % 100_000_000n;
	const fracStr = fracOut.toString().padStart(8, '0');
	return `${wholeOut.toString()}.${fracStr}`;
}

/** Amount-jitter for BLURT.  BLURT is 3-decimal
 *  precision (milliblurt smallest unit), account-based not UTXO,
 *  and Morphit's coordination layer — every order, message, and
 *  fee is on the public Blurt chain.  Amount-correlation between
 *  the orderbook and the on-chain transfer is therefore the
 *  highest of any Morphit-supported asset.
 *
 *  Jitter range: up to 99 milliblurt.  At BLURT prices
 *  that's a fraction of a US cent — within ordinary chain-fee
 *  noise. */
export function jitterBlurtAmount(base: string): string {
	if (!AMOUNT_RE.test(base)) {
		throw new Error('jitterBlurtAmount: invalid base amount');
	}
	const [whole = '0', frac = ''] = base.split('.');
	const fracPadded = (frac + '000').slice(0, 3);
	const baseMilli = BigInt(whole) * 1000n + BigInt(fracPadded);

	const buf = new Uint8Array(1);
	crypto.getRandomValues(buf);
	const jitterMilli = BigInt((buf[0] ?? 0) % 100);
	const totalMilli = baseMilli + jitterMilli;

	const wholeOut = totalMilli / 1000n;
	const fracOut = totalMilli % 1000n;
	const fracStr = fracOut.toString().padStart(3, '0');
	return `${wholeOut.toString()}.${fracStr}`;
}

/** Amount-jitter for HIVE and STEEM: 3 decimals like BLURT (1.000 HIVE),
 *  account-based.  Jitter range: up to 99 thousandths (0.099 HIVE or STEEM,
 *  the same steps as BLURT). Round-UP-only, CSPRNG-derived. */
export function jitterHiveSteemAmount(base: string): string {
	if (!AMOUNT_RE.test(base)) {
		throw new Error('jitterHiveSteemAmount: invalid base amount');
	}
	const [whole = '0', frac = ''] = base.split('.');
	const fracPadded = (frac + '000').slice(0, 3);
	const baseMilli = BigInt(whole) * 1000n + BigInt(fracPadded);

	const buf = new Uint8Array(1);
	crypto.getRandomValues(buf);
	const jitterMilli = BigInt((buf[0] ?? 0) % 100);
	const totalMilli = baseMilli + jitterMilli;

	const wholeOut = totalMilli / 1000n;
	const fracOut = totalMilli % 1000n;
	return `${wholeOut.toString()}.${fracOut.toString().padStart(3, '0')}`;
}

/** Amount-jitter for BitShares (BTS): 5 decimals (1 BTS = 100,000 units).
 *  Jitter range: up to 999 units (under 0.01 BTS, a tiny fraction of a US
 *  cent). Round-UP-only, CSPRNG-derived. */
export function jitterBtsAmount(base: string): string {
	if (!AMOUNT_RE.test(base)) {
		throw new Error('jitterBtsAmount: invalid base amount');
	}
	const [whole = '0', frac = ''] = base.split('.');
	const fracPadded = (frac + '00000').slice(0, 5);
	const baseUnits = BigInt(whole) * 100_000n + BigInt(fracPadded);

	const buf = new Uint8Array(2);
	crypto.getRandomValues(buf);
	const r = ((buf[0] ?? 0) << 8) | (buf[1] ?? 0);
	const totalUnits = baseUnits + BigInt(r % 1000);

	const wholeOut = totalUnits / 100_000n;
	const fracOut = totalUnits % 100_000n;
	return `${wholeOut.toString()}.${fracOut.toString().padStart(5, '0')}`;
}

/** Amount-jitter for Solana.  Solana uses 9
 *  decimals (1 SOL = 1,000,000,000 lamports) — unique smallest-
 *  unit precision among Morphit's tradable assets.  BTC family is 8
 *  decimals, USDT/USDC/DAI is 6, BLURT/HIVE/STEEM is 3, BTS is 5, XMR is
 *  12.  SOL
 *  needs its own jitter calibration because no existing function
 *  has 9-decimal arithmetic.
 *
 *  Why this exists for SOL: same rationale as the other
 *  transparent chains.  Every order Morphit posts has an exact
 *  amount derived from the fiat-amount + market-price
 *  calculation.  When that exact amount appears on the public
 *  Solana ledger a few seconds after the order was posted, any
 *  chain observer can trivially correlate the order to the
 *  on-chain payment.  Small random jitter breaks that
 *  exact-match correlation.
 *
 *  Jitter range: up to 999 lamports.  At SOL price
 *  (~$150) that's about $0.00015 — tiny enough to be an
 *  implicit tip the seller absorbs, large enough to fully
 *  decorrelate against amount-matching heuristics.
 *
 *  Same caveats as the BTC-family version: round-UP-only (never
 *  underpay), CSPRNG-derived (not Math.random), idempotent on
 *  caller-side memoization. */
export function jitterSolAmount(base: string): string {
	if (!AMOUNT_RE.test(base)) {
		throw new Error('jitterSolAmount: invalid base amount');
	}
	// Parse base into integer-lamport representation (bigint).
	// 1 SOL = 10^9 lamports.
	const [whole = '0', frac = ''] = base.split('.');
	const fracPadded = (frac + '000000000').slice(0, 9);
	const baseLamports = BigInt(whole) * 1_000_000_000n + BigInt(fracPadded);

	// Generate 2 random bytes, fold into 0..(1000 - 1).  Modulo
	// bias is negligible at this scale.
	const buf = new Uint8Array(2);
	crypto.getRandomValues(buf);
	const r = ((buf[0] ?? 0) << 8) | (buf[1] ?? 0);
	const jitterLamports = BigInt(r % 1000);
	const totalLamports = baseLamports + jitterLamports;

	// Format back to "W.FFFFFFFFF" with 9-decimal precision.
	const wholeOut = totalLamports / 1_000_000_000n;
	const fracOut = totalLamports % 1_000_000_000n;
	const fracStr = fracOut.toString().padStart(9, '0');
	return `${wholeOut.toString()}.${fracStr}`;
}

/** Amount-jitter for Ethereum.  ETH uses 18
 *  decimals on-chain (1 ETH = 10^18 wei) — the EVM-standard
 *  ERC-20 precision.  Same on-chain precision as DAI, but ETH
 *  is not a stablecoin so a separate function is provided for
 *  clarity (and future ETH-specific tuning — e.g. EIP-1559
 *  base-fee aware jitter).
 *
 *  Why a 6-decimal display clamp: the DAI design rationale
 *  (ADR-0029) applies here too — clamp to a sensible user-visible
 *  precision rather than emit microscopic wei-level jitter.  At
 *  ETH price (~$2500) a 0-999 microether jitter range
 *  is ~$0.0025 max — the same $0.001-magnitude jitter effect
 *  the stablecoins use.  The wallet UX converts the 6-decimal
 *  display amount to 18-decimal wei when constructing the
 *  actual transaction.  asset-payload-precision-parity-
 *  smoke captures `expectedJitterDecimals: 6` for ETH with
 *  comment-anchor matching this rationale.
 *
 *  Same caveats as the other jitter functions: round-UP-only
 *  (never underpay), CSPRNG-derived (not Math.random),
 *  idempotent on caller-side memoization. */
export function jitterEthAmount(base: string): string {
	if (!AMOUNT_RE.test(base)) {
		throw new Error('jitterEthAmount: invalid base amount');
	}
	// Parse base into 6-decimal microether representation (bigint).
	// The 18-decimal wei conversion happens at wallet-construction
	// time downstream; Morphit's jitter operates at display
	// precision.
	const [whole = '0', frac = ''] = base.split('.');
	const fracPadded = (frac + '000000').slice(0, 6);
	const baseMicro = BigInt(whole) * 1_000_000n + BigInt(fracPadded);

	// 0..999 microether jitter, CSPRNG-derived.  At $2500/ETH the
	// max effect is $0.0025; at $5000/ETH it's $0.005.  Negligible
	// financially, substantial in terms of breaking amount-match
	// correlation against exact order amounts.
	const buf = new Uint8Array(2);
	crypto.getRandomValues(buf);
	const r = ((buf[0] ?? 0) << 8) | (buf[1] ?? 0);
	const jitterMicro = BigInt(r % 1000);
	const totalMicro = baseMicro + jitterMicro;

	// Format back to "W.FFFFFF" with 6-decimal display precision.
	const wholeOut = totalMicro / 1_000_000n;
	const fracOut = totalMicro % 1_000_000n;
	const fracStr = fracOut.toString().padStart(6, '0');
	return `${wholeOut.toString()}.${fracStr}`;
}

/** Amount-jitter for Ripple (XRP).  XRP uses 6
 *  decimals on the XRP Ledger (1 XRP = 1,000,000 drops).  Same
 *  smallest-unit precision as USDT/USDC/DAI/ETH-display, but XRP
 *  is the native token of XRPL, not an ERC-20 stablecoin and
 *  not a smart-contract-platform native.  A separate function
 *  (rather than reusing jitterStablecoinAmount or jitterEthAmount)
 *  provides clarity and future XRP-specific tuning room.
 *
 *  Jitter range: 0..999 drops (under 0.001 XRP).  At an XRP price of
 *  a few dollars that's well under a cent per jitter event —
 *  effectively zero financially but full decorrelation against
 *  exact-amount-matching heuristics on the public XRPL.
 *
 *  No destination tag is involved (see XRP_RE: Morphit carries none).
 *
 *  RESERVE REQUIREMENT note: XRPL accounts need ≥1 XRP base
 *  reserve to exist.  Jitter only ever ADDS 0..999 drops (max
 *  +0.000999 XRP), never subtracts, so an amount at or above the
 *  reserve stays at or above it.
 *
 *  Same caveats as the other jitter functions: round-UP-only
 *  (never underpay — never crosses below reserve), CSPRNG-derived
 *  (not Math.random), idempotent on caller-side memoization. */
export function jitterXrpAmount(base: string): string {
	if (!AMOUNT_RE.test(base)) {
		throw new Error('jitterXrpAmount: invalid base amount');
	}
	// Parse base into 6-decimal microXRP (drops) representation
	// (bigint).  1 XRP = 10^6 drops.
	const [whole = '0', frac = ''] = base.split('.');
	const fracPadded = (frac + '000000').slice(0, 6);
	const baseDrops = BigInt(whole) * 1_000_000n + BigInt(fracPadded);

	// 0..999 drops jitter, CSPRNG-derived.
	const buf = new Uint8Array(2);
	crypto.getRandomValues(buf);
	const r = ((buf[0] ?? 0) << 8) | (buf[1] ?? 0);
	const jitterDrops = BigInt(r % 1000);
	const totalDrops = baseDrops + jitterDrops;

	// Format back to "W.FFFFFF" with 6-decimal precision.
	const wholeOut = totalDrops / 1_000_000n;
	const fracOut = totalDrops % 1_000_000n;
	const fracStr = fracOut.toString().padStart(6, '0');
	return `${wholeOut.toString()}.${fracStr}`;
}

/** Asset-aware amount-jitter dispatcher.  Returns
 *  a jittered amount appropriate for the asset's smallest-unit
 *  precision.  Every tradable asset is jitter-eligible
 *  (a later change had originally excluded USDT under a "centralization is
 *  the issue, not amount-correlation" rationale; ADR-0028
 *  Decision 2 reversed this on the grounds that those are
 *  SEPARATE threats and amount-jitter addresses one of them.
 *  See jitterStablecoinAmount for full rationale).  Unknown
 *  future assets return the input unchanged for forward-compat. */
export function jitterAmountForAsset(asset: ChatAssetTicker, base: string): string {
	if (asset === 'xmr') return jitterMoneroAmount(base);
	if (
		asset === 'btc' ||
		asset === 'bch' ||
		asset === 'ltc' ||
		asset === 'dash' ||
		asset === 'doge' ||
		asset === 'zec' ||
		asset === 'arrr' ||
		asset === 'dcr' ||
		asset === 'ecx'
	) {
		return jitterUtxoAmount(base);
	}
	if (asset === 'blurt') return jitterBlurtAmount(base);
	if (asset === 'hive' || asset === 'steem') return jitterHiveSteemAmount(base);
	if (asset === 'bts') return jitterBtsAmount(base);
	if (asset === 'sol') return jitterSolAmount(base);
	if (asset === 'eth') return jitterEthAmount(base);
	if (asset === 'xrp') return jitterXrpAmount(base);
	if (asset === 'usdt' || asset === 'usdc' || asset === 'dai') {
		// stablecoins get jitter too.  The
		// centralization threat (Circle/Tether freeze power for
		// USDT/USDC; DAI's PSM/USDC backing dependency + MKR
		// governance for DAI) is real and documented in
		// /privacy/{usdt,usdc,dai}, but it doesn't refute the
		// SEPARATE amount-correlation linkability threat that
		// jitter addresses.  6-decimal display precision, 0-999
		// micro-unit range — see jitterStablecoinAmount for the
		// full rationale.  Same routine handles DAI (18-decimal
		// underlying) because the jitter clamps to display
		// precision, not token-native decimals.
		return jitterStablecoinAmount(base);
	}
	// Barter has no on-chain amount to blur.
	if (asset === 'barter') return base;
	// Every ticker is handled above: a new coin does not compile until it has
	// its own jitter here (without it, its amounts would go out unblurred).
	const unhandled: never = asset;
	void unhandled;
	return base;
}

/** Phase F.5 audit fix (F-1) — forbidden-char check for the
 *  `note` field.  Rejects:
 *
 *    - C0 control chars (U+0000..U+001F) — including \r, \n, \t.
 *      Notes are single-line; control chars in rendered text can
 *      hide content from view.
 *    - DEL (U+007F).
 *    - Bidi formatting controls — U+202A..U+202E (legacy LRE/
 *      RLE/PDF/LRO/RLO) and U+2066..U+2069 (modern LRI/RLI/FSI/
 *      PDI).  These reorder text visually; an attacker can craft
 *      a note that displays one thing and copies as another.
 *
 *  Allowed: legitimate scripts in any language, combining marks,
 *  ZWJ/ZWNJ (used in many scripts legitimately), emoji.
 *
 *  This list is INTENTIONALLY narrower than the order-handler's
 *  `FORBIDDEN_TEXT_CHARS` (which also rejects C1 controls,
 *  ZWJ/ZWNJ, BOM).  The order-handler's stricter rule applies
 *  to `location_region`, `payment_methods`, and `terms` where
 *  there's no legitimate use for ZWJ and the fields are short
 *  metadata.  The chat `note` is free-text where users writing
 *  in scripts like Devanagari and Arabic genuinely need ZWJ to
 *  form correct ligatures.  The narrower list was a deliberate
 *  Phase F.5 decision; do not "harmonize" the two without
 *  re-auditing what each field is for.  over-broadened
 *  this list and got caught by `chat-payload-smoke.ts`'s
 *  "ZWJ allowed" scenario (smoke is enforcement of the audit
 *  decision; respect it).
 *
 *  Used both on encode (reject malformed input) and decode
 *  (treat malformed wire as non-Morphit → plaintext fallback). */
function noteHasForbiddenChars(s: string): boolean {
	for (let i = 0; i < s.length; i++) {
		const code = s.charCodeAt(i);
		if (code <= 0x1f) return true;
		if (code === 0x7f) return true;
		if (code >= 0x202a && code <= 0x202e) return true;
		if (code >= 0x2066 && code <= 0x2069) return true;
	}
	return false;
}

/** Asset ticker as used in CHAT PAYLOADS (lowercase wire
 *  format).  Parallels the uppercase `AssetTicker` in the
 *  canonical asset registry (`@morphit/asset-registry`), but
 *  this is the spelling that appears on chat custom_json ops
 *  (`{kind: 'morphit_addr', method: 'btc', ...}`).  Renamed
 *  from `PaymentMethod` because the old name was
 *  misleading — it suggested a fiat payment rail (PayPal,
 *  Zelle, etc.) when it's actually the crypto asset for an
 *  address-share or funds-sent chat message.  The fiat
 *  payment-method registry lives in `lib/payments/registry.ts`
 *  and uses `PaymentMethodEntry`.
 *
 *  USDT addition: 'usdt' is multi-network.  When
 *  method === 'usdt', the `network` field on AddressPayload
 *  and FundsSentPayload is REQUIRED (one of 'erc20', 'trc20',
 *  'spl', 'bep20').  The decoder rejects USDT payloads
 *  without a network.
 *
 *  BCH addition: 'bch' is single-network (mainnet
 *  only).  No network field required.  Addresses come in CashAddr
 *  or legacy formats — see BCH_*_RE constants.
 *
 *  USDC addition: 'usdc' is multi-network like
 *  USDT.  When method === 'usdc', the `network` field is
 *  REQUIRED (one of 'erc20', 'spl', 'base', 'polygon').  Note
 *  ERC-20, Base, and Polygon all share the EVM 0x[40 hex]
 *  address shape; the network discriminator is what tells the
 *  sender which chain to broadcast on.  No TRC-20 (Circle
 *  doesn't issue on Tron) and no BEP-20 in this initial set
 *  (see ADR-0028). */
export type ChatAssetTicker =
	| 'btc'
	| 'xmr'
	| 'blurt'
	| 'usdt'
	| 'usdc'
	| 'dai'
	| 'bch'
	| 'ltc'
	| 'dash'
	| 'doge'
	| 'zec'
	| 'arrr'
	| 'dcr'
	| 'sol'
	| 'eth'
	| 'xrp'
	| 'ecx'
	| 'hive'
	| 'steem'
	| 'bts'
	| 'barter';

/** The same set as the canonical registry's tickers, lowercased — proven by the
 *  compiler. A coin added to `@morphit/asset-registry` does not compile until it
 *  is added to ChatAssetTicker above; then every per-coin function below (address
 *  and txid checks, amount jitter, payment link) and the other exhaustive maps
 *  that take a ChatAssetTicker name the next place it is missing. (Before, a coin
 *  missing from those fell through to "invalid address", "no jitter" or "no
 *  link" with no error anywhere.) See docs/ADDING-A-COIN.md. */
export const CHAT_TICKERS_ARE_THE_REGISTRY: SameTickerSet<
	ChatAssetTicker,
	Lowercase<AssetTicker>
> = true;

/** A coin paid outside the Blurt chain (every ticker but BLURT, which settles
 *  on Blurt itself, and barter, which is goods): the ones a "Mark as sent" receipt
 *  is for. Derived, so a new coin is one without being listed here. */
export type OffChainCoin = Exclude<ChatAssetTicker, 'blurt' | 'barter'>;
export function isOffChainCoin(method: ChatAssetTicker): method is OffChainCoin {
	return method !== 'blurt' && method !== 'barter';
}

/** The coins a chat address or "funds sent" message may name: every ticker
 *  but barter (goods have no address and no transaction).  A Record over
 *  ChatAssetTicker, so a coin added to the union does not compile until it is
 *  listed here; before v1.22.0 the encoders and the decoder each carried
 *  their own hand-written list, which a new coin could miss without any
 *  error (its addresses would be refused when sent and shown as plain text
 *  when received). */
const CHAT_PAYMENT_METHOD: Readonly<Record<ChatAssetTicker, boolean>> = Object.freeze({
	btc: true,
	xmr: true,
	blurt: true,
	usdt: true,
	usdc: true,
	dai: true,
	bch: true,
	ltc: true,
	dash: true,
	doge: true,
	zec: true,
	arrr: true,
	dcr: true,
	sol: true,
	eth: true,
	xrp: true,
	ecx: true,
	hive: true,
	steem: true,
	bts: true,
	barter: false
});

/** The coins whose "address" is an account name (v1.24.0): BLURT, HIVE, STEEM
 *  and BTS. Such an address is the same in every trade (a new one means a new
 *  account, which costs a fee), so the address-share window does not demand a
 *  never-shared one for them. A Record over ChatAssetTicker, so a coin added to
 *  the union does not compile until it is classified here. */
const ACCOUNT_NAME_COIN: Readonly<Record<ChatAssetTicker, boolean>> = Object.freeze({
	btc: false,
	xmr: false,
	blurt: true,
	usdt: false,
	usdc: false,
	dai: false,
	bch: false,
	ltc: false,
	dash: false,
	doge: false,
	zec: false,
	arrr: false,
	dcr: false,
	sol: false,
	eth: false,
	xrp: false,
	ecx: false,
	hive: true,
	steem: true,
	bts: true,
	barter: false
});

/** True when `m`'s address is an account name (see ACCOUNT_NAME_COIN). */
export function isAccountNameCoin(m: ChatAssetTicker): boolean {
	return ACCOUNT_NAME_COIN[m] === true;
}

/** True when `m` is a coin a chat address / funds-sent message may name. */
export function isChatPaymentMethod(m: unknown): m is Exclude<ChatAssetTicker, 'barter'> {
	return (
		typeof m === 'string' &&
		Object.prototype.hasOwnProperty.call(CHAT_PAYMENT_METHOD, m) &&
		CHAT_PAYMENT_METHOD[m as ChatAssetTicker]
	);
}

export interface AddressPayload {
	readonly v: 1;
	readonly kind: 'morphit_addr';
	readonly method: ChatAssetTicker;
	readonly address: string;
	readonly amount?: string;
	readonly orderPermlink?: string;
	readonly note?: string;
	/** BLURT payment memo — opaque random token the buyer's
	 *  wallet must include as the on-chain transfer memo so the
	 *  seller can match the incoming transfer to this trade.
	 *  See MEMO_RE doc for shape + rationale.  BLURT-only by
	 *  convention; the wire format permits the field on any
	 *  method for forward-compat. */
	readonly memo?: string;
	/** Sub-network identifier for multi-network assets.  REQUIRED
	 *  when method === 'usdt' (one of 'erc20'|'trc20'|'spl'|
	 *  'bep20'), when method === 'usdc' (one of 'erc20'|'spl'|
	 *  'base'|'polygon'), and when method === 'dai' (one of
	 *  'erc20'|'polygon'|'base'|'arbitrum').  Undefined for
	 *  single-network assets (btc, xmr, blurt, bch, ltc, dash,
	 *  doge).
	 *  USDT, USDC, and DAI addresses on
	 *  different network families have INCOMPATIBLE formats —
	 *  sending USDT-ERC20 to a TRC-20 address loses funds; sending
	 *  USDC-Solana to an EVM 0x address loses funds.  The network
	 *  field pins the receiving network so chat-side validation
	 *  catches mismatches and the explorer URL builder picks the
	 *  right template.  Note that within USDC, ERC-20 / Base /
	 *  Polygon all share the EVM 0x[40 hex] shape — so this field
	 *  is the ONLY thing telling the sender which chain to
	 *  broadcast on for cross-EVM-USDC sends.  And ALL FOUR DAI
	 *  networks (ERC-20, Polygon, Base, Arbitrum) share that same
	 *  EVM shape — DAI is the highest cross-network address-
	 *  confusion surface on Morphit. */
	readonly network?: string;
	/** Optional PayJoin (BIP-78) endpoint URL.  When set
	 *  AND `method === 'btc'`, the generated bitcoin: URI gains
	 *  a `pj=<encoded>` parameter pointing to the seller's
	 *  PayJoin endpoint.  A PayJoin-capable buyer wallet POSTs a
	 *  PSBT to this endpoint, the seller's wallet returns a
	 *  modified PSBT with both parties' inputs co-mingled, the
	 *  buyer signs and broadcasts — defeating the common-input-
	 *  ownership heuristic that links coins to a single owner.
	 *
	 *  Wallets without PayJoin support ignore the `pj=` parameter
	 *  and fall back to a normal payment.  Zero downside for
	 *  unsupported wallets; real privacy win when both sides
	 *  support BIP-78.
	 *
	 *  Morphit's role is URI relay only — we don't run the
	 *  PayJoin endpoint.  The seller's wallet (or self-hosted
	 *  BTCPayServer / equivalent) supplies the URL.
	 *
	 *  Wire-format note: BIP-78 expects HTTPS or .onion endpoints.
	 *  Frontend encoder doesn't enforce — we trust the seller's
	 *  wallet/operator to supply a sane URL.  Validation happens
	 *  client-side via URL parser. */
	readonly payjoinEndpoint?: string;
}

export interface FundsSentPayload {
	readonly v: 1;
	readonly kind: 'morphit_funds_sent';
	readonly method: ChatAssetTicker;
	readonly txid: string;
	readonly amount?: string;
	readonly orderPermlink?: string;
	readonly note?: string;
	/** Phase F.4 — BLURT payment memo the buyer claims to have
	 *  used.  Lets the seller verify against the chain: the
	 *  on-chain transfer's memo should match this AND should
	 *  match what the seller originally requested in their
	 *  AddressPayload.memo. */
	readonly memo?: string;
	/** sub-network for multi-network assets.
	 *  REQUIRED when method === 'usdt' or method === 'usdc'.
	 *  Lets the receiving client pick the right per-network
	 *  explorer URL when rendering the txid as a clickable
	 *  link. */
	readonly network?: string;
	/** v1.21.17 — Monero only: the payment's transaction key ("tx key",
	 *  shown by every Monero wallet for a sent payment; for a payment to a
	 *  subaddress the main key followed by the additional keys, 64×n hex).
	 *  With it the receiver's instance can check, through a block explorer,
	 *  that this payment reached the address he shared and how much — a Monero
	 *  payment cannot be seen any other way. It proves this one payment and
	 *  nothing else: it cannot spend or reveal any other funds. Wire name
	 *  `tx_key`; an older client ignores it. */
	readonly txKey?: string;
	/** (v1.23.2) BLURT only: the block the transfer went into, as the sender's
	 *  broadcast reported it. Lets both screens check the payment within
	 *  seconds instead of waiting ~45 s for the block to become irreversible
	 *  (chat/blurtVerify.ts — the transaction must be IN that block, so a
	 *  wrong number proves nothing). Older readers ignore it. */
	readonly block?: number;
}

/** A Monero transaction key as the chat carries it: 64 hex per key, the main
 *  key first, then none or one per output (at most 16 outputs): up to 17. */
export const XMR_TX_KEY_RE = /^(?:[0-9a-f]{64}){1,17}$/;

export type StructuredPayload = AddressPayload | FundsSentPayload | OrderSettledElsewherePayload;

/**
 * "order settled with someone else" auto-reply.
 *
 * When an order owner completes their order with a chosen trader, every OTHER
 * open thread on that order gets one of these, so the losing inquirers hear
 * back instead of being left hanging. It is a SYSTEM message: it carries NO
 * text of its own — only the order it refers to — and each recipient's client
 * renders the (approved, warm) copy in the RECIPIENT's own locale from
 * `chat.system.order_settled_elsewhere`. That is the whole point of making it
 * structured: 15 losing traders each read it in their own language, and the
 * sender never has to write (or translate) a word.
 *
 * The sender is the order owner's client, best-effort, right after the
 * `morphit_order_complete_v1` broadcast (client-side because the message is
 * E2E-encrypted per recipient — the indexer can't encrypt on anyone's behalf).
 */
export interface OrderSettledElsewherePayload {
	readonly v: 1;
	readonly kind: 'morphit_order_settled_elsewhere';
	/** The order the sender just completed with a different trader. The
	 *  recipient's client uses it to render "RE: <that order>" context and to
	 *  keep the message pinned to the right thread. */
	readonly orderPermlink: string;
}

/** Result of decoding plaintext.  Either a recognized structured
 *  payload, an unknown future version we should render as
 *  plaintext, an unknown future KIND at the current version
 *  (Phase F.5 audit fix F-2 — distinguishes "old client doesn't
 *  recognize this new payload type" from generic plaintext), or
 *  plain user text. */
export type DecodeResult =
	| { readonly kind: 'address'; readonly payload: AddressPayload }
	| { readonly kind: 'funds_sent'; readonly payload: FundsSentPayload }
	| {
			readonly kind: 'order_settled_elsewhere';
			readonly payload: OrderSettledElsewherePayload;
	  }
	| { readonly kind: 'mailing_address'; readonly payload: MailingAddressPayload }
	| { readonly kind: 'shipment'; readonly payload: ShipmentPayload }
	| { readonly kind: 'unknown_version'; readonly version: number }
	| { readonly kind: 'unknown_kind'; readonly name: string }
	| { readonly kind: 'plaintext' };

// ─── Mailing address + Shipment payloads ──────────────
//
// These payloads support cash-by-mail trades AND any trade where
// a physical good is shipped (e.g. Barbie doll for Monero via
// barter_goods).  The flow is generic — either party can share
// a mailing address or report a shipment.
//
// PRIVACY POSTURE:
//   - Both payloads carry HIGH-SENSITIVITY user data: physical
//     mailing addresses (full street address + name) and tracking
//     numbers (which can be looked up to reveal origin postmark
//     + delivery info).
//   - Both stay in E2E-encrypted chat ONLY.  They are NEVER
//     written to the indexer / NEVER stored in chain ops / NEVER
//     federation-readable.  The chat envelope opaque to the
//     server side.
//   - Recipients should consider whether to delete these from
//     their chat history after the trade completes; Morphit's
//     chat clients don't currently auto-expire (deferred follow-up).
//
// Field shapes are intentionally permissive — we don't try to
// validate that an address is "real" (no postal-validation API
// for 200+ countries) or that a tracking number matches a
// carrier's exact format (would require maintained per-carrier
// regex set).  Length bounds prevent DoS-shaped messages.

/**
 * Mailing-address payload — used by either party to share a
 * physical mailing address with their trade counterparty for
 * cash-by-mail or shipped-goods trades.
 *
 * Country is a two-letter ISO 3166-1 alpha-2 code (e.g. 'US',
 * 'DE', 'JP').  Caller is responsible for validating against
 * the country picker's enum.  We don't enforce the enum here
 * because it changes (new countries added periodically) — the
 * pattern accepts any uppercase 2-letter sequence.
 *
 * `state` is optional because many countries don't have
 * meaningful subnational divisions or use them differently
 * (single-line addresses common in DE/FR/UK).
 */
export interface MailingAddressPayload {
	readonly v: 1;
	readonly kind: 'morphit_mailing_address';
	/** ISO 3166-1 alpha-2 country code (e.g. 'US', 'DE', 'CN'). */
	readonly country: string;
	/** Street address line 1.  Free text. */
	readonly street: string;
	/** Optional street address line 2 (apt, suite, etc). */
	readonly street2?: string;
	/** City / town / locality. */
	readonly city: string;
	/** Optional state / province / region. */
	readonly state?: string;
	/** Postal / ZIP code.  Format varies wildly by country;
	 *  the recipient's payment service requires whatever format
	 *  their carrier uses. */
	readonly postalCode: string;
	/** Recipient name on the package.  Optional — for
	 *  privacy-conscious users who use pseudonymous mail-drops
	 *  or PO boxes without a name on file. */
	readonly recipientName?: string;
	/** Optional note (e.g. "Apt 4B — buzz #12", "Leave with
	 *  doorman", or trade-specific instructions). */
	readonly note?: string;
	/** Optional order permlink so the recipient client can
	 *  associate this address-share with a specific trade. */
	readonly orderPermlink?: string;
}

/**
 * Shipment payload — used by either party to share carrier +
 * tracking number after they've physically mailed something
 * (cash or goods).  Recipient's UI renders a "Shipped via X,
 * tracking ABC" pill with optional "Track package" link.
 *
 * `carrier` is one of the canonical keys from
 * $lib/shipping/carriers.ts (e.g. 'usps', 'ups', 'fedex',
 * 'china_post_ems') OR the special value 'other' when the
 * sender used a carrier not in the bundled registry.  When
 * carrier === 'other', the sender MAY supply
 * `customCarrierName` (display name) and `customTrackingUrl`
 * (full URL to the tracking page).
 *
 * Length bounds: tracking numbers 5-50 chars covers every
 * known carrier format with headroom; longer values are
 * almost certainly garbage / DoS attempt.  customCarrierName
 * ≤100 chars; customTrackingUrl ≤500 chars (URL with embedded
 * tracking).
 */
export interface ShipmentPayload {
	readonly v: 1;
	readonly kind: 'morphit_shipment';
	/** Canonical carrier key, or 'other'. */
	readonly carrier: string;
	/** Tracking number / waybill / consignment number.  Format
	 *  varies by carrier; we accept 5-50 alphanumeric chars
	 *  + spaces + dashes. */
	readonly tracking: string;
	/** When carrier === 'other', the user-supplied carrier name. */
	readonly customCarrierName?: string;
	/** When carrier === 'other', the user-supplied tracking
	 *  URL.  Must be https://; recipient's UI dereferences
	 *  via target=_blank rel=noopener. */
	readonly customTrackingUrl?: string;
	/** Optional note (e.g. "Shipped today, ETA Friday"). */
	readonly note?: string;
	/** Optional order permlink to associate with a specific trade. */
	readonly orderPermlink?: string;
}

/** Mailing-address field length bounds. */
export const MAILING_ADDRESS_LIMITS = {
	streetMax: 200,
	cityMax: 100,
	stateMax: 100,
	postalCodeMin: 1,
	postalCodeMax: 20,
	recipientNameMax: 100,
	noteMax: 500
} as const;

/** Shipment field length bounds. */
export const SHIPMENT_LIMITS = {
	trackingMin: 5,
	trackingMax: 50,
	customCarrierNameMax: 100,
	customTrackingUrlMax: 500,
	noteMax: 500
} as const;

/**
 * The longest ciphertext (base64 characters) the indexer accepts for a chat
 * message — and, separately, for its self-copy. Mirrors MAX_CIPHERTEXT_CHARS
 * in apps/indexer/src/indexer/handlers/chat.ts (payloadBudget.test.ts reads
 * that file and fails if the two differ).
 */
export const MAX_CHAT_CIPHERTEXT_CHARS = 1536;
/** ChaCha20-Poly1305 tag bytes, appended to the encrypted text in BOTH
 *  envelope formats (v2 chat keys, v3 posting keys; crypto.ts). */
const AEAD_TAG_BYTES = 16;

/**
 * The exact length of the ciphertext `plaintext` encrypts to, in either
 * envelope format: base64 of its UTF-8 bytes plus the 16-byte tag. Neither
 * format pads. (The v2 self-copy is the same length; the v3 one is a 48-byte
 * key wrap.)
 */
export function chatCiphertextChars(plaintext: string): number {
	const bytes = new TextEncoder().encode(plaintext).length + AEAD_TAG_BYTES;
	return 4 * Math.ceil(bytes / 3);
}

/**
 * Will this plaintext be accepted as ONE chat message? v1.21.14 full chat
 * audit, W-M5: a mailing address every field of which the modal accepted could
 * encrypt to more than the indexer takes. It was broadcast, the fee charged,
 * and never delivered ("on chain, not accepted"). The forms check this before
 * sending; chatService checks the sealed envelope itself as the last line.
 */
export function fitsChatMessage(plaintext: string): boolean {
	return chatCiphertextChars(plaintext) <= MAX_CHAT_CIPHERTEXT_CHARS;
}

/** ISO 3166-1 alpha-2 country code shape: two uppercase letters. */
export const ISO_COUNTRY_RE = /^[A-Z]{2}$/;

/** Tracking number permissive shape: alphanumeric + spaces + dashes
 *  + slashes (some carriers use slashes in segment-separated formats).
 *  Bounded by SHIPMENT_LIMITS.trackingMin/Max. */
export const TRACKING_NUMBER_RE = /^[A-Za-z0-9 \-/]+$/;

/** Validate a country code (ISO 3166-1 alpha-2 shape). */
export function isValidCountryCode(s: unknown): s is string {
	return typeof s === 'string' && ISO_COUNTRY_RE.test(s);
}

/** Validate a tracking number shape + length. */
export function isValidTrackingNumber(s: unknown): s is string {
	if (typeof s !== 'string') return false;
	if (s.length < SHIPMENT_LIMITS.trackingMin) return false;
	if (s.length > SHIPMENT_LIMITS.trackingMax) return false;
	return TRACKING_NUMBER_RE.test(s);
}

/** Validate that a custom tracking URL is https:// + bounded length. */
export function isValidCustomTrackingUrl(s: unknown): s is string {
	if (typeof s !== 'string') return false;
	if (s.length > SHIPMENT_LIMITS.customTrackingUrlMax) return false;
	if (!s.startsWith('https://')) return false;
	// W-L9: shown to the reader as text too — no direction overrides.
	if (noteHasForbiddenChars(s)) return false;
	try {
		const u = new URL(s);
		return u.protocol === 'https:';
	} catch {
		return false;
	}
}

/** Validate a BTC address shape.  No checksum verify. */
export function isValidBtcAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return BTC_P2PKH_RE.test(s) || BTC_P2SH_RE.test(s) || BTC_BECH32_RE.test(s);
}

/** Validate an ECX (eCash) address shape.  eCash keeps Bitcoin's address
 *  formats unchanged (base58 prefixes 0 and 5, bech32 hrp "bc"), so this is
 *  the BTC check: nothing in the string tells the two chains apart, which is
 *  why the chat card names the chain in words. */
export function isValidEcxAddress(s: string): boolean {
	return isValidBtcAddress(s);
}

/** Validate an XMR address shape.  No checksum verify. */
export function isValidXmrAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return XMR_STANDARD_RE.test(s) || XMR_SUBADDRESS_RE.test(s) || XMR_INTEGRATED_RE.test(s);
}

/** Validate a HIVE or STEEM account name (the "address" of a transfer on
 *  those chains). */
export function isValidHiveSteemAccount(s: string): boolean {
	if (typeof s !== 'string') return false;
	return HIVE_STEEM_ACCOUNT_RE.test(s);
}

/** Validate a BitShares account name (the "address" of a BTS transfer). */
export function isValidBtsAccount(s: string): boolean {
	if (typeof s !== 'string') return false;
	return BTS_ACCOUNT_RE.test(s);
}

/** Validate a BLURT account name (the "address" for BLURT
 *  transfers).  Uses the canonical account regex; multi-segment
 *  names with dots are accepted. */
export function isValidBlurtAccount(s: string): boolean {
	if (typeof s !== 'string') return false;
	return BLURT_ACCOUNT_RE.test(s);
}

/** Validate a USDT address shape.  This is the ANY-NETWORK
 *  check — matches a plausibly-valid address on ERC-20, BEP-20
 *  (both EVM, same shape), TRC-20, or SPL.  For per-network
 *  validation (the network-pinned check the address-share
 *  modal does), use `validateUsdtAddress(network, address)`
 *  from `$lib/assets/networks`. */
export function isValidUsdtAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	// ERC-20 / BEP-20: 0x + 40 hex
	if (/^0x[a-fA-F0-9]{40}$/.test(s)) return true;
	// TRC-20: T + 33 base58
	if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(s)) return true;
	// SPL: base58 32-44 chars
	if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return true;
	return false;
}

/** Validate a USDT txid shape across all supported networks.
 *  Per-network validation lives in `validateUsdtTxid` in
 *  `$lib/assets/networks`. */
export function isValidUsdtTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	// EVM (ERC-20, BEP-20): 0x + 64 hex, or 64 hex without prefix
	if (/^(0x)?[a-fA-F0-9]{64}$/.test(s)) return true;
	// SPL: base58 87-88 chars
	if (/^[1-9A-HJ-NP-Za-km-z]{87,88}$/.test(s)) return true;
	return false;
}

/** Validate a USDC address shape across all supported networks
 *  (ERC-20, SPL, Base, Polygon).  Permissive
 *  check used by the form-level "is this even plausibly an
 *  address" gate.  For per-network pinning (the address-share
 *  modal's network-aware check), use `validateUsdcAddress(network,
 *  address)` from `$lib/assets/networks`.
 *
 *  Note ERC-20, Base, and Polygon all share the EVM 0x[40 hex]
 *  shape — the network picker, not this validator, is what
 *  disambiguates them at form time. */
export function isValidUsdcAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	// EVM (ERC-20, Base, Polygon): 0x + 40 hex
	if (/^0x[a-fA-F0-9]{40}$/.test(s)) return true;
	// SPL: base58 32-44 chars
	if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return true;
	return false;
}

/** Validate a USDC txid shape across all supported networks.
 *  Per-network validation lives in `validateUsdcTxid` in
 *  `$lib/assets/networks`. */
export function isValidUsdcTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	// EVM (ERC-20, Base, Polygon): 0x + 64 hex, or 64 hex without prefix
	if (/^(0x)?[a-fA-F0-9]{64}$/.test(s)) return true;
	// SPL: base58 64-90 chars (Solana signatures are typically 87-88)
	if (/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s)) return true;
	return false;
}

/** Validate a DAI address shape across all supported networks
 *  (ERC-20, Polygon, Base, Arbitrum).  ALL FOUR
 *  networks use the EVM 0x[40 hex] format, so this is just the
 *  EVM-address shape.  Per-network validation (which doesn't
 *  actually disambiguate the SHAPE here, but does pin which
 *  chain the picker locked in) lives in `validateDaiAddress` in
 *  `$lib/assets/networks`.  See ADR-0029 §3 — DAI has the
 *  highest cross-network address-confusion surface of any asset
 *  on Morphit because all 4 networks are visually identical. */
export function isValidDaiAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return /^0x[a-fA-F0-9]{40}$/.test(s);
}

/** Validate a DAI txid shape across all supported networks.
 *  All four are EVM-family (32-byte hash, displayed as 64 hex
 *  with optional 0x prefix).  Per-network validation lives in
 *  `validateDaiTxid` in `$lib/assets/networks`. */
export function isValidDaiTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	return /^(0x)?[a-fA-F0-9]{64}$/.test(s);
}

/** Validate a BCH address shape.  Accepts both
 *  CashAddr (with or without `bitcoincash:` prefix) and legacy
 *  P2PKH/P2SH formats — most modern BCH wallets emit CashAddr,
 *  but many still accept and display legacy.  Permissive shape
 *  check; the receiving wallet does checksum validation. */
export function isValidBchAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return (
		BCH_CASHADDR_PREFIXED_RE.test(s) ||
		BCH_CASHADDR_BARE_RE.test(s) ||
		BCH_LEGACY_P2PKH_RE.test(s) ||
		BCH_LEGACY_P2SH_RE.test(s)
	);
}

/** Validate a BCH txid shape.  Same 64-char lowercase hex
 *  format as BTC (sha256d of the transaction). */
export function isValidBchTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	return BCH_TXID_RE.test(s);
}

/** Validate an LTC address shape.  Accepts the
 *  four current LTC formats: legacy P2PKH (`L...`), modern P2SH
 *  (`M...`), deprecated P2SH (`3...` — BTC-shape ambiguous per
 *  ADR-0025 §4), and bech32/bech32m (`ltc1...`).  Permissive
 *  shape check; the receiving wallet does checksum and
 *  chain-binding validation. */
export function isValidLtcAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return (
		LTC_LEGACY_P2PKH_RE.test(s) ||
		LTC_LEGACY_P2SH_M_RE.test(s) ||
		LTC_LEGACY_P2SH_3_RE.test(s) ||
		LTC_BECH32_RE.test(s)
	);
}

/** Validate an LTC txid shape.  Same 64-char lowercase hex
 *  format as BTC (sha256d of the transaction). */
export function isValidLtcTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	return LTC_TXID_RE.test(s);
}

/** Validate a DASH address shape.  Accepts both
 *  P2PKH (`X...`, 34 chars) and P2SH (`7...`, 34 chars).
 *  Permissive shape check; the receiving wallet does
 *  checksum and chain-binding validation.  Dash deliberately
 *  chose prefixes that don't collide with BTC's `1`/`3`. */
export function isValidDashAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return DASH_P2PKH_RE.test(s) || DASH_P2SH_RE.test(s);
}

/** Validate a DASH txid shape.  Same 64-char lowercase hex
 *  format as the rest of the BTC family. */
export function isValidDashTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	return DASH_TXID_RE.test(s);
}

/** Validate a DOGE address shape.  Accepts both
 *  P2PKH (`D...`, 34 chars) and P2SH (`9.../A...`, 34 chars).
 *  Permissive shape check; the receiving wallet does checksum
 *  and chain-binding validation.  Dogecoin has no bech32/segwit
 *  support as of 2026-05; only legacy base58 addresses exist. */
export function isValidDogeAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return DOGE_P2PKH_RE.test(s) || DOGE_P2SH_RE.test(s);
}

/** Validate a DOGE txid shape.  Same 64-char lowercase hex
 *  format as the rest of the BTC family. */
export function isValidDogeTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	return DOGE_TXID_RE.test(s);
}

/** Validate a ZEC address shape.  Accepts all
 *  four formats: t1/t3 transparent (base58), zs1 Sapling shielded
 *  (bech32, exactly 78 chars), u1 Unified Address (bech32m,
 *  variable length).  See ZEC_T_RE / ZEC_ZS_RE / ZEC_U_RE
 *  docblocks above for the per-format rationale. */
export function isValidZecAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return ZEC_T_RE.test(s) || ZEC_ZS_RE.test(s) || ZEC_U_RE.test(s);
}

/** Validate a ZEC txid shape.  Same 64-char lowercase hex
 *  for both transparent and shielded transactions — the
 *  shielded inputs/outputs are hidden inside the tx, but
 *  the txid itself is canonical and shareable. */
export function isValidZecTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	return ZEC_TXID_RE.test(s);
}

/** Validate an ARRR address shape: `zs1` Sapling (bech32,
 *  exactly 78 chars) or `pirate1` Ironwood (bech32, exactly
 *  82 chars).  No transparent (t1/t3) — every Pirate Chain
 *  transaction is shielded.  No Unified Address (u1). */
export function isValidArrrAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return ARRR_ZS_RE.test(s) || ARRR_IRONWOOD_RE.test(s);
}

/** Validate an ARRR txid shape.  Same 64-char lowercase hex
 *  as ZEC and the BTC family on the wire; shielded inputs and
 *  outputs are hidden inside the tx but the txid itself is
 *  canonical and shareable. */
export function isValidArrrTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	return ARRR_TXID_RE.test(s);
}

/** Validate a DCR address shape.  Decred has
 *  two receive-address formats: `Ds` P2PKH-Secp256k1 and `Dc`
 *  P2SH.  Other prefixes (extended pubkey/privkey, Edwards-curve)
 *  are NOT used for regular receive and are rejected. */
export function isValidDcrAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return DCR_RE.test(s);
}

/** Validate a DCR txid shape.  Same 64-char lowercase hex as
 *  the BTC family on the wire; Decred forked from a Bitcoin-
 *  derived codebase and inherited the SHA-256 txid convention. */
export function isValidDcrTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	return DCR_TXID_RE.test(s);
}

/** Validate a SOL address shape.  Solana
 *  public keys are 32 bytes base58-encoded (32-44 chars).  Same
 *  shape as USDT/USDC SPL token-account addresses; context
 *  disambiguates at the order layer (LL #50 same-format-
 *  different-chain pattern). */
export function isValidSolAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return SOL_RE.test(s);
}

/** Validate a SOL txid shape.  Solana
 *  transaction signatures are 64 bytes base58-encoded (87-88
 *  chars).  Different format from the BTC family's 64-hex
 *  convention. */
export function isValidSolTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	return SOL_TXID_RE.test(s);
}

/** Validate an ETH address shape.  Ethereum
 *  addresses are 20-byte hex with 0x prefix — exactly 42 chars.
 *  Both lowercase and EIP-55 mixed-case checksum accepted.
 *  Same shape as every EVM token-account address; context
 *  disambiguates at the order layer per LL #50. */
export function isValidEthAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return ETH_RE.test(s);
}

/** Validate an ETH txid shape.  Ethereum
 *  transaction hashes are 32 bytes hex with optional 0x prefix.
 *  Same shape as the EVM stablecoin txid forms. */
export function isValidEthTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	return ETH_TXID_RE.test(s);
}

/** Validate an XRP address shape.  XRPL
 *  addresses start with 'r' followed by 24-34 base58 chars.
 *  Address-prefix 'r' is unique among Morphit assets — no
 *  cross-asset overlap is expected at this regex.  Destination
 *  tags are validated separately. */
export function isValidXrpAddress(s: string): boolean {
	if (typeof s !== 'string') return false;
	return XRP_RE.test(s);
}

/** Validate an XRP txid shape.  XRPL
 *  transaction hashes are 256-bit hex (64 chars, no prefix).
 *  Same shape as BTC family hex txids; XRPL convention is
 *  uppercase but we accept both cases. */
export function isValidXrpTxid(s: string): boolean {
	if (typeof s !== 'string') return false;
	return XRP_TXID_RE.test(s);
}

/** Dispatch by method. */
export function isValidAddress(method: ChatAssetTicker, addr: string): boolean {
	if (method === 'btc') return isValidBtcAddress(addr);
	if (method === 'xmr') return isValidXmrAddress(addr);
	if (method === 'blurt') return isValidBlurtAccount(addr);
	if (method === 'usdt') return isValidUsdtAddress(addr);
	if (method === 'usdc') return isValidUsdcAddress(addr);
	if (method === 'dai') return isValidDaiAddress(addr);
	if (method === 'bch') return isValidBchAddress(addr);
	if (method === 'ltc') return isValidLtcAddress(addr);
	if (method === 'dash') return isValidDashAddress(addr);
	if (method === 'doge') return isValidDogeAddress(addr);
	if (method === 'zec') return isValidZecAddress(addr);
	if (method === 'arrr') return isValidArrrAddress(addr);
	if (method === 'dcr') return isValidDcrAddress(addr);
	if (method === 'sol') return isValidSolAddress(addr);
	if (method === 'eth') return isValidEthAddress(addr);
	if (method === 'xrp') return isValidXrpAddress(addr);
	if (method === 'ecx') return isValidEcxAddress(addr);
	if (method === 'hive' || method === 'steem') return isValidHiveSteemAccount(addr);
	if (method === 'bts') return isValidBtsAccount(addr);
	// Barter is goods, not a coin: no address.
	if (method === 'barter') return false;
	// Every ticker is handled above: a new coin does not compile until it has
	// its own address check here (without it, every address of it is refused).
	const unhandled: never = method;
	void unhandled;
	return false;
}

/** Validate a txid. */
export function isValidTxid(method: ChatAssetTicker, txid: string): boolean {
	if (typeof txid !== 'string') return false;
	if (method === 'btc') return BTC_TXID_RE.test(txid);
	if (method === 'xmr') return XMR_TXID_RE.test(txid);
	if (method === 'blurt') return BLURT_TXID_RE.test(txid);
	if (method === 'usdt') return isValidUsdtTxid(txid);
	if (method === 'usdc') return isValidUsdcTxid(txid);
	if (method === 'dai') return isValidDaiTxid(txid);
	if (method === 'bch') return isValidBchTxid(txid);
	if (method === 'ltc') return isValidLtcTxid(txid);
	if (method === 'dash') return isValidDashTxid(txid);
	if (method === 'doge') return isValidDogeTxid(txid);
	if (method === 'zec') return isValidZecTxid(txid);
	if (method === 'arrr') return isValidArrrTxid(txid);
	if (method === 'dcr') return isValidDcrTxid(txid);
	if (method === 'sol') return isValidSolTxid(txid);
	if (method === 'eth') return isValidEthTxid(txid);
	if (method === 'xrp') return isValidXrpTxid(txid);
	// eCash keeps Bitcoin's transaction format.
	if (method === 'ecx') return BTC_TXID_RE.test(txid);
	if (method === 'hive' || method === 'steem' || method === 'bts') {
		return GRAPHENE_TXID_RE.test(txid);
	}
	// Barter is goods, not a coin: no transaction id.
	if (method === 'barter') return false;
	// Every ticker is handled above: a new coin does not compile until it has
	// its own txid check here (without it, every txid of it is refused).
	const unhandled: never = method;
	void unhandled;
	return false;
}

/** Encode an address-handoff payload as a JSON string ready to
 *  be encrypted.  Throws if any field fails validation —
 *  callers should validate at the UI layer before invoking
 *  this so they can surface inline errors instead of crashing.
 *
 *  Field naming: the WIRE format uses `order_permlink` (snake
 *  case, matching the rest of Morphit's on-chain payload
 *  convention).  The TS interface uses camelCase.  This
 *  function maps. */
export function encodeAddressPayload(p: AddressPayload): string {
	if (p.v !== 1) throw new Error('payload: unsupported version');
	if (p.kind !== 'morphit_addr') throw new Error('payload: wrong kind');
	if (!isChatPaymentMethod(p.method)) {
		throw new Error('payload: invalid method');
	}
	if (!isValidAddress(p.method, p.address)) {
		throw new Error('payload: invalid address shape');
	}
	if (p.amount !== undefined && p.amount !== '' && !AMOUNT_RE.test(p.amount)) {
		throw new Error('payload: invalid amount');
	}
	if (
		p.orderPermlink !== undefined &&
		p.orderPermlink !== '' &&
		!ORDER_PERMLINK_RE.test(p.orderPermlink)
	) {
		throw new Error('payload: invalid order_permlink');
	}
	if (p.note !== undefined && p.note !== '') {
		if (p.note.length > MAX_NOTE_LEN) {
			throw new Error('payload: note too long');
		}
		if (noteHasForbiddenChars(p.note)) {
			// Phase F.5 audit fix (F-1).
			throw new Error('payload: note contains forbidden characters');
		}
	}
	if (p.memo !== undefined && p.memo !== '') {
		// Phase F.5 audit fix (F-3) — memo is BLURT-only; v1.24.0: the
		// account-name coins (HIVE, STEEM, BTS) carry the trade's memo too.
		if (!isAccountNameCoin(p.method)) {
			throw new Error('payload: memo is only valid for an account-name coin');
		}
		if (!MEMO_RE.test(p.memo)) {
			throw new Error('payload: invalid memo');
		}
	}

	// Phase F.5 audit fix (F-8) — normalize BLURT amount to 3
	// decimals matching the chain's storage precision.  The
	// seller might type more decimals (the wire format permits
	// up to 12), but the buyer's wallet will broadcast with 3
	// via formatBlurtAmount.  If we don't normalize on encode,
	// the verifier later compares the seller's high-precision
	// expectation against the chain's 3-decimal reality and
	// flags false mismatch on the 4th decimal.
	//
	// Round UP (Math.ceil) for symmetry with formatBlurtAmount —
	// sellers get slightly overpaid rather than slightly
	// underpaid.
	const normalizedAmount =
		p.amount !== undefined && p.method === 'blurt'
			? `${(Math.ceil(parseFloat(p.amount) * 1000) / 1000).toFixed(3)}`
			: p.amount;

	const wire: Record<string, unknown> = {
		v: 1,
		kind: 'morphit_addr',
		method: p.method,
		address: p.address
	};
	// Phase F.5 audit fix (F-6) — treat empty-string optionals as
	// "field absent" so the wire format doesn't waste plaintext
	// budget on `note: ""`, etc.  Saves ~11 chars per omitted
	// field (`,"note":""`) in encrypted payload size.
	if (normalizedAmount !== undefined && normalizedAmount !== '') wire.amount = normalizedAmount;
	if (p.orderPermlink !== undefined && p.orderPermlink !== '')
		wire.order_permlink = p.orderPermlink;
	if (p.note !== undefined && p.note !== '') wire.note = p.note;
	if (p.memo !== undefined && p.memo !== '') wire.memo = p.memo;
	// inline-fix — pre-existing latent bug: USDT
	// `network` field was on the AddressPayload interface but
	// the encoder dropped it from the wire shape, breaking
	// USDT cross-network display in ChatMessage on the receiving
	// side.  Fixed here as it's the same pattern as the
	// adjacent payjoin_endpoint addition.  Now USDT addresses
	// shared via chat carry the network identifier through to
	// the receiver, which is what the design intended.
	//
	// symmetric encoder-side defense-in-depth
	// matching the decoder's SEC-3 fix.  Without these checks, a
	// buggy caller could pass `{method:'usdc', network:'erc20',
	// address:'<spl-base58>'}` and the encoder would emit a wire
	// message the receiver decoder would then reject (cf. SEC-3) —
	// the sender thinking they sent something valid.  Catching at
	// the encoder produces a clearer developer-time error.  TS
	// types enforce this at compile time but `as`-cast escape
	// hatches in callers can bypass; encoder is the runtime gate.
	//
	// symmetric to decoder: refuse to emit a
	// multi-network message without the network field.  Closes the
	// missing-required-field hole at both encode and decode.
	if (
		(p.method === 'usdt' || p.method === 'usdc' || p.method === 'dai') &&
		(p.network === undefined || p.network === '')
	) {
		throw new Error(`payload: network field is REQUIRED for method='${p.method}'`);
	}
	if (p.network !== undefined && p.network !== '') {
		if (p.method === 'usdt') {
			const validUsdtNets = new Set(['erc20', 'trc20', 'spl', 'bep20']);
			if (!validUsdtNets.has(p.network)) {
				throw new Error(`payload: invalid network '${p.network}' for USDT`);
			}
			if (!validateUsdtAddress(p.network as UsdtNetwork, p.address)) {
				throw new Error(`payload: address shape does not match USDT network '${p.network}'`);
			}
		} else if (p.method === 'usdc') {
			const validUsdcNets = new Set(['erc20', 'spl', 'base', 'polygon']);
			if (!validUsdcNets.has(p.network)) {
				throw new Error(`payload: invalid network '${p.network}' for USDC`);
			}
			if (!validateUsdcAddress(p.network as UsdcNetwork, p.address)) {
				throw new Error(`payload: address shape does not match USDC network '${p.network}'`);
			}
		} else if (p.method === 'dai') {
			// DAI 4 networks per ADR-0029 §1.
			// All EVM-family; per-network address validation enforced
			// by validateDaiAddress (each network has its own pinned
			// regex even though they all share the EVM shape — this
			// is the cross-network-mis-send hardening
			// SEC-3 / SEC-6 pattern).
			const validDaiNets = new Set(['erc20', 'polygon', 'base', 'arbitrum']);
			if (!validDaiNets.has(p.network)) {
				throw new Error(`payload: invalid network '${p.network}' for DAI`);
			}
			if (!validateDaiAddress(p.network as DaiNetwork, p.address)) {
				throw new Error(`payload: address shape does not match DAI network '${p.network}'`);
			}
		} else {
			// Single-network method shipping a `network` value is
			// always a caller bug — refuse rather than silently
			// emit a malformed wire-format message.
			throw new Error(
				`payload: network field is only valid for multi-network methods (got method='${p.method}')`
			);
		}
		wire.network = p.network;
	}
	// PayJoin (BIP-78) endpoint URL.  BTC-only; the
	// encoder enforces method='btc' as defense-in-depth (UI
	// already gates the input field to BTC).  Wire-format field
	// name uses snake_case `payjoin_endpoint` to match the
	// existing convention (order_permlink, etc.).
	if (p.payjoinEndpoint !== undefined && p.payjoinEndpoint !== '') {
		if (p.method !== 'btc') {
			throw new Error('payload: payjoin_endpoint is only valid for btc method');
		}
		// Sanity check: must parse as a URL.  PayJoin endpoints
		// per BIP-78 should be HTTPS or .onion; we don't enforce
		// either at the encoder level (operator may run a
		// privately-trusted plain-HTTP endpoint on a LAN) but
		// rejecting unparseable strings catches obvious typos.
		try {
			// eslint-disable-next-line no-new
			new URL(p.payjoinEndpoint);
		} catch {
			throw new Error('payload: invalid payjoin_endpoint URL');
		}
		wire.payjoin_endpoint = p.payjoinEndpoint;
	}
	return JSON.stringify(wire);
}

/** Encode a funds-sent payload. */
export function encodeFundsSentPayload(p: FundsSentPayload): string {
	if (p.v !== 1) throw new Error('payload: unsupported version');
	if (p.kind !== 'morphit_funds_sent') throw new Error('payload: wrong kind');
	if (!isChatPaymentMethod(p.method)) {
		throw new Error('payload: invalid method');
	}
	if (!isValidTxid(p.method, p.txid)) {
		throw new Error('payload: invalid txid shape');
	}
	if (p.amount !== undefined && p.amount !== '' && !AMOUNT_RE.test(p.amount)) {
		throw new Error('payload: invalid amount');
	}
	if (
		p.orderPermlink !== undefined &&
		p.orderPermlink !== '' &&
		!ORDER_PERMLINK_RE.test(p.orderPermlink)
	) {
		throw new Error('payload: invalid order_permlink');
	}
	if (p.note !== undefined && p.note !== '') {
		if (p.note.length > MAX_NOTE_LEN) {
			throw new Error('payload: note too long');
		}
		if (noteHasForbiddenChars(p.note)) {
			// Phase F.5 audit fix (F-1).
			throw new Error('payload: note contains forbidden characters');
		}
	}
	if (p.memo !== undefined && p.memo !== '') {
		// Phase F.5 audit fix (F-3) — memo is BLURT-only; v1.24.0: the
		// account-name coins (HIVE, STEEM, BTS) carry the trade's memo too.
		if (!isAccountNameCoin(p.method)) {
			throw new Error('payload: memo is only valid for an account-name coin');
		}
		if (!MEMO_RE.test(p.memo)) {
			throw new Error('payload: invalid memo');
		}
	}

	// Phase F.5 audit fix (F-8) — same normalization as
	// encodeAddressPayload.  The buyer's echoed amount should
	// match the chain's 3-decimal precision since that's what
	// the chain transfer actually carries.
	const normalizedAmount =
		p.amount !== undefined && p.method === 'blurt'
			? `${(Math.ceil(parseFloat(p.amount) * 1000) / 1000).toFixed(3)}`
			: p.amount;

	const wire: Record<string, unknown> = {
		v: 1,
		kind: 'morphit_funds_sent',
		method: p.method,
		txid: p.txid
	};
	// F-6: skip empty-string optionals.
	if (normalizedAmount !== undefined && normalizedAmount !== '') wire.amount = normalizedAmount;
	if (p.orderPermlink !== undefined && p.orderPermlink !== '')
		wire.order_permlink = p.orderPermlink;
	if (p.note !== undefined && p.note !== '') wire.note = p.note;
	if (p.memo !== undefined && p.memo !== '') wire.memo = p.memo;
	if (p.txKey !== undefined && p.txKey !== '') {
		if (p.method !== 'xmr' || !XMR_TX_KEY_RE.test(p.txKey)) {
			throw new Error('payload: tx_key is a Monero transaction key (64×n hex)');
		}
		wire.tx_key = p.txKey;
	}
	if (p.block !== undefined) {
		if (p.method !== 'blurt' || !isBlockNumber(p.block)) {
			throw new Error('payload: block is a BLURT block number');
		}
		wire.block = p.block;
	}
	// inline-fix — same latent bug as encodeAddressPayload:
	// FundsSent USDT messages were dropping the network field on
	// the wire, breaking the per-network explorer-link rendering
	// in ChatMessage.  Fixed symmetrically here.
	//
	// symmetric encoder-side per-network txid
	// validation matching the decoder's SEC-3 fix.  Same posture as
	// encodeAddressPayload: a buggy caller passing mismatched
	// method/network/txid produces a clear developer-time error
	// rather than a silent wire-format message that the receiver
	// then discards.
	//
	// symmetric to decoder: refuse to emit a
	// multi-network funds_sent message without the network field.
	if (
		(p.method === 'usdt' || p.method === 'usdc' || p.method === 'dai') &&
		(p.network === undefined || p.network === '')
	) {
		throw new Error(`payload: network field is REQUIRED for funds_sent method='${p.method}'`);
	}
	if (p.network !== undefined && p.network !== '') {
		if (p.method === 'usdt') {
			const validUsdtNets = new Set(['erc20', 'trc20', 'spl', 'bep20']);
			if (!validUsdtNets.has(p.network)) {
				throw new Error(`payload: invalid network '${p.network}' for USDT funds_sent`);
			}
			if (!validateUsdtTxid(p.network as UsdtNetwork, p.txid)) {
				throw new Error(`payload: txid shape does not match USDT network '${p.network}'`);
			}
		} else if (p.method === 'usdc') {
			const validUsdcNets = new Set(['erc20', 'spl', 'base', 'polygon']);
			if (!validUsdcNets.has(p.network)) {
				throw new Error(`payload: invalid network '${p.network}' for USDC funds_sent`);
			}
			if (!validateUsdcTxid(p.network as UsdcNetwork, p.txid)) {
				throw new Error(`payload: txid shape does not match USDC network '${p.network}'`);
			}
		} else if (p.method === 'dai') {
			// DAI 4 networks.
			const validDaiNets = new Set(['erc20', 'polygon', 'base', 'arbitrum']);
			if (!validDaiNets.has(p.network)) {
				throw new Error(`payload: invalid network '${p.network}' for DAI funds_sent`);
			}
			if (!validateDaiTxid(p.network as DaiNetwork, p.txid)) {
				throw new Error(`payload: txid shape does not match DAI network '${p.network}'`);
			}
		} else {
			throw new Error(
				`payload: network field is only valid for multi-network methods (got method='${p.method}')`
			);
		}
		wire.network = p.network;
	}
	return JSON.stringify(wire);
}

// ─── Mailing address + Shipment: one validator, used by the encoders ──

/** Why a mailing-address payload can't be sent. Stable codes: the modal
 *  maps them to its own strings (never shows the encoder's message). */
export type MailingAddressProblem =
	| 'country_invalid'
	| 'street_required'
	| 'street_too_long'
	| 'city_required'
	| 'city_too_long'
	| 'postal_code_length'
	| 'street2_too_long'
	| 'state_too_long'
	| 'recipient_name_too_long'
	| 'note_too_long'
	| 'note_forbidden_chars'
	| 'field_forbidden_chars'
	| 'order_permlink_invalid'
	| 'too_long_to_send';

/** Why a shipment payload can't be sent. */
export type ShipmentProblem =
	| 'carrier_invalid'
	| 'tracking_invalid'
	| 'custom_carrier_name_too_long'
	| 'custom_tracking_url_invalid'
	| 'note_too_long'
	| 'note_forbidden_chars'
	| 'field_forbidden_chars'
	| 'order_permlink_invalid'
	| 'too_long_to_send';

/** Thrown by the mailing-address and shipment encoders; `problem` is the
 *  same code the matching validator returns. */
export class PayloadValidationError extends Error {
	constructor(readonly problem: MailingAddressProblem | ShipmentProblem) {
		super(`payload: ${problem}`);
		this.name = 'PayloadValidationError';
	}
}

function noteProblem(
	note: string | undefined,
	max: number
): 'note_too_long' | 'note_forbidden_chars' | null {
	if (note === undefined || note === '') return null;
	if (note.length > max) return 'note_too_long';
	if (noteHasForbiddenChars(note)) return 'note_forbidden_chars';
	return null;
}

/**
 * v1.21.14 full chat audit, W-L9: the free-text fields a reader sees as text
 * (street, city, name, carrier, …) refuse control and direction-override
 * characters, as the notes always did. A hostile peer could otherwise make a
 * mailing address or a carrier name read differently from what it says —
 * U+202E reverses what follows it. Same rule on encode and decode.
 */
function fieldsHaveForbiddenChars(...fields: (string | undefined)[]): boolean {
	return fields.some((f) => typeof f === 'string' && noteHasForbiddenChars(f));
}

function permlinkProblem(permlink: string | undefined): 'order_permlink_invalid' | null {
	return permlink !== undefined && permlink !== '' && !ORDER_PERMLINK_RE.test(permlink)
		? 'order_permlink_invalid'
		: null;
}

/**
 * The first reason `p` can't be encoded, or null. Exactly the encoder's rule,
 * so a form that checks this with the values it will send never reaches an
 * encoder error. PURE.
 */
export function mailingAddressProblem(p: MailingAddressPayload): MailingAddressProblem | null {
	if (!isValidCountryCode(p.country)) return 'country_invalid';
	if (typeof p.street !== 'string' || p.street.length === 0) return 'street_required';
	if (p.street.length > MAILING_ADDRESS_LIMITS.streetMax) return 'street_too_long';
	if (typeof p.city !== 'string' || p.city.length === 0) return 'city_required';
	if (p.city.length > MAILING_ADDRESS_LIMITS.cityMax) return 'city_too_long';
	if (
		typeof p.postalCode !== 'string' ||
		p.postalCode.length < MAILING_ADDRESS_LIMITS.postalCodeMin ||
		p.postalCode.length > MAILING_ADDRESS_LIMITS.postalCodeMax
	)
		return 'postal_code_length';
	if (p.street2 !== undefined && p.street2.length > MAILING_ADDRESS_LIMITS.streetMax)
		return 'street2_too_long';
	if (p.state !== undefined && p.state.length > MAILING_ADDRESS_LIMITS.stateMax)
		return 'state_too_long';
	if (
		p.recipientName !== undefined &&
		p.recipientName.length > MAILING_ADDRESS_LIMITS.recipientNameMax
	)
		return 'recipient_name_too_long';
	if (fieldsHaveForbiddenChars(p.street, p.street2, p.city, p.state, p.postalCode, p.recipientName))
		return 'field_forbidden_chars';
	const other =
		noteProblem(p.note, MAILING_ADDRESS_LIMITS.noteMax) ?? permlinkProblem(p.orderPermlink);
	if (other !== null) return other;
	// W-M5: everything valid, and still too long to travel as one message.
	return fitsChatMessage(mailingAddressWire(p)) ? null : 'too_long_to_send';
}

/**
 * The first reason `p` can't be encoded, or null (the encoder's rule). The
 * carrier must be a canonical carrier key or 'other'; the carrier registry
 * itself is the form's business. PURE.
 */
export function shipmentProblem(p: ShipmentPayload): ShipmentProblem | null {
	if (typeof p.carrier !== 'string' || !/^[a-z0-9_]{2,32}$/.test(p.carrier))
		return 'carrier_invalid';
	if (!isValidTrackingNumber(p.tracking)) return 'tracking_invalid';
	if (p.carrier === 'other') {
		if (
			p.customCarrierName !== undefined &&
			p.customCarrierName.length > SHIPMENT_LIMITS.customCarrierNameMax
		)
			return 'custom_carrier_name_too_long';
		if (p.customTrackingUrl !== undefined && !isValidCustomTrackingUrl(p.customTrackingUrl))
			return 'custom_tracking_url_invalid';
		if (fieldsHaveForbiddenChars(p.customCarrierName)) return 'field_forbidden_chars';
	}
	const other = noteProblem(p.note, SHIPMENT_LIMITS.noteMax) ?? permlinkProblem(p.orderPermlink);
	if (other !== null) return other;
	// W-M5: everything valid, and still too long to travel as one message.
	return fitsChatMessage(shipmentWire(p)) ? null : 'too_long_to_send';
}

/**
 * Encode a mailing-address payload. Throws PayloadValidationError on input
 * `mailingAddressProblem` refuses — callers check that first.
 *
 * PRIVACY NOTE: the encoded JSON ends up in chat plaintext
 * (which IS E2E-encrypted en route).  This function does not
 * write to the indexer or chain; the chat message is only
 * accessible to the two trade participants.
 */
export function encodeMailingAddressPayload(p: MailingAddressPayload): string {
	if (p.v !== 1) throw new Error('payload: unsupported version');
	if (p.kind !== 'morphit_mailing_address') throw new Error('payload: wrong kind');
	const problem = mailingAddressProblem(p);
	if (problem !== null) throw new PayloadValidationError(problem);
	return mailingAddressWire(p);
}

/** The wire JSON of a mailing address, unchecked (the encoder checks). */
function mailingAddressWire(p: MailingAddressPayload): string {
	const wire: Record<string, unknown> = {
		v: 1,
		kind: 'morphit_mailing_address',
		country: p.country,
		street: p.street,
		city: p.city,
		postal_code: p.postalCode
	};
	if (p.street2 !== undefined && p.street2 !== '') wire.street2 = p.street2;
	if (p.state !== undefined && p.state !== '') wire.state = p.state;
	if (p.recipientName !== undefined && p.recipientName !== '')
		wire.recipient_name = p.recipientName;
	if (p.note !== undefined && p.note !== '') wire.note = p.note;
	if (p.orderPermlink !== undefined && p.orderPermlink !== '')
		wire.order_permlink = p.orderPermlink;
	return JSON.stringify(wire);
}

/**
 * Encode a shipment payload. Throws PayloadValidationError on input
 * `shipmentProblem` refuses.
 */
export function encodeShipmentPayload(p: ShipmentPayload): string {
	if (p.v !== 1) throw new Error('payload: unsupported version');
	if (p.kind !== 'morphit_shipment') throw new Error('payload: wrong kind');
	const problem = shipmentProblem(p);
	if (problem !== null) throw new PayloadValidationError(problem);
	return shipmentWire(p);
}

/** The wire JSON of a shipment, unchecked (the encoder checks). */
function shipmentWire(p: ShipmentPayload): string {
	const wire: Record<string, unknown> = {
		v: 1,
		kind: 'morphit_shipment',
		carrier: p.carrier,
		tracking: p.tracking
	};
	if (p.carrier === 'other' && p.customCarrierName !== undefined && p.customCarrierName !== '')
		wire.custom_carrier_name = p.customCarrierName;
	if (p.carrier === 'other' && p.customTrackingUrl !== undefined && p.customTrackingUrl !== '')
		wire.custom_tracking_url = p.customTrackingUrl;
	if (p.note !== undefined && p.note !== '') wire.note = p.note;
	if (p.orderPermlink !== undefined && p.orderPermlink !== '')
		wire.order_permlink = p.orderPermlink;
	return JSON.stringify(wire);
}

/** Decode a plaintext string into a structured payload, an
 *  unknown-version marker, or a plaintext fallback.  Never
 *  throws — caller can rely on the result tag.
 *
 *  The fallback to plaintext is critical: if a user types a
 *  message that happens to start with `{`, JSON.parse might
 *  succeed but the shape check will fail; we render as
 *  plaintext.  Conversely, a future v:2 message we don't
 *  understand renders as `unknown_version` so the UI can show
 *  "this message uses a newer protocol — please update" rather
 *  than the raw JSON. */
/**
 * Encode an OrderSettledElsewherePayload to wire JSON. The
 * wire carries ONLY the order permlink — no text — because each recipient
 * renders the localized copy itself. See the interface for the full rationale.
 */
export function encodeOrderSettledElsewherePayload(p: OrderSettledElsewherePayload): string {
	if (p.v !== 1) throw new Error('payload: unsupported version');
	if (p.kind !== 'morphit_order_settled_elsewhere') throw new Error('payload: wrong kind');
	if (typeof p.orderPermlink !== 'string' || !ORDER_PERMLINK_RE.test(p.orderPermlink)) {
		throw new Error('payload: invalid order_permlink');
	}
	return JSON.stringify({
		v: 1,
		kind: 'morphit_order_settled_elsewhere',
		order_permlink: p.orderPermlink
	});
}

export function decodePayload(plaintext: string): DecodeResult {
	if (typeof plaintext !== 'string') return { kind: 'plaintext' };
	const trimmed = plaintext.trim();
	if (!trimmed.startsWith('{')) return { kind: 'plaintext' };

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return { kind: 'plaintext' };
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return { kind: 'plaintext' };
	}
	const o = parsed as Record<string, unknown>;
	// Version check.
	if (typeof o.v !== 'number') return { kind: 'plaintext' };
	if (o.v !== 1) return { kind: 'unknown_version', version: o.v };

	if (o.kind === 'morphit_addr') {
		if (typeof o.method !== 'string') return { kind: 'plaintext' };
		if (!isChatPaymentMethod(o.method)) return { kind: 'plaintext' };
		if (typeof o.address !== 'string') return { kind: 'plaintext' };
		if (!isValidAddress(o.method, o.address)) return { kind: 'plaintext' };
		const payload: AddressPayload = {
			v: 1,
			kind: 'morphit_addr',
			method: o.method,
			address: o.address
		};
		const result = optionalFieldsAddress(payload, o);
		if (result === null) return { kind: 'plaintext' };
		return { kind: 'address', payload: result };
	}

	if (o.kind === 'morphit_funds_sent') {
		if (typeof o.method !== 'string') return { kind: 'plaintext' };
		if (!isChatPaymentMethod(o.method)) return { kind: 'plaintext' };
		if (typeof o.txid !== 'string') return { kind: 'plaintext' };
		if (!isValidTxid(o.method, o.txid)) return { kind: 'plaintext' };
		const payload: FundsSentPayload = {
			v: 1,
			kind: 'morphit_funds_sent',
			method: o.method,
			txid: o.txid
		};
		const result = optionalFieldsFundsSent(payload, o);
		if (result === null) return { kind: 'plaintext' };
		return { kind: 'funds_sent', payload: result };
	}

	if (o.kind === 'morphit_order_settled_elsewhere') {
		// System message — the only field is the order it refers to.
		if (typeof o.order_permlink !== 'string' || !ORDER_PERMLINK_RE.test(o.order_permlink)) {
			return { kind: 'plaintext' };
		}
		return {
			kind: 'order_settled_elsewhere',
			payload: {
				v: 1,
				kind: 'morphit_order_settled_elsewhere',
				orderPermlink: o.order_permlink
			}
		};
	}

	// mailing-address decoder.  All required fields must
	// be present + shape-valid; optional fields are length-bounded.
	if (o.kind === 'morphit_mailing_address') {
		if (!isValidCountryCode(o.country)) return { kind: 'plaintext' };
		if (typeof o.street !== 'string' || o.street.length === 0) return { kind: 'plaintext' };
		if (o.street.length > MAILING_ADDRESS_LIMITS.streetMax) return { kind: 'plaintext' };
		if (typeof o.city !== 'string' || o.city.length === 0) return { kind: 'plaintext' };
		if (o.city.length > MAILING_ADDRESS_LIMITS.cityMax) return { kind: 'plaintext' };
		if (typeof o.postal_code !== 'string') return { kind: 'plaintext' };
		if (
			o.postal_code.length < MAILING_ADDRESS_LIMITS.postalCodeMin ||
			o.postal_code.length > MAILING_ADDRESS_LIMITS.postalCodeMax
		)
			return { kind: 'plaintext' };
		const payload: MailingAddressPayload = {
			v: 1,
			kind: 'morphit_mailing_address',
			country: o.country,
			street: o.street,
			city: o.city,
			postalCode: o.postal_code
		};
		const result = optionalFieldsMailingAddress(payload, o);
		if (result === null) return { kind: 'plaintext' };
		// W-L9: no control / direction-override characters in what is shown.
		if (
			fieldsHaveForbiddenChars(
				result.street,
				result.street2,
				result.city,
				result.state,
				result.postalCode,
				result.recipientName
			)
		)
			return { kind: 'plaintext' };
		return { kind: 'mailing_address', payload: result };
	}

	// shipment decoder.
	if (o.kind === 'morphit_shipment') {
		if (typeof o.carrier !== 'string' || !/^[a-z0-9_]{2,32}$/.test(o.carrier))
			return { kind: 'plaintext' };
		if (!isValidTrackingNumber(o.tracking)) return { kind: 'plaintext' };
		const payload: ShipmentPayload = {
			v: 1,
			kind: 'morphit_shipment',
			carrier: o.carrier,
			tracking: o.tracking
		};
		const result = optionalFieldsShipment(payload, o);
		if (result === null) return { kind: 'plaintext' };
		// W-L9: the carrier name is shown as text.
		if (fieldsHaveForbiddenChars(result.customCarrierName)) return { kind: 'plaintext' };
		return { kind: 'shipment', payload: result };
	}

	// Phase F.5 audit fix (F-2) — known version (v:1) but unknown
	// kind.  Likely a future protocol addition (e.g.
	// morphit_dispute) that this client doesn't recognize.  Surface
	// as unknown_kind so the UI can show "old client, please
	// update" rather than rendering raw JSON.
	if (typeof o.kind === 'string' && o.kind.startsWith('morphit_')) {
		return { kind: 'unknown_kind', name: o.kind };
	}

	return { kind: 'plaintext' };
}

function optionalFieldsAddress(
	base: AddressPayload,
	o: Record<string, unknown>
): AddressPayload | null {
	// Phase F.5 audit fix (F-5) — `Object.hasOwn(o, k)` instead of
	// `k in o`.  The `in` operator walks the prototype chain; if
	// the input object inherited from something with `amount`,
	// `note`, etc. on its prototype (unlikely but possible with
	// untrusted data), we'd see a phantom field.  Defense in depth.
	let amount: string | undefined;
	let orderPermlink: string | undefined;
	let note: string | undefined;
	if (Object.hasOwn(o, 'amount')) {
		if (typeof o.amount !== 'string' || !AMOUNT_RE.test(o.amount)) return null;
		amount = o.amount;
	}
	if (Object.hasOwn(o, 'order_permlink')) {
		if (typeof o.order_permlink !== 'string' || !ORDER_PERMLINK_RE.test(o.order_permlink)) {
			return null;
		}
		orderPermlink = o.order_permlink;
	}
	if (Object.hasOwn(o, 'note')) {
		if (typeof o.note !== 'string' || o.note.length > MAX_NOTE_LEN) return null;
		// F-1: reject control chars / bidi overrides.
		if (noteHasForbiddenChars(o.note)) return null;
		note = o.note;
	}
	let memo: string | undefined;
	if (Object.hasOwn(o, 'memo')) {
		if (typeof o.memo !== 'string' || !MEMO_RE.test(o.memo)) return null;
		// Phase F.5 audit fix (F-3) — memo is BLURT-only; v1.24.0: and the
		// other account-name coins (HIVE, STEEM, BTS).
		if (!isAccountNameCoin(base.method)) return null;
		memo = o.memo;
	}
	// inline-fix — pre-existing latent bug: USDT
	// `network` field was being dropped on the wire.  Decoder
	// now reads it back when present.  Multi-network assets
	// (USDT + USDC) ride a `network` discriminator on the wire;
	// other methods carrying a `network` field is malformed.
	//
	// multi-network methods now REQUIRE the
	// network field (per ADR-0023 + ADR-0028).  Before this fix,
	// a wire-format message `{method:'usdc', address:'0xabc'}`
	// without `network` was accepted; downstream UI rendered the
	// address pill without the network chip, leaving the buyer
	// uncertain which chain to send on.  Reject at the trust gate.
	let network: string | undefined;
	if (
		(base.method === 'usdt' || base.method === 'usdc' || base.method === 'dai') &&
		!Object.hasOwn(o, 'network')
	) {
		return null;
	}
	if (Object.hasOwn(o, 'network')) {
		if (typeof o.network !== 'string' || o.network.length === 0) return null;
		// USDT/USDC/DAI must have one of their supported networks;
		// other methods must not carry the field.  Defense in
		// depth: the wire format permits the field on any
		// method for forward-compat, but we reject network
		// values that don't make sense for the method-asset
		// pairing.
		if (base.method === 'usdt') {
			if (
				o.network !== 'erc20' &&
				o.network !== 'trc20' &&
				o.network !== 'spl' &&
				o.network !== 'bep20'
			) {
				return null;
			}
			// cross-check address shape against
			// the decoded network.  Without this, a hostile peer
			// could send `{method:'usdt', network:'spl', address:
			// '0xevmformatstring...'}` and the asset-wide check
			// `isValidUsdtAddress` would accept it (any USDT-shape).
			// Downstream UI would display the address under the
			// claimed network's label, potentially confusing the
			// buyer into routing funds incorrectly.  Per-network
			// validation closes the gap; same trust-gate
			// posture as the latent-since-cp3 lesson.
			if (!validateUsdtAddress(o.network as UsdtNetwork, base.address)) {
				return null;
			}
			network = o.network;
		} else if (base.method === 'usdc') {
			// USDC's four shipped networks.  No
			// TRC-20 (Circle doesn't issue on Tron); no BEP-20
			// in this initial set.
			if (
				o.network !== 'erc20' &&
				o.network !== 'spl' &&
				o.network !== 'base' &&
				o.network !== 'polygon'
			) {
				return null;
			}
			// cross-check USDC address shape
			// against the decoded network.  Critical here because
			// ERC-20, Base, and Polygon all share the EVM 0x[40
			// hex] format; a hostile peer could mislabel an SPL
			// base58 address as `network:'erc20'` (or vice versa)
			// and the asset-wide `isValidUsdcAddress` would accept
			// it because the asset-wide regex is the UNION of
			// per-network shapes.
			if (!validateUsdcAddress(o.network as UsdcNetwork, base.address)) {
				return null;
			}
			network = o.network;
		} else if (base.method === 'dai') {
			// DAI's four shipped networks.  All four
			// are EVM-family (ERC-20, Polygon, Base, Arbitrum); no
			// SPL/TRC-20/BEP-20 per ADR-0029 §1 (no canonical
			// Maker-issued native DAI on those chains).
			if (
				o.network !== 'erc20' &&
				o.network !== 'polygon' &&
				o.network !== 'base' &&
				o.network !== 'arbitrum'
			) {
				return null;
			}
			// pattern — cross-check address shape
			// against the decoded network.  For DAI this is the
			// HIGHEST-RISK class of mismatch because ALL FOUR
			// networks share the EVM 0x[40 hex] format — a hostile
			// peer can't be caught by simple shape inspection alone.
			// But validateDaiAddress's per-network regex also enforces
			// that DAI cannot ship a non-EVM shape under any DAI
			// network value, so an SPL-format address paired with
			// `network:'erc20'` would still fail this check via the
			// network-pinned EVM regex.
			if (!validateDaiAddress(o.network as DaiNetwork, base.address)) {
				return null;
			}
			network = o.network;
		} else {
			// Single-network method with a network field — refuse
			// the payload rather than silently drop, since a wallet
			// might key off it incorrectly.
			return null;
		}
	}
	// PayJoin endpoint URL.  BTC-only.
	let payjoinEndpoint: string | undefined;
	if (Object.hasOwn(o, 'payjoin_endpoint')) {
		if (typeof o.payjoin_endpoint !== 'string' || o.payjoin_endpoint.length === 0) {
			return null;
		}
		if (base.method !== 'btc') return null;
		try {
			// eslint-disable-next-line no-new
			new URL(o.payjoin_endpoint);
		} catch {
			return null;
		}
		payjoinEndpoint = o.payjoin_endpoint;
	}
	return { ...base, amount, orderPermlink, note, memo, network, payjoinEndpoint };
}

/** A Blurt block number as a receipt may carry it (v1.23.2). */
function isBlockNumber(n: unknown): n is number {
	return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n < 2 ** 31;
}

function optionalFieldsFundsSent(
	base: FundsSentPayload,
	o: Record<string, unknown>
): FundsSentPayload | null {
	let amount: string | undefined;
	let orderPermlink: string | undefined;
	let note: string | undefined;
	if (Object.hasOwn(o, 'amount')) {
		if (typeof o.amount !== 'string' || !AMOUNT_RE.test(o.amount)) return null;
		amount = o.amount;
	}
	if (Object.hasOwn(o, 'order_permlink')) {
		if (typeof o.order_permlink !== 'string' || !ORDER_PERMLINK_RE.test(o.order_permlink)) {
			return null;
		}
		orderPermlink = o.order_permlink;
	}
	if (Object.hasOwn(o, 'note')) {
		if (typeof o.note !== 'string' || o.note.length > MAX_NOTE_LEN) return null;
		// F-1: reject control chars / bidi overrides.
		if (noteHasForbiddenChars(o.note)) return null;
		note = o.note;
	}
	let memo: string | undefined;
	if (Object.hasOwn(o, 'memo')) {
		if (typeof o.memo !== 'string' || !MEMO_RE.test(o.memo)) return null;
		// Phase F.5 audit fix (F-3) — memo is BLURT-only; v1.24.0: and the
		// other account-name coins (HIVE, STEEM, BTS).
		if (!isAccountNameCoin(base.method)) return null;
		memo = o.memo;
	}
	// inline-fix — symmetric to optionalFieldsAddress.
	// Multi-network assets (USDT + USDC) ride a `network`
	// discriminator on the wire that needs to round-trip through
	// FundsSent payloads too.
	//
	// multi-network methods REQUIRE network
	// field (same posture as optionalFieldsAddress).  A funds-sent
	// message without network gives the seller no way to pick the
	// right explorer.
	let network: string | undefined;
	if (
		(base.method === 'usdt' || base.method === 'usdc' || base.method === 'dai') &&
		!Object.hasOwn(o, 'network')
	) {
		return null;
	}
	if (Object.hasOwn(o, 'network')) {
		if (typeof o.network !== 'string' || o.network.length === 0) return null;
		if (base.method === 'usdt') {
			if (
				o.network !== 'erc20' &&
				o.network !== 'trc20' &&
				o.network !== 'spl' &&
				o.network !== 'bep20'
			) {
				return null;
			}
			// cross-check txid shape against the
			// decoded network.  Same defense-in-depth as the
			// AddressPayload path; without this, a hostile peer could
			// send `{method:'usdt', network:'erc20', txid:'<spl-txid>'}`
			// and the asset-wide `isValidUsdtTxid` would accept it,
			// causing the UI to render a misleading explorer link.
			if (!validateUsdtTxid(o.network as UsdtNetwork, base.txid)) {
				return null;
			}
			network = o.network;
		} else if (base.method === 'usdc') {
			if (
				o.network !== 'erc20' &&
				o.network !== 'spl' &&
				o.network !== 'base' &&
				o.network !== 'polygon'
			) {
				return null;
			}
			// same cross-check on USDC.  Critical
			// because ERC-20/Base/Polygon share the EVM 0x[64 hex]
			// txid shape; only the network field disambiguates which
			// explorer to link.
			if (!validateUsdcTxid(o.network as UsdcNetwork, base.txid)) {
				return null;
			}
			network = o.network;
		} else if (base.method === 'dai') {
			// DAI four shipped networks.  All
			// EVM-family (no SPL/TRC-20/BEP-20 per ADR-0029 §1).
			if (
				o.network !== 'erc20' &&
				o.network !== 'polygon' &&
				o.network !== 'base' &&
				o.network !== 'arbitrum'
			) {
				return null;
			}
			// same cross-check on DAI.  ALL FOUR
			// networks share the EVM 0x[64 hex] txid shape; only
			// the network field disambiguates which explorer to
			// link.  Without this, a hostile peer could mislabel an
			// Arbitrum txid as `network:'polygon'` and the UI would
			// render a Polygonscan link that 404s.
			if (!validateDaiTxid(o.network as DaiNetwork, base.txid)) {
				return null;
			}
			network = o.network;
		} else {
			return null;
		}
	}
	// v1.21.17 — Monero only, 64×n lower-case hex; anything else voids the
	// receipt like any other malformed field.
	let txKey: string | undefined;
	if (Object.hasOwn(o, 'tx_key')) {
		if (base.method !== 'xmr' || typeof o.tx_key !== 'string' || !XMR_TX_KEY_RE.test(o.tx_key)) {
			return null;
		}
		txKey = o.tx_key;
	}
	let block: number | undefined;
	if (Object.hasOwn(o, 'block')) {
		if (base.method !== 'blurt' || !isBlockNumber(o.block)) return null;
		block = o.block;
	}
	return {
		...base,
		amount,
		orderPermlink,
		note,
		memo,
		network,
		...(txKey ? { txKey } : {}),
		...(block !== undefined ? { block } : {})
	};
}

// ─── optionalFields for new payloads ───────────────────

function optionalFieldsMailingAddress(
	base: MailingAddressPayload,
	o: Record<string, unknown>
): MailingAddressPayload | null {
	let street2: string | undefined;
	let state: string | undefined;
	let recipientName: string | undefined;
	let note: string | undefined;
	let orderPermlink: string | undefined;
	if (Object.hasOwn(o, 'street2')) {
		if (typeof o.street2 !== 'string') return null;
		if (o.street2.length > MAILING_ADDRESS_LIMITS.streetMax) return null;
		street2 = o.street2;
	}
	if (Object.hasOwn(o, 'state')) {
		if (typeof o.state !== 'string') return null;
		if (o.state.length > MAILING_ADDRESS_LIMITS.stateMax) return null;
		state = o.state;
	}
	if (Object.hasOwn(o, 'recipient_name')) {
		if (typeof o.recipient_name !== 'string') return null;
		if (o.recipient_name.length > MAILING_ADDRESS_LIMITS.recipientNameMax) return null;
		recipientName = o.recipient_name;
	}
	if (Object.hasOwn(o, 'note')) {
		if (typeof o.note !== 'string') return null;
		if (o.note.length > MAILING_ADDRESS_LIMITS.noteMax) return null;
		if (noteHasForbiddenChars(o.note)) return null;
		note = o.note;
	}
	if (Object.hasOwn(o, 'order_permlink')) {
		if (typeof o.order_permlink !== 'string') return null;
		if (!ORDER_PERMLINK_RE.test(o.order_permlink)) return null;
		orderPermlink = o.order_permlink;
	}
	return { ...base, street2, state, recipientName, note, orderPermlink };
}

function optionalFieldsShipment(
	base: ShipmentPayload,
	o: Record<string, unknown>
): ShipmentPayload | null {
	let customCarrierName: string | undefined;
	let customTrackingUrl: string | undefined;
	let note: string | undefined;
	let orderPermlink: string | undefined;
	if (Object.hasOwn(o, 'custom_carrier_name')) {
		if (typeof o.custom_carrier_name !== 'string') return null;
		if (o.custom_carrier_name.length > SHIPMENT_LIMITS.customCarrierNameMax) return null;
		// custom_* fields only meaningful when carrier === 'other';
		// we still PARSE them defensively to maintain forward compat
		// (a future cp could repurpose them for "verified-by" or
		// alternate-tracker variants).
		customCarrierName = o.custom_carrier_name;
	}
	if (Object.hasOwn(o, 'custom_tracking_url')) {
		if (typeof o.custom_tracking_url !== 'string') return null;
		if (!isValidCustomTrackingUrl(o.custom_tracking_url)) return null;
		customTrackingUrl = o.custom_tracking_url;
	}
	if (Object.hasOwn(o, 'note')) {
		if (typeof o.note !== 'string') return null;
		if (o.note.length > SHIPMENT_LIMITS.noteMax) return null;
		if (noteHasForbiddenChars(o.note)) return null;
		note = o.note;
	}
	if (Object.hasOwn(o, 'order_permlink')) {
		if (typeof o.order_permlink !== 'string') return null;
		if (!ORDER_PERMLINK_RE.test(o.order_permlink)) return null;
		orderPermlink = o.order_permlink;
	}
	return { ...base, customCarrierName, customTrackingUrl, note, orderPermlink };
}

/** Build a wallet-recognized payment URI for a payload.  Used
 *  to render QR codes and (future) "open in wallet" deep links.
 *
 *  Per-method conventions:
 *
 *  - BTC: BIP-21 (`bitcoin:<address>?amount=X`).  Universally
 *    supported across mobile wallets.  Amount is in BTC, not
 *    satoshis.
 *
 *  - XMR: official Monero URI scheme (`monero:<address>?tx_amount=X`).
 *    Per the URI scheme spec, the amount param is `tx_amount`,
 *    not `amount` — Monero historically used different naming
 *    than BIP-21, and modern wallets follow the spec.
 *
 *  - BLURT: bare account name with no URI scheme.  There is no
 *    widely-deployed `blurt:` URI scheme; Steem-family mobile
 *    wallets (Keychain, Beem, etc.) accept the bare account
 *    name and the user fills in the rest manually.  Memo is
 *    omitted from the QR — the chain transfer's memo is a
 *    separate concern (privacy-affecting; we don't want to
 *    auto-pre-fill something sensitive).
 *
 *  No order_permlink, note, or any Morphit-specific metadata
 *  goes into the QR — the QR's only job is to get the
 *  recipient's wallet to the "send to address" screen with the
 *  right amount.  Everything else stays inside the chat. */
/**
 * v1.24.12 — PayJoin v2 (BIP 77, "async payjoin"). A v2 receiver's `pj` URL is
 * its mailbox at a PayJoin directory, with the session's parameters in the
 * URL fragment, each a bech32 string named by its prefix: `RK1…` (receiver
 * key), `OH1…` (the directory's OHTTP keys), `EX1…` (expiry), joined by `-`
 * (`+` in older drafts). Wallets that make PayJoin v2 links by default (since
 * Payjoin Dev Kit 1.0, 2026) give the seller the whole `bitcoin:` link; the
 * share form takes that link or the bare URL.
 */
export function isPayjoinV2Url(url: string): boolean {
	const hash = url.indexOf('#');
	if (hash < 0) return false;
	const params = url
		.slice(hash + 1)
		.split(/[-+]/)
		.map((x) => x.toUpperCase());
	return params.some((x) => x.startsWith('RK1')) && params.some((x) => x.startsWith('OH1'));
}

export type PayjoinInput =
	| {
			readonly ok: true;
			readonly pj: string;
			readonly v2: boolean;
			readonly address: string | null;
	  }
	| { readonly ok: false; readonly reason: 'invalid' | 'address_mismatch' };

/** What the seller pasted into the PayJoin field: a `bitcoin:` link from her
 *  wallet (the `pj` is taken from it, and its address must be the one she is
 *  sharing) or a PayJoin URL (v1 endpoint, or v2 mailbox with its fragment). */
export function parsePayjoinInput(raw: string, sharedAddress: string): PayjoinInput {
	const text = raw.trim();
	let pj: string;
	let address: string | null = null;
	if (/^bitcoin:/i.test(text)) {
		const q = text.indexOf('?');
		address = (q < 0 ? text.slice(8) : text.slice(8, q)).trim();
		let found: string | null = null;
		for (const pair of (q < 0 ? '' : text.slice(q + 1)).split('&')) {
			const eq = pair.indexOf('=');
			if (eq < 0 || pair.slice(0, eq).toLowerCase() !== 'pj') continue;
			try {
				found = decodeURIComponent(pair.slice(eq + 1));
			} catch {
				return { ok: false, reason: 'invalid' };
			}
		}
		if (found === null) return { ok: false, reason: 'invalid' };
		pj = found;
		const shared = sharedAddress.trim();
		// bech32 addresses are case-insensitive (a QR link is often uppercase).
		const same = (a: string, b: string) =>
			/^(bc1|tb1)/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b;
		if (shared !== '' && address !== '' && !same(address, shared)) {
			return { ok: false, reason: 'address_mismatch' };
		}
	} else {
		pj = text;
	}
	let u: URL;
	try {
		u = new URL(pj);
	} catch {
		return { ok: false, reason: 'invalid' };
	}
	if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /\.onion$/i.test(u.hostname))) {
		return { ok: false, reason: 'invalid' };
	}
	return { ok: true, pj, v2: isPayjoinV2Url(pj), address };
}

/** A `pj` value percent-encoded for a BIP 21 link: `#` → `%23` (BIP 77), and
 *  `+ & = ? %` escaped; letters, digits and `-._~:/` kept, so an uppercase v2
 *  link stays as the wallet wrote it. */
function encodePjValue(url: string): string {
	return url.replace(/[^A-Za-z0-9\-._~:/]/g, (ch) =>
		Array.from(
			new TextEncoder().encode(ch),
			(b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`
		).join('')
	);
}

export function buildPaymentUri(p: AddressPayload): string {
	const params = new URLSearchParams();
	if (p.method === 'btc') {
		if (p.amount !== undefined) params.set('amount', p.amount);
		// PayJoin (BIP-78) endpoint propagation.  BTC-only
		// at present; the BIP doesn't apply to non-Bitcoin chains.
		// Buyer wallets that support PayJoin will detect the pj=
		// parameter and switch to the BIP-78 PSBT exchange flow;
		// non-PayJoin wallets ignore the param and fall back to a
		// normal payment.  Zero footgun.
		const pj = p.payjoinEndpoint?.trim() ?? '';
		if (pj.length > 0 && isPayjoinV2Url(pj)) {
			// v1.24.12: PayJoin v2 (BIP 77). A v2 receiver answers a v1 sender
			// through the directory and "MUST disable output substitution by
			// setting pjos=0"; `pj` goes last, `#` encoded as %23.
			params.set('pjos', '0');
			const qs = params.toString();
			return `bitcoin:${p.address}?${qs}&pj=${encodePjValue(pj)}`;
		}
		if (pj.length > 0) {
			params.set('pj', pj);
		}
		const qs = params.toString();
		return `bitcoin:${p.address}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'xmr') {
		// XMR uses tx_amount per the official URI scheme.
		if (p.amount !== undefined) params.set('tx_amount', p.amount);
		const qs = params.toString();
		return `monero:${p.address}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'bch') {
		// Bitcoin Cash uses the `bitcoincash:` URI scheme per the
		// CashAddr spec (BIP-21 derivative for BCH).  If the
		// address is already in `bitcoincash:` prefixed form, use
		// it verbatim; if bare (CashAddr without prefix, or legacy
		// 1.../3...), wrap with the scheme.  Most BCH wallets
		// accept both forms.  `amount` parameter follows BIP-21
		// conventions (decimal BCH).
		if (p.amount !== undefined) params.set('amount', p.amount);
		const qs = params.toString();
		const addr = p.address.startsWith('bitcoincash:') ? p.address : `bitcoincash:${p.address}`;
		return `${addr}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'ltc') {
		// Litecoin uses the `litecoin:` URI scheme — BIP-21
		// conformant (same shape as BTC's `bitcoin:` scheme since
		// the LTC fork preserved Bitcoin's URI conventions).
		// `amount` parameter is decimal LTC, BIP-21 standard.
		// LTC addresses don't need prefix-wrapping like CashAddr
		// — every modern format (L.../M.../3.../ltc1...) is
		// unambiguous within the LTC URI scheme.
		if (p.amount !== undefined) params.set('amount', p.amount);
		const qs = params.toString();
		return `litecoin:${p.address}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'dash') {
		// Dash uses the `dash:` URI scheme — BIP-21 conformant.
		// Same shape as BTC's `bitcoin:` scheme; Dash
		// inherited Bitcoin's URI conventions from the fork.
		// `amount` parameter is decimal DASH, BIP-21 standard.
		// DASH addresses are unambiguous within the URI scheme
		// (X-prefix P2PKH and 7-prefix P2SH; no bech32-equivalent).
		// Reference: https://docs.dash.org/projects/core/en/stable/docs/api/remote-procedure-call.html
		if (p.amount !== undefined) params.set('amount', p.amount);
		const qs = params.toString();
		return `dash:${p.address}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'doge') {
		// Dogecoin uses the `dogecoin:` URI scheme — BIP-21
		// conformant.  Same shape as BTC's
		// `bitcoin:` scheme; Dogecoin inherited Bitcoin's URI
		// conventions from the 2013 Litecoin fork (which itself
		// inherited from Bitcoin).  `amount` parameter is
		// decimal DOGE, BIP-21 standard.  DOGE addresses are
		// unambiguous within the URI scheme (D-prefix P2PKH and
		// 9/A-prefix P2SH; no bech32-equivalent because segwit
		// has never activated on Dogecoin).
		// Reference: https://github.com/dogecoin/dogecoin (the
		// `dogecoin:` URI is documented in Dogecoin Core
		// wallet/qt source).
		if (p.amount !== undefined) params.set('amount', p.amount);
		const qs = params.toString();
		return `dogecoin:${p.address}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'zec') {
		// Zcash uses the `zcash:` URI scheme — ZIP-321 conformant.
		// Same BIP-21-style shape as BTC's
		// `bitcoin:` scheme with `amount` as decimal ZEC.  ZEC
		// addresses are unambiguous within the URI scheme: t1/t3
		// prefixes are base58 (transparent), zs1 is bech32
		// (Sapling shielded), u1 is bech32m (Unified Address).
		// All four are valid wallet-recognizable shapes.
		// Reference: https://zips.z.cash/zip-0321 (Payment Request
		// URI specification).
		if (p.amount !== undefined) params.set('amount', p.amount);
		const qs = params.toString();
		return `zcash:${p.address}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'arrr') {
		// Pirate Chain uses the `arrr:` URI scheme — BIP-21-style
		// shape.  Same form as BTC's `bitcoin:`
		// scheme with `amount` as decimal ARRR.  Both ARRR address
		// formats go in as they are: zs1 Sapling (bech32, 78
		// chars) and pirate1 Ironwood (bech32, 82 chars).
		// Pirate Chain wallets (Treasure Chest / Pirate.Black /
		// Verus) recognize the `arrr:` scheme; the shape mirrors
		// Zcash's ZIP-321 URI conventions since Pirate Chain
		// forked from the Zcash codebase.
		if (p.amount !== undefined) params.set('amount', p.amount);
		const qs = params.toString();
		return `arrr:${p.address}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'dcr') {
		// Decred uses the `decred:` URI scheme — BIP-21-style
		// shape.  Same form as BTC's
		// `bitcoin:` scheme with `amount` as decimal DCR.  Both
		// receive-address formats (Ds P2PKH and Dc P2SH) are
		// accepted under the same scheme.  Decred wallets
		// (dcrwallet, Decrediton, Cake Wallet) recognize the
		// `decred:` scheme.
		if (p.amount !== undefined) params.set('amount', p.amount);
		const qs = params.toString();
		return `decred:${p.address}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'sol') {
		// Solana uses the `solana:` URI scheme — the Solana Pay
		// specification.  Same BIP-21-style
		// shape as `bitcoin:` with `amount` as decimal SOL.
		// Phantom, Solflare, Cake Wallet for SOL, and Trust
		// Wallet all recognize `solana:` URIs.  Native SOL
		// transfer only — Morphit doesn't generate Solana Pay
		// URIs for SPL token transfers (USDT/USDC SPL transfers
		// use their own per-asset URI builders).
		if (p.amount !== undefined) params.set('amount', p.amount);
		const qs = params.toString();
		return `solana:${p.address}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'eth') {
		// Ethereum uses the `ethereum:` URI scheme (Part
		// 122).  EIP-681 defines a richer form (with @chainId,
		// /transfer for tokens, value in wei), but Morphit emits
		// the simpler BIP-21-compatible shape `ethereum:<addr>
		// ?amount=<decimal>` that all major wallets (MetaMask,
		// Rabby, Frame, Rainbow, Trust Wallet) parse correctly
		// for native ETH transfers.  Native ETH transfer only —
		// Morphit doesn't generate ethereum: URIs for ERC-20
		// transfers (USDT/USDC/DAI ERC-20 transfers use their
		// own per-asset URI builders).
		if (p.amount !== undefined) params.set('amount', p.amount);
		const qs = params.toString();
		return `ethereum:${p.address}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'xrp') {
		// Ripple uses the `ripple:` URI scheme.  There is no
		// Ethereum-style EIP-681 standardization for XRPL URIs, but
		// `ripple:` is the de facto scheme that Xaman/Xumm,
		// Crossmark, Bifrost, GemWallet, and Trust Wallet all parse
		// for native XRP transfers.  Format built here:
		// `ripple:<address>?amount=<decimal>`.
		//
		// DESTINATION TAG: not carried (no field in the payload, so
		// no `dt=` here).  An address that requires a tag — most
		// exchange deposit addresses — cannot be paid correctly
		// through this link; see XRP_RE.
		//
		// Native XRP only — Morphit doesn't generate ripple: URIs
		// for issued-token (IOU) transfers; those use different
		// transaction types and are not currently in scope.
		if (p.amount !== undefined) params.set('amount', p.amount);
		const qs = params.toString();
		return `ripple:${p.address}${qs ? `?${qs}` : ''}`;
	}
	if (p.method === 'blurt') {
		// No URI scheme; bare account name.  Mobile wallets that
		// support Steem-family chains pre-fill the recipient.
		return p.address;
	}
	// The stablecoins' wallets take the bare address (their network is shown
	// beside it), and barter has no wallet link.
	if (p.method === 'usdt' || p.method === 'usdc' || p.method === 'dai' || p.method === 'barter') {
		return p.address;
	}
	// eCash defines no URI scheme of its own, and both candidates are wrong:
	// `bitcoin:` opens a Bitcoin wallet, which would pay BTC to the same
	// address; `ecash:` is the address prefix of XEC, a different coin. The
	// bare address only.
	if (p.method === 'ecx') return p.address;
	// Hive, Steem and BitShares define no payment URI that wallets agree on
	// (Hive's hive://sign/ links carry a whole signed-operation request, not
	// an address and an amount): the bare account name, as for BLURT.
	if (p.method === 'hive' || p.method === 'steem' || p.method === 'bts') return p.address;
	// Every ticker is handled above: a new coin does not compile until it has
	// its own payment link (or an explicit bare-address case) here.
	const unhandled: never = p.method;
	void unhandled;
	return p.address;
}

/** Validate a memo string against the canonical shape.  Used
 *  by the encoder, decoder, and (Phase F.4) the on-chain
 *  verifier when comparing the seller's expected memo against
 *  the buyer's claimed memo and the actual transfer's memo. */
export function isValidMemo(s: string): boolean {
	if (typeof s !== 'string') return false;
	return MEMO_RE.test(s);
}

/** Generate a fresh BLURT payment memo.  Cryptographically
 *  random (Web Crypto), 8 chars from a confusable-free
 *  alphabet (32 chars: lowercase letters minus l/o + digits 2-9
 *  minus 0/1).  ~40 bits of entropy.
 *
 *  Why CSPRNG, not Math.random: to defeat a pre-image
 *  attacker who could otherwise pre-compute a memo and front-
 *  run a trade — they'd send the seller a small payment with
 *  the predicted memo, corrupting the seller's accounting
 *  (legitimate buyer's later transfer with the same memo
 *  arrives at an account that already has a "matched" entry).
 *  CSPRNG output is unguessable; the attack collapses.
 *
 *  Why drop l/o/0/1 from the alphabet: read-aloud safety —
 *  if a user dictates the memo over a phone call, "el" / "oh"
 *  / "zero" / "one" are commonly misheard.
 *
 *  Returns the memo as a string; throws if Web Crypto is
 *  unavailable (extremely rare; old browsers we don't
 *  support). */
export function generateBlurtMemo(): string {
	const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'; // 32 chars
	if (typeof crypto === 'undefined' || !crypto.getRandomValues) {
		throw new Error('generateBlurtMemo: Web Crypto not available');
	}
	const bytes = new Uint8Array(GENERATED_MEMO_LEN);
	crypto.getRandomValues(bytes);
	let out = '';
	for (let i = 0; i < GENERATED_MEMO_LEN; i++) {
		// Modulo 32 with a 32-char alphabet — power-of-two means
		// no modulo bias.  bytes[i] is 0..255, & 0x1f gives 0..31.
		out += alphabet[(bytes[i] as number) & 0x1f];
	}
	return out;
}

/** Exported constants — UI layer occasionally wants the cap. */
export const PAYLOAD_CONSTANTS = {
	MAX_NOTE_LEN,
	MAX_AMOUNT_LEN,
	GENERATED_MEMO_LEN
} as const;
