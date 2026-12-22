/**
 * Morphit indexer — configuration loader.
 *
 * All configuration comes from environment variables. Validated
 * with zod at boot time; any violation is fatal. The loaded Config
 * is passed explicitly through call sites — no global.
 *
 * See ops/env/indexer.env.example for the full schema with comments.
 */

import { DEFAULT_XMR_EXPLORERS, parseXmrExplorerList } from './xmrExplorers';
import { z } from 'zod';
import {
	parseRoomAlias,
	MORPHIT_GENESIS_BLOCK,
	DEFAULT_BLURT_RPC_ENDPOINTS,
	DEFAULT_HIDDEN_BLURT_RPC_ENDPOINTS,
	normalizeContactUrl,
	sanitizeBrandName
} from '@morphit/operator-config';
import {
	DEFAULT_BTC_FEE_EXPLORERS,
	DEFAULT_HIVE_PAYMENT_NODES,
	DEFAULT_PRICENODES,
	DEFAULT_STEEM_PAYMENT_NODES,
	explorerOperatorOf,
	isAcceptableSourceUrl
} from '@morphit/operator-config/fee-sources';

/** A comma-separated list, trimmed, empty entries dropped. PURE. */
function listOf(s: string): string[] {
	return s
		.split(',')
		.map((u) => u.trim())
		.filter((u) => u.length > 0);
}

/** How many distinct explorer OPERATORS a list holds (an operator's .onion and
 *  clearnet addresses are one; feeSources.ts explorerOperatorOf). A quorum is
 *  counted in operators (v1.21.17), so it is checked against this, not the
 *  number of URLs: two addresses of one operator can never make two agree. */
export function explorerOperatorCount(list: readonly string[]): number {
	return new Set(list.map(explorerOperatorOf)).size;
}
import {
	hiddenServiceProxyConfigFromEnv,
	type HiddenServiceProxyConfig
} from '@morphit/hidden-transport';
import { CANONICAL_TREASURY } from '$config/canonicalTreasury';
import { isValidChatLinkTemplate } from './chatLinkTemplate';

/** Blurt account-name shape — the project-canonical regex:
 *  3–16 chars, lowercase, leading letter, `[a-z0-9.-]` interior, ending
 *  alphanumeric. Byte-identical to every other account-name regex in the
 *  tree (blurt-account-regex-parity sentinel). */
const FEE_RECIPIENT_ACCOUNT_RE = /^[a-z][a-z0-9.-]{1,14}[a-z0-9]$/;

/** resolve the operator's configured BLURT fee recipient. A federated
 *  operator earns 90% of BLURT listing fees and sets the account they land in;
 *  if they leave it empty or enter a malformed account name we fall back to the
 *  canonical treasury (@morphit-fees) rather than route fees to a non-account
 *  (which the chain would reject) or crash the indexer. Pure + exported so the
 *  fallback is unit-testable. Returns the resolved account + whether it fell
 *  back (so boot can warn the operator). */
export function resolveFeeRecipient(raw: string): { recipient: string; fellBack: boolean } {
	const trimmed = raw.trim();
	if (FEE_RECIPIENT_ACCOUNT_RE.test(trimmed)) {
		return { recipient: trimmed, fellBack: false };
	}
	return { recipient: CANONICAL_TREASURY.blurt, fellBack: true };
}

/**
 * Sentinels that have appeared in this repo's example .env files.
 * Boot is refused if MORPHIT_INDEXER_DATABASE_URL still contains
 * any of them as the password component, which catches the
 * "operator copied the example file and never edited it" mistake.
 *
 * Keep in sync with ops/postgres/init.sql's reject list and with
 * apps/relay/src/config/index.ts.
 */
const PLACEHOLDER_DB_PASSWORDS = [
	'CHANGEME',
	'CHANGE_ME',
	'CHANGE_ME_BEFORE_PRODUCTION',
	'__SET_BEFORE_DEPLOY__',
	'password',
	'postgres'
] as const;

/** Trimmed, unambiguous config consumed by the rest of the service. */
export interface Config {
	/** Postgres connection string. Sensitive — never log or expose. */
	readonly databaseUrl: string;
	/** Maximum number of pg pool connections.  Default 10 is fine
	 *  for a small instance; larger deployments (or instances that
	 *  also share the DB with another service) may want to raise
	 *  this.  Bound by Postgres `max_connections` server setting
	 *  (typically 100).  Operator knob: MORPHIT_INDEXER_DB_POOL_MAX. */
	readonly databasePoolMax: number;
	/** Which Blurt chain are we indexing? Pinned at first run so we
	 *  can't accidentally switch networks and corrupt state. */
	readonly chainId: string;
	/** Array of Blurt RPC endpoints we'll rotate between. */
	readonly blurtRpcEndpoints: readonly string[];
	/** Hidden-service (.onion / .b32.i2p) RPC endpoints, reached via the
	 *  indexer's Tor/i2pd proxies. Merged into the pool alongside the clearnet
	 *  endpoints; empty = clearnet-only. */
	readonly hiddenRpcEndpoints: readonly string[];
	/** Local (loopback) RPC endpoints — a co-located blurtd over http://127.0.0.1.
	 *  Preferred ahead of everything else (instant, never leaves the box). */
	readonly localRpcEndpoints: readonly string[];
	/** Auto-detect a co-located blurtd on the loopback RPC port at startup. */
	readonly localRpcAutodetect: boolean;
	/** Block number at which to start indexing if the database is
	 *  empty. Used once per deployment; subsequent restarts resume
	 *  from `indexer_state.last_applied_block`. */
	readonly startBlock: number;
	/** How long to sleep between polling the chain head. Blurt blocks
	 *  are ~3 seconds; this is the ceiling on indexer freshness. */
	readonly blockIntervalMs: number;
	/** how many block-fetch WINDOWS the catch-up backfill prefetches
	 *  CONCURRENTLY, each starting on a different RPC endpoint (spread load
	 *  across all nodes, no single-endpoint SPOF; a stalled node's window
	 *  transparently falls back through the pool to another).  0 = auto = one
	 *  window per configured endpoint.  The DB write stays strictly in-order;
	 *  a later change commits ONE transaction per fetch window (≤BLOCK_FETCH_BATCH blocks)
	 *  rather than one per block, so the per-commit fsync is amortised across the
	 *  window while the network FETCH is parallelised across endpoints. */
	readonly backfillConcurrency: number;
	/** Catch-up strategy: 'fifo' (classic await-oldest) or 'flow' (out-of-order
	 *  reorder buffer with cursor hedge + memory governor). */
	readonly backfillMode: 'fifo' | 'flow';
	/** flow: hard buffer cap in MB (0 = auto). */
	readonly backfillMaxBufferMb: number;
	/** flow: fraction of the memory budget the buffer may use when auto-sizing. */
	readonly backfillMemFraction: number;
	/** flow: cursor-window hedge deadline = factor × fastest-endpoint latency (0 = off). */
	readonly backfillHedgeFactor: number;
	/** Backoff on transient chain errors (network failure, RPC
	 *  500). Does not apply to structural errors in op payloads —
	 *  those are rejected and logged without retry. */
	readonly errorBackoffMs: number;
	/** Lag (blocks behind chain head) above which /v1/health reports
	 *  `stale: true`. Informational; no hard behavior change. */
	readonly staleLagThreshold: number;

	/** v1.7.0 (ADR-0051) — head-block fast path. A scanner tails the chain
	 *  HEAD (not just irreversible blocks) and emits provisional events over
	 *  SSE within a few seconds, instead of waiting ~45-60s for Blurt's
	 *  last-irreversible block to catch up. It writes no message, order or fee
	 *  state — the durable, irreversible poller remains the sole source of
	 *  truth; its only writes are notification queue rows (push_pending,
	 *  offline_notify_pending), deduplicated with the durable path's.
	 *  Clients dedupe a fast-path event against its later durable twin.
	 *
	 *  This field is how often (ms) that scanner polls the head, at a fixed
	 *  rate. Default 1000 (v1.21.14; 2000 before). Latency budget for a
	 *  message the federation could not push: a broadcast lands in the next
	 *  block within ~0-3s (inherent Blurt block time), the tailer catches that
	 *  head block within ≤one interval plus its RPC calls, and SSE + client
	 *  render is ~0.5s — ~3 + 1 + RPC + 0.5. Lower it for tighter latency at
	 *  the cost of more head polls; raise it to reduce RPC load on a straining
	 *  node.
	 *
	 *  There is deliberately NO enable/disable companion (ADR-0051 supersedes
	 *  ADR-0048's opt-out). Because the tailer writes no state, the
	 *  worst a broken fast path can do is fail to make things fast — there is
	 *  nothing to protect an operator from, and nobody prefers slow. A flag
	 *  that is always true is just a branch that can be wrong, config that can
	 *  drift, and a second path every smoke has to cover. */
	readonly fastPathIntervalMs: number;

	/** HTTP listen host/port. Typically 127.0.0.1:8081 with nginx
	 *  fronting it. */
	readonly listenHost: string;
	readonly listenPort: number;
	/** Public origin — what the frontend puts in
	 *  PUBLIC_MORPHIT_INDEXER_ORIGIN. Used for self-reference and
	 *  logging; doesn't affect routing. */
	readonly publicOrigin: string;
	/** Reverse proxies whose X-Forwarded-For / X-Real-IP the per-IP limiter
	 *  believes (v1.20.0, E2). Undefined = the built-in default (loopback +
	 *  172.16.0.0/12, Docker's default bridge pool, where the BunkerWeb
	 *  frontend sits); loopback is always trusted. */
	readonly trustedProxyCidrs: readonly string[] | undefined;
	/** Per-IP rate limits. */
	readonly listRatePerMin: number;
	readonly resourceRatePerMin: number;
	/** Hard cap on request body size. Indexer has no POSTs currently
	 *  but the middleware runs anyway; tiny limit reflects that. */
	readonly maxRequestBodyBytes: number;
	readonly maxBroadcastBodyBytes: number;
	/** Cap for /v1/federation/*, which carries peer-to-peer chat batches. */
	readonly maxFederationBodyBytes: number;

	/** Morphit's official posting pubkey, used to verify release ops.
	 *  Must match MORPHIT_OFFICIAL_POSTING_PUBKEY on the frontend. */
	readonly officialPostingPubkey: string;
	/** The Blurt account name associated with the pinned posting
	 *  pubkey. Release ops are only honored if signed by this
	 *  account. Default: 'morphit'. This is a federation-wide
	 *  trust anchor — all instances agree on the same value. */
	readonly officialAccountName: string;

	/** The Blurt account name of THIS instance's operator. Used to
	 *  gate per-instance moderation ops (operator-block, operator-
	 *  payment-method-addition). Defaults to officialAccountName for
	 *  back-compat with the canonical morphit.io deployment, but
	 *  community operators set this to their own account so they
	 *  can curate their own instance without losing federation-wide
	 *  release verification. See B3 audit note + ADR-0018 §3. */
	readonly operatorAccountName: string;

	/** The Blurt account that collects listing fees. Frontend
	 *  sends fee transfers here; indexer looks for matching
	 *  transfers when verifying orders. Default: 'morphit-fees'.
	 *  MUST match FEE_RECIPIENT on the frontend. */
	readonly feeRecipient: string;
	/** Base BLURT fee per listing (pre-multiplier). Default: 125 BLURT.
	 *
	 *  After Morphit's BLURT-native fee refactor, listing fees are
	 *  denominated directly in BLURT rather than translated from a
	 *  USD anchor at verification time. This eliminates the price-
	 *  oracle attack surface (S1/S2/S3/F11 from the §F.10 fees audit)
	 *  and the static-vs-dynamic fee divergence (F6/F17). The fee
	 *  is what the operator picks; no live price affects whether
	 *  a transfer verifies.  MUST match BASE_FEE_BLURT on the
	 *  frontend.
	 *
	 *  From CONSENSUS_V2_ACTIVATION_TIME (by block time) it no longer
	 *  decides any verdict: an order is judged by the base pinned on
	 *  chain at its block, or the federation default 125 when none
	 *  (indexer/fee/feeRulesAtBlock.ts). */
	readonly feeBaseBlurt: number;
	/** Operator-level instance-wide asset disable list
	 *  (the default-on rule for new assets).  Uppercase tickers — orders posted with a
	 *  disabled asset are rejected at handler-time.  Default
	 *  empty (everything in the canonical registry is enabled).
	 *  Federation: cross-instance read-only visibility is
	 *  preserved; the operator just refuses to accept NEW orders
	 *  from their own users for the disabled assets.
	 *  From CONSENSUS_V2_ACTIVATION_TIME (by block time) the order is
	 *  stored on every instance alike and this one only HIDES it from
	 *  its own listings (api/localHiding.ts). */
	readonly disabledAssets: readonly string[];
	/** Operator-level instance-wide payment-method disable list —
	 *  the payment-method analogue of disabledAssets.  Lowercase
	 *  canonical keys (e.g. "barter_goods" for an operator who
	 *  doesn't want Barter on their site).  The order handler
	 *  rejects an order whose payment methods are ALL disabled; the
	 *  frontend's picker + orderbook filter hide the disabled
	 *  methods.  Default empty (every canonical method is offered).
	 *  Federation: cross-instance read-only visibility preserved.
	 *  From CONSENSUS_V2_ACTIVATION_TIME (by block time) the order is
	 *  stored on every instance alike and this one only HIDES it from
	 *  its own listings (api/localHiding.ts). */
	readonly disabledPaymentMethods: readonly string[];
	/** public Matrix room alias for user→operator
	 *  contact, exposed via /v1/instance.operator_matrix_room.
	 *  Parsed and validated as `#room:server` at config load
	 *  time by parseRoomAlias from @morphit/operator-config.
	 *  null when not configured (frontend hides the link). */
	readonly operatorMatrixRoom: string | null;
	/** When true, /v1/instance includes an mcp_url field
	 *  constructed from publicOrigin so AI agents can discover this
	 *  instance's MCP endpoint.  The morphit-mcp service runs (or
	 *  not) independently of this flag — this is strictly about
	 *  public discoverability. */
	readonly mcpAdvertise: boolean;
	/** Tolerance band for fee-amount verification — fee transfers
	 *  within ±feeTolerance of the expected amount are accepted.
	 *  Default: 0.001 (0.1%). After the BLURT-native refactor this
	 *  band only absorbs floating-point rounding (Graphene serializes
	 *  BLURT amounts to 3 decimals; multiplication and division can
	 *  introduce sub-millibBLURT drift). Must match FEE_TOLERANCE on
	 *  frontend.
	 *
	 *  Only for fees in blocks before CONSENSUS_V2_ACTIVATION_TIME; from
	 *  it every indexer uses the federation's 0.001
	 *  (indexer/fee/feeRulesAtBlock.ts). */
	readonly feeTolerance: number;
	/** Operator-tunable fallback for the chain's
	 *  account_creation_fee, in BLURT.  Used by /v1/chain-fee
	 *  when condenser_api.get_chain_properties is unreachable.
	 *  Set this to the current witness-consensus value (default
	 *  100 BLURT).  The relay maintains its own copy of the same
	 *  knob for signup-time fallback; both should be updated
	 *  together when witnesses change the chain fee. */
	readonly accountCreationFeeBlurtFallback: number;
	/** Attestation-quorum gating phase (Finding I mitigation).
	 *  'launch' — attestor needs loyalty ≥ 100 BLURT OR age ≥ 30
	 *             days (OR gate). Used during ecosystem bootstrap.
	 *  'steady' — attestor needs loyalty AND age (AND gate). Flip
	 *             when either 90 days have elapsed since ADR-0011
	 *             activation OR ≥500 accounts already satisfy
	 *             both gates.
	 *  Default: 'launch'. Operator flips via env var when the
	 *  transition trigger is reached; no redeploy required. */
	readonly attestationPhase: 'launch' | 'steady';
	/** Whether to run the price feed (BLURT, BTC and XMR in the
	 *  denomination fiat).
	 *
	 *  Default: TRUE (MORPHIT_INDEXER_PRICE_FEED_ENABLED unset). Set it
	 *  to false and the indexer makes no outbound HTTP calls for
	 *  pricing; fee verification doesn't need it. BTC and XMR are priced
	 *  from the onion pricenodes first (price/pricenodes.ts); a node with
	 *  no clearnet RPC uses hidden price sources only.
	 *
	 *  When true, the price sources (factory.ts: pricenodes / BLURT's
	 *  own feed → the clearnet aggregators where allowed →
	 *  morphit_native → static floor) are initialized at boot and the
	 *  /v1/listing-fee endpoint surfaces an optional `base_fee_fiat`
	 *  + `blurt_price_fiat` + `denomination_fiat` echo. This is
	 *  purely a display courtesy for frontends that want to show
	 *  users an approximate fiat equivalent next to BLURT amounts.
	 *  (a later change added the morphit_native upstream as a self-sovereign
	 *  alternative; a later change added denomination-fiat configurability so
	 *  the echo can be in USD, EUR, XDR, XAU, etc., per operator
	 *  config.) */
	readonly priceFeedEnabled: boolean;
	/** Static floor BLURT/USD price. Only used when
	 *  `priceFeedEnabled === true` AND every live upstream has failed
	 *  AND no value has ever cached successfully. Default 0.001. */
	readonly priceFeedStaticFloor: number;
	/** How often the composite price source refreshes from
	 *  upstreams, in ms. Only relevant when `priceFeedEnabled` is
	 *  true. Default 5 minutes. */
	readonly priceRefreshIntervalMs: number;
	/** Coingecko API base URL. Default is the free-tier host; set
	 *  to https://pro-api.coingecko.com/api/v3 with an API key to
	 *  use the paid tier. Only used when `priceFeedEnabled` is true. */
	readonly coingeckoBaseUrl: string;
	/** Optional Coingecko API key. Free tier works without one. */
	readonly coingeckoApiKey?: string;
	/** Additional no-key crypto→USD sources averaged alongside
	 *  Coingecko (USD denomination only — these return USD quotes).
	 *  More sources → a single bad/stale provider can't swing the
	 *  committed price. */
	readonly coinpaprikaBaseUrl: string;
	readonly krakenBaseUrl: string;
	/** CryptoCompare (symbol-keyed aggregator; covers BLURT too).
	 *  Optional key raises the rate limit; basic price works without. */
	readonly cryptocompareBaseUrl: string;
	readonly cryptocompareApiKey?: string;
	/** CEX public-ticker sources (BTC; XMR is delisted from most, so
	 *  the factory only wires them where the asset has a symbol). */
	readonly binanceBaseUrl: string;
	readonly coinbaseBaseUrl: string;
	readonly okxBaseUrl: string;
	readonly bybitBaseUrl: string;
	/** CoinLore (no-key, numeric-id aggregator). */
	readonly coinloreBaseUrl: string;
	/** CoinCap (v3) — KEY-GATED aggregator; only joins the average
	 *  when coincapApiKey is set. */
	readonly coincapBaseUrl: string;
	readonly coincapApiKey?: string;
	/** Messari — KEY-GATED aggregator; only joins when
	 *  messariApiKey is set. */
	readonly messariBaseUrl: string;
	readonly messariApiKey?: string;
	/** Blurt-native BLURT/USD price feed (api.blurt.blog/price_info): BLURT's
	 *  second primary source (v1.24.11), used only when Cexius gives no price
	 *  and never while frozen. Empty disables it. */
	readonly blurtPriceFeedUrl: string;
	/** Cexius public API base (v1.24.0): the median of its BLURT/USDT trades
	 *  of the last 24 hours is BLURT's first primary source (v1.24.11).
	 *  Empty = not used. */
	readonly cexiusBaseUrl: string;
	/** Relative outlier band for the crypto external average, e.g.
	 *  0.05 = drop sources >5% off the median before averaging. */
	readonly priceOutlierTolerance: number;

	/** ── USD→fiat FX feed (multi-currency $1-equivalent floor) ───
	 *  Powers the "$1 USD-equivalent of BLURT" first-trade minimum
	 *  for users posting in a non-USD fiat, and the Min-value field
	 *  default in the user's currency.  Server-side only; the whole
	 *  USD→fiat table is fetched generically (base=USD) so no
	 *  provider learns any individual user's currency.  ON by
	 *  default (matches the price feed); operators can disable. */
	readonly fxFeedEnabled: boolean;
	/** Background refresh cadence for the FX table, ms.  FX moves
	 *  slowly; default 1 hour. */
	readonly fxRefreshIntervalMs: number;
	/** Per-request timeout for FX upstreams, ms. */
	readonly fxFetchTimeoutMs: number;
	/** FX provider base URLs (all free, no-key, privacy-respecting).
	 *  Tried in order Frankfurter → open.er-api → currency-api, then
	 *  the hardcoded static table.  Operator-overridable. */
	readonly fxFrankfurterBaseUrl: string;
	readonly fxErApiBaseUrl: string;
	readonly fxCurrencyApiBaseUrl: string;

	/** ── morphit_native price-source feed config ──────────
	 *  Opt-in self-sovereign price derivation from on-platform
	 *  trade data.  When enabled, the morphit_native fetcher slots
	 *  into the composite source's upstream chain BETWEEN coingecko
	 *  and the static floor.  See ADR-0039 for design rationale.
	 *
	 *  Default: false (operators turn this on when they trust their
	 *  platform's trading volume to support self-sovereign pricing). */
	readonly priceFeedNativeEnabled: boolean;

	/** Stablecoin tickers the morphit_native fetcher considers for
	 *  Tier 2 + the depeg detector.  Default: USDT/USDC/DAI.  An
	 *  operator can override to drop or add stablecoins. */
	readonly priceFeedStablecoinKeys: ReadonlyArray<string>;

	/** BLURT's plausibility envelope for the morphit_native derivation
	 *  (other assets use their own range from price/factory.ts
	 *  CP130_ASSET_DEFAULTS). Operator can TIGHTEN these but cannot
	 *  WIDEN past the hardcoded outer bounds in morphitNativeFetcher.ts.
	 *  Defaults match the BLURT historical range. */
	readonly priceFeedNativePlausibleMin: number;
	readonly priceFeedNativePlausibleMax: number;

	/** ── operator-configurable denomination fiat ──────────
	 *  The unit the indexer expresses BLURT prices in for its own
	 *  display surfaces (the USD echo on /v1/listing-fee, the
	 *  /v1/price/morphit-native/receipt endpoint, the drift
	 *  baseline + disagreement monitor's per-pair state).  Default
	 *  'USD' preserves the behavior.  Operators serving non-
	 *  USD-native markets (or hedging against USD collapse / petro-
	 *  dollar erosion) can set this to any 3-8 character uppercase
	 *  fiat ticker — EUR, GBP, JPY, BRL, CNY, INR, RUB, XDR (IMF
	 *  Special Drawing Rights), XAU (gold ounces), or any other
	 *  ticker their market uses.
	 *
	 *  IMPORTANT: when this is non-USD, the morphit_native fetcher's
	 *  Tier 1 (USD-fiat-direct) anchor switches to looking for
	 *  on-platform orders priced in the operator's chosen fiat.
	 *  Tier 2 (stablecoin-anchored) assumes the configured
	 *  stablecoins are pegged to the DENOMINATION fiat, not USD —
	 *  so an EUR-denominated instance should configure
	 *  priceFeedStablecoinKeys with EUR-pegged stablecoins (when
	 *  Morphit's asset registry adds them; today only USD-pegged
	 *  stablecoins exist).  See ADR-0040 for the full design. */
	readonly priceFeedDenominationFiat: string;

	/** ── Defense F — cross-instance peer price monitor ────
	 *  Periodically (every priceFeedPeerSampleIntervalMinutes) the
	 *  indexer queries each federation peer's
	 *  `/v1/price/morphit-native/receipt` endpoint and records the
	 *  result.  It then compares the peer median vs its own derived
	 *  price; sustained disagreement >25% for >4 hours fires an
	 *  alert.  See ADR-0041 for the full design.
	 *
	 *  Default: false (opt-in) — and since v1.21.15 it decides the ALERT
	 *  only: every node samples its peers (the samples are the clearnet
	 *  node's federated fallback price, and a hidden-only node's primary
	 *  price, where the alert is always on). An operator turns this on
	 *  once their instance is federated with at least 3 reachable peers
	 *  (the minimum for meaningful median computation). */
	readonly priceFeedPeerMonitorEnabled: boolean;

	/** How often to sample peers (minutes).  Default 30. */
	readonly priceFeedPeerSampleIntervalMinutes: number;

	/** ── per-asset static-floor for the multi-asset price
	 *  factory.  These are the fallback prices each asset's
	 *  composite source serves when all live upstreams have failed
	 *  AND no value has cached successfully since boot.  Display-
	 *  only; fee verification doesn't consult them.
	 *
	 *  Per-asset defaults match the launch set.  Operators in
	 *  non-USD denominations should override these to match their
	 *  unit (e.g. on a EUR-denominated instance, set
	 *  MORPHIT_INDEXER_PRICE_FEED_BTC_STATIC_FLOOR to a rough
	 *  BTC/EUR value like 55_000 instead of the USD-shaped 64_700). */
	readonly priceFeedBtcStaticFloor: number;
	readonly priceFeedXmrStaticFloor: number;

	/** Featured-slot auction: BLURT cost per
	 *  hour of featured-slot time. Users pay this (× hours
	 *  requested) to bid on a featured slot. Default 50 BLURT.
	 *  Operator-tunable: raise to
	 *  keep featured slots exclusive; lower to encourage more
	 *  organic bidding traffic.
	 *
	 *  Only for bids in blocks before CONSENSUS_V2_ACTIVATION_TIME; from
	 *  it every indexer charges the federation's 50 BLURT/hour
	 *  (indexer/fee/feeRulesAtBlock.ts), and /v1/listing-fee says so. */
	readonly featureFeeBlurtPerHour: number;

	/** ADR-0011 sub-phase 4b: Bitcoin fee-collection address — the
	 *  fallback until a release pins one. An explicitly EMPTY value
	 *  turns BTC fees off on this node, even when a release pins an
	 *  address (externalFeeAvailability.ts). */
	readonly btcFeeAddress: string;
	/** Bitcoin listing fee in satoshis. ADR-0011 §2 says BTC/XMR
	 *  pay tier-1 flat. We store satoshis (integer) to avoid
	 *  float pitfalls at verification time. Default: 0 until
	 *  operator configures. */
	readonly btcFeeSatoshis: number;
	/** Explorer URLs for Bitcoin verification (Esplora API bases).
	 *  Onion ones are asked first, over Tor; clearnet ones only when those
	 *  cannot answer, and never on a zero-clearnet node. An empty list
	 *  turns BTC fees off on this node. */
	readonly btcExplorerUrls: readonly string[];

	/** ADR-0011 sub-phase 4b: Monero fee-collection address.
	 *  Same rules as btcFeeAddress (empty = XMR fees off here). */
	readonly xmrFeeAddress: string;
	/** Monero listing fee in piconero. Same rationale as
	 *  btcFeeSatoshis; Monero's smallest unit is 1e-12 XMR. */
	readonly xmrFeePiconero: bigint;
	/** Explorer URLs for Monero verification, same tiering as BTC's.
	 *  Empty = XMR fees off. */
	readonly xmrExplorerUrls: readonly string[];

	/** v1.24.0: the nodes asked whether a trade's HIVE (HAfAH bases) or
	 *  STEEM (JSON-RPC URLs) payment arrived (/v1/payment-check). Empty: that
	 *  coin's payments are not checked here (the seller checks his wallet). */
	readonly hivePaymentNodes: readonly string[];
	readonly steemPaymentNodes: readonly string[];

	/** quorum gate.  Minimum number of BTC explorers
	 *  that must return a successful, agreeing response before a fee
	 *  verification promotes to `verified`.  When fewer responding
	 *  explorers agree (degraded outage), the verifier returns
	 *  `pending_external`.  Default 2 (resolveBtcQuorum).  Bounded:
	 *  >= 1, <= btcExplorerUrls.length. */
	readonly btcMinSuccessfulResponses: number;
	/** quorum gate for XMR.  Same semantics as the BTC
	 *  field above; default 2 (resolveXmrQuorum). */
	readonly xmrMinSuccessfulResponses: number;
	/** Haveno / Bisq pricenode bases (`<base>/getAllMarketPrices`): BTC and
	 *  XMR prices and the USD→fiat table come from their consensus, over Tor
	 *  (price/pricenodes.ts). Empty (or absent, in a hand-built Config) =
	 *  none: the clearnet sources only, where allowed. */
	readonly pricenodeUrls?: readonly string[];
	/** The Tor SOCKS / i2pd proxies this indexer reaches hidden services
	 *  through (MORPHIT_INDEXER_TOR_SOCKS / _I2P_HTTP_PROXY). Absent in a
	 *  hand-built Config: the environment is read instead. */
	readonly hiddenProxies?: HiddenServiceProxyConfig;

	/** ADR-0010 §3: low-balance auto-refill settings. */
	readonly lowBalanceRefillIntervalMs: number;
	readonly lowBalanceThresholdBlurt: number;
	readonly lowBalanceActivityWindowDays: number;
	readonly lowBalanceRefillCooldownDays: number;
	readonly lowBalanceRefillAmountBlurt: number;
	readonly lowBalanceMaxBatch: number;

	/** Name of the relay's Blurt account. Used by the low-balance
	 *  scanner to skip the relay itself, and by future ADR-0010
	 *  features (welcome bonus, loyalty BP) that queue transfers
	 *  in the relay_pending_transfers table. */
	readonly relayAccount: string;

	/** Operator-account balance monitoring. Alerts the instance
	 *  admin when the relay or fees account drops below the
	 *  configured threshold. Thresholds of 0 disable monitoring
	 *  for that account (opt-in default). */
	readonly operatorBalanceIntervalMs: number;
	readonly operatorBalanceRelayThresholdBlurt: number;
	readonly operatorBalanceFeesThresholdBlurt: number;
	readonly operatorBalanceFailureAlertThreshold: number;
	/** URL the operator-balance scanner probes for signup stats
	 *  when a LOW_BALANCE alert fires on the relay account.
	 *  Empty string disables the probe. See
	 *  indexer/signupAnomalyProbe.ts. */
	readonly relayHealthUrl: string;

	/** Verbose mode adds more detail to /v1/health responses. Off by
	 *  default in production; useful for operator troubleshooting. */
	readonly verboseHealth: boolean;

	/** Per-instance branding (Phase D).  Optional — frontend falls
	 *  back to "Morphit" / "A Morphit instance" / no contact when
	 *  unset.  Surfaced via /v1/instance for the frontend to
	 *  display in title bar, footer, and homepage. */
	readonly instanceName: string | undefined;
	/** The SITE's brand name (docs/BRANDING.md), sanitized; undefined = "Morphit".
	 *  Used for RSS feed titles/author. The frontend gets it from the served
	 *  build (`morphit-ops branding apply`), not from here. */
	readonly instanceBrandName: string | undefined;
	readonly instanceTagline: string | undefined;
	readonly instanceContactUrl: string | undefined;
	readonly instanceTorAddress: string | undefined;
	/** Matrix homeserver of the alert bot, if any — checked by the clearnet gate. */
	readonly instanceMatrixHomeserver: string | undefined;
	readonly instanceLokinetAddress: string | undefined;
	/** I2P long-form b32 address — `<52-char-base32>.b32.i2p`.
	 *  This is the canonical, always-resolvable form (derived
	 *  from the destination's hash, no naming-service required).
	 *  Many operators ALSO have a human-readable `.i2p` alias
	 *  registered with i2pd's address book or a public name
	 *  service — that goes in `instanceI2pNameAddress`.  Both
	 *  may be set; the UI shows both when present. */
	readonly instanceI2pB32Address: string | undefined;
	/** I2P human-readable name — `something.i2p`.  Optional; an
	 *  operator can have only the b32 form, or only the name,
	 *  or both.  Resolution depends on the user's i2p router
	 *  having the same address-book mapping; the b32 form is
	 *  the safer fallback. */
	readonly instanceI2pNameAddress: string | undefined;
	readonly instanceNostrPubkey: string | undefined;
	/** ENS .eth name — `something.eth`. Optional registered Ethereum name
	 *  advertised as a footer pill; not resolved server-side. */
	readonly instanceEnsName: string | undefined;
	readonly instanceOrigin: string | undefined;

	/** Frontend chat-link URL template for BTC txids.
	 *  When undefined, frontend uses its bundled default
	 *  (`https://mempool.space/tx/{txid}`).  When set, frontend
	 *  uses this template instead.  See validator above for the
	 *  shape contract: https://, contains `{txid}`, parses as URL. */
	readonly frontendBtcChatLinkUrl: string | undefined;
	/** Frontend chat-link URL template for XMR txids.
	 *  When undefined, frontend uses its bundled default
	 *  (`https://xmrchain.net/tx/{txid}`). */
	readonly frontendXmrChatLinkUrl: string | undefined;
	/** Frontend chat-link URL template for BCH txids.  When undefined, frontend uses its bundled default
	 *  (`https://blockchair.com/bitcoin-cash/transaction/{txid}`).
	 *  Same shape contract as BTC/XMR: https://, contains `{txid}`,
	 *  parses as URL.  Operators wanting a different BCH explorer
	 *  set MORPHIT_FRONTEND_BCH_CHAT_LINK_URL; candidates
	 *  surveyed at addition time included blockchair.com,
	 *  blockchain.com/explorer, bitinfocharts.com, bchexplorer.info,
	 *  oklink.com/bch, bch.tokenview.io, blockexplorer.one, and
	 *  explorer.cloverpool.com. */
	readonly frontendBchChatLinkUrl: string | undefined;

	/** Per-instance LTC chat-link explorer URL template.  When undefined, frontend uses its bundled default
	 *  (`https://litecoinspace.org/tx/{txid}`).  Same shape
	 *  contract as BTC/XMR/BCH: https://, contains `{txid}`,
	 *  parses as URL.  Operators wanting a different LTC explorer
	 *  set MORPHIT_FRONTEND_LTC_CHAT_LINK_URL; candidates
	 *  surveyed at addition time included blockchair.com/litecoin,
	 *  oklink.com/litecoin, bitinfocharts.com/litecoin/explorer/,
	 *  chain.so/LTC, litecoinspace.org, blockexplorer.one/litecoin/mainnet,
	 *  and ltc.tokenview.io. */
	readonly frontendLtcChatLinkUrl: string | undefined;

	/** Per-instance DASH chat-link explorer URL template.  When undefined, frontend uses its bundled default
	 *  (`https://insight.dash.org/insight/tx/{txid}`).  Same shape
	 *  contract as BTC/XMR/BCH/LTC: https://, contains `{txid}`,
	 *  parses as URL.  Operators wanting a different DASH explorer
	 *  set MORPHIT_FRONTEND_DASH_CHAT_LINK_URL; candidates
	 *  surveyed at addition time included blockchair.com/dash,
	 *  explorer.dash.org/insight/, chainz.cryptoid.info/dash/,
	 *  oklink.com/dash, bitinfocharts.com/dash/explorer/,
	 *  insight.dash.org/insight/, blockexplorer.one/dash/mainnet,
	 *  blockchain.com/explorer/assets/dash, and dash.tokenview.io. */
	readonly frontendDashChatLinkUrl: string | undefined;

	/** Per-instance DOGE chat-link explorer URL template.  When undefined, frontend uses its bundled default
	 *  (`https://blockchair.com/dogecoin/transaction/{txid}`).
	 *  Same shape contract as every single-network coin: https://,
	 *  contains `{txid}`, parses as URL.  Operators wanting a
	 *  different DOGE explorer set MORPHIT_FRONTEND_DOGE_CHAT_LINK_URL;
	 *  candidates surveyed at addition time (2026-05-19):
	 *  dogechain.info, blockchair.com/dogecoin (chosen as
	 *  bundled default), bitinfocharts.com/dogecoin/explorer,
	 *  live.blockcypher.com/doge, blockexplorer.one/dogecoin/mainnet,
	 *  blockchain.com/explorer/assets/doge (exchange-affiliated;
	 *  declined), sochain.com/DOGE, chain.so/DOGE, oklink.com
	 *  (exchange-adjacent; declined). */
	readonly frontendDogeChatLinkUrl: string | undefined;

	/** Per-instance ZEC chat-link explorer URL template.  Same shape as every single-network coin (single
	 *  field, single-network mainnet).  When unset, the frontend
	 *  uses the bundled default `mainnet.zcashexplorer.app`.
	 *  Validation: https:// scheme, contains `{txid}` placeholder,
	 *  parses as URL after substitution.  Privacy/decentralization
	 *  rationale: community-run/project-aligned explorers preferred
	 *  over third-party aggregators or exchange-affiliated
	 *  services.  Candidates surveyed at addition time
	 *  (2026-05-19): mainnet.zcashexplorer.app (chosen as bundled
	 *  default — community-run, official-style pointer),
	 *  blockchair.com/zcash, zcashinfo.com, 3xpl.com/zcash,
	 *  blockexplorer.one/zcash/mainnet, zcash.tokenview.io,
	 *  cipherscan.app. */
	readonly frontendZecChatLinkUrl: string | undefined;

	/** ARRR (Pirate Chain) chat-link explorer URL template (Part
	 *  122).  When set, the frontend uses this template
	 *  instead of the bundled `explorer.piratechain.com/tx/{txid}`
	 *  default.  Must contain `{txid}` placeholder; checked at
	 *  config load.
	 *
	 *  Operator's 3-explorer survey at addition time
	 *  (2026-05-19): explorer.piratechain.com (chosen as bundled
	 *  default — official project explorer, project-aligned, no
	 *  third-party tracking), pirate.explorer.dexstats.info
	 *  (community-run, Komodo-ecosystem multi-coin),
	 *  blockchain.com/explorer/assets/arrr (third-party
	 *  aggregator). */
	readonly frontendArrrChatLinkUrl: string | undefined;

	/** DCR (Decred) chat-link explorer URL template.  When set, the frontend uses this template instead
	 *  of the bundled `dcrdata.decred.org/tx/{txid}` default.
	 *  Must contain `{txid}` placeholder; checked at config load.
	 *
	 *  Operator's 4-explorer survey at addition time
	 *  (2026-05-19): dcrdata.decred.org (chosen as bundled
	 *  default — official project explorer, project-aligned, no
	 *  third-party tracking), blockchain.com/explorer/assets/dcr
	 *  (third-party aggregator), dcr.tokenview.io (multi-chain
	 *  Tokenview), bitinfocharts.com/decred/ (community
	 *  analytics + block explorer). */
	readonly frontendDcrChatLinkUrl: string | undefined;

	/** SOL (Solana) chat-link explorer URL template.  When set, the frontend uses this template instead
	 *  of the bundled `explorer.solana.com/tx/{txid}` default.
	 *  Must contain `{txid}` placeholder; checked at config load.
	 *
	 *  Operator's 5-explorer survey at addition time
	 *  (2026-05-19): explorer.solana.com (chosen as bundled
	 *  default — official project explorer), solscan.io
	 *  (third-party aggregator, most popular), solanabeach.io
	 *  (validator-focused), oklink.com/solana (OKX-affiliated),
	 *  solana.fm (community-run, unreachable at survey time). */
	readonly frontendSolChatLinkUrl: string | undefined;

	/** ETH (Ethereum) chat-link explorer URL template.  When set, the frontend uses this template instead
	 *  of the bundled `eth.blockscout.com/tx/{txid}` default.
	 *  Must contain `{txid}` placeholder; checked at config load.
	 *
	 *  Operator's 9-explorer survey at addition time
	 *  (2026-05-19): eth.blockscout.com (chosen as bundled
	 *  default — open-source Blockscout instance, project-aligned),
	 *  etherscan.io (most popular but third-party closed-source),
	 *  blockchair.com/ethereum, ethplorer.io,
	 *  oklink.com/ethereum (OKX-affiliated),
	 *  blockchain.com/explorer/assets/eth (multi-asset),
	 *  blockexplorer.one/ethereum/mainnet, routescan.io,
	 *  beaconcha.in (consensus-layer only, not suitable for
	 *  regular tx lookups). */
	readonly frontendEthChatLinkUrl: string | undefined;

	/** XRP (Ripple) chat-link explorer URL template.  When set, the frontend uses this template instead
	 *  of the bundled `livenet.xrpl.org/transactions/{txid}`
	 *  default.  Must contain `{txid}` placeholder; checked at
	 *  config load.
	 *
	 *  Operator's 5-explorer survey at addition time
	 *  (2026-05-19): livenet.xrpl.org (chosen as bundled
	 *  default — XRP Ledger Foundation non-profit, project-
	 *  aligned), xrpscan.com (XRPL-focused third-party),
	 *  bithomp.com (third-party with token/NFT support),
	 *  blockchair.com/xrp-ledger (multi-chain aggregator),
	 *  blockexplorer.one/xrp/mainnet (multi-chain third-party). */
	readonly frontendXrpChatLinkUrl: string | undefined;

	/** eCash (ECX) chat-link explorer URL template.  When set, the frontend
	 *  uses it instead of the bundled `explorer.ecash.com/tx/{txid}` (the
	 *  project's own mempool.space instance).  Must contain `{txid}`; checked
	 *  at config load.  Bitcoin explorers do NOT work for ECX: a txid can
	 *  exist on both chains (replay), so a Bitcoin explorer can show the
	 *  Bitcoin copy of a payment. */
	readonly frontendEcxChatLinkUrl: string | undefined;

	/** Hive (HIVE), Steem (STEEM) and BitShares (BTS) chat-link explorer URL
	 *  templates.  When set, the frontend uses them instead of the bundled
	 *  `hivescan.info/tx/{txid}` (the Hive core developers' HAF
	 *  block explorer), `steemscan.com/transaction/{txid}` and
	 *  `www.bitshareschain.com/tx/{txid}`.  Must contain `{txid}`; checked at
	 *  config load.  Each must be an explorer of that chain: the three share
	 *  the transaction-id format (40 hex), so another chain's explorer finds
	 *  nothing or the wrong transaction. */
	readonly frontendHiveChatLinkUrl: string | undefined;
	readonly frontendSteemChatLinkUrl: string | undefined;
	readonly frontendBtsChatLinkUrl: string | undefined;

	/** Per-instance per-network USDT chat-link explorer URL
	 *  templates (DD-11 closure; the multi-network
	 *  USDT explorer override has never actually worked on the
	 *  public API since an earlier release because the indexer never
	 *  declared these fields.  Frontend defensive-fallback hid the
	 *  breakage).  Each field independently undefined→bundled
	 *  default; when set, the frontend uses this template for the
	 *  matching USDT network.  Bundled defaults:
	 *    erc20 → https://etherscan.io/tx/{txid}
	 *    trc20 → https://tronscan.org/#/transaction/{txid}
	 *    spl   → https://solscan.io/tx/{txid}
	 *    bep20 → https://bscscan.com/tx/{txid}
	 *  Validation: same shape contract as the single-network
	 *  variants; https://, contains `{txid}`, parses as URL after
	 *  substitution. */
	readonly frontendUsdtErc20ChatLinkUrl: string | undefined;
	readonly frontendUsdtTrc20ChatLinkUrl: string | undefined;
	readonly frontendUsdtSplChatLinkUrl: string | undefined;
	readonly frontendUsdtBep20ChatLinkUrl: string | undefined;

	/** Per-instance per-network USDC chat-link explorer URL
	 *  templates (DD-10 closure).  Same shape
	 *  contract as USDT above.  Bundled defaults:
	 *    erc20   → https://etherscan.io/tx/{txid}
	 *    spl     → https://solscan.io/tx/{txid}
	 *    base    → https://basescan.org/tx/{txid}
	 *    polygon → https://polygonscan.com/tx/{txid}
	 *  BEP-20 is intentionally NOT supported (ADR-0028 §1) — that
	 *  variant is Binance-Peg, not Circle-native, and uses 18-decimal
	 *  precision vs 6-decimal on every supported USDC network. */
	readonly frontendUsdcErc20ChatLinkUrl: string | undefined;
	readonly frontendUsdcSplChatLinkUrl: string | undefined;
	readonly frontendUsdcBaseChatLinkUrl: string | undefined;
	readonly frontendUsdcPolygonChatLinkUrl: string | undefined;

	/** Per-instance per-network DAI chat-link explorer URL
	 *  templates.  4 networks, all EVM-family.
	 *  Bundled defaults:
	 *    erc20    → https://etherscan.io/tx/{txid}
	 *    polygon  → https://polygonscan.com/tx/{txid}
	 *    base     → https://basescan.org/tx/{txid}
	 *    arbitrum → https://arbiscan.io/tx/{txid}
	 *  SPL/TRC-20/BEP-20 intentionally NOT supported (ADR-0029 §1)
	 *  — no canonical Maker-issued DAI on those chains. */
	readonly frontendDaiErc20ChatLinkUrl: string | undefined;
	readonly frontendDaiPolygonChatLinkUrl: string | undefined;
	readonly frontendDaiBaseChatLinkUrl: string | undefined;
	readonly frontendDaiArbitrumChatLinkUrl: string | undefined;

	/** The operator's registered tag (matching their
	 *  `morphit_operator_register_v1` op).  When set, the
	 *  /v1/instance endpoint returns this so the frontend can
	 *  include it in every order op as `operator_tag`.  Each
	 *  attributed order credits 90% of the BLURT listing fee
	 *  to this operator.  When unset, orders go out without
	 *  attribution and the treasury keeps 100%.
	 *
	 *  Backlog item 5 — operator earnings pipeline. */
	readonly instanceOperatorTag: string | undefined;

	/** Per-instance SEO copy override.  When set, frontend uses
	 *  these for the homepage <title>, meta description, and
	 *  meta keywords instead of the bundled svelte-i18n values.
	 *  Operators with niche audiences (e.g. a Persian-speaking
	 *  community) can swap copy without forking the frontend. */
	readonly instanceSeoTitle: string | undefined;
	readonly instanceSeoDescription: string | undefined;
	readonly instanceSeoKeywords: string | undefined;
	/** optional Twitter/X handle for `<meta name="twitter:site">`.
	 *  When set (e.g. `@morphit`), Twitter cards show "via @morphit"
	 *  attribution.  When unset, the meta tag is omitted entirely
	 *  (the card still renders without it).  Operators who don't have
	 *  or don't want an X presence leave this unconfigured. */
	readonly instanceSeoTwitterSite: string | undefined;
}

/**
 * Morphit genesis block default for MORPHIT_INDEXER_START_BLOCK
 * comes from the shared @morphit/operator-config constant
 * (MORPHIT_GENESIS_BLOCK) so the indexer default and the ops-cli
 * wizard-written value can never drift. See that package for the
 * full rationale.
 */

const envSchema = z.object({
	MORPHIT_INDEXER_DATABASE_URL: z
		.string()
		.min(1, 'MORPHIT_INDEXER_DATABASE_URL is required')
		.refine(
			(s) => s.startsWith('postgres://') || s.startsWith('postgresql://'),
			'database URL must start with postgres:// or postgresql://'
		)
		.refine(
			// Refuse to boot if the example placeholder is still present.
			// The set of rejected sentinels matches ops/postgres/init.sql so
			// that one operator-side mistake produces consistent failures
			// at both provisioning and runtime.
			(s) => !PLACEHOLDER_DB_PASSWORDS.some((p) => s.includes(`:${p}@`)),
			'database URL still contains a placeholder password sentinel; ' +
				'set a real password in ops/env/indexer.env (see ' +
				'docs/RUN-A-MORPHIT-NODE.md step 7)'
		),
	MORPHIT_INDEXER_CHAIN_ID: z.string().length(64, 'chain ID must be 64-char hex'),
	MORPHIT_INDEXER_RPC_ENDPOINTS: z
		.string()
		// beta5 item D: was REQUIRED with no default, while the relay's
		// MORPHIT_RELAY_BLURT_RPC had a 4-endpoint default. That asymmetry
		// is exactly why one real node's relay survived a bad-endpoint
		// situation while its indexer froze. Now both fall back to the
		// same shared canonical set when unset.
		.default([...DEFAULT_BLURT_RPC_ENDPOINTS].join(','))
		.transform((s) =>
			s
				.split(',')
				.map((u) => u.trim())
				.filter(Boolean)
		)
		.refine(
			// NO `arr.length > 0` here. A tor-only node deliberately empties
			// the clearnet pool (MORPHIT_INDEXER_RPC_ENDPOINTS=) so chain reads go
			// ONLY over the hidden-service pool — reaching a clearnet RPC over the
			// box's real connection would leak its clearnet IP, the exposure tor-only
			// exists to avoid. The "at least one chain source overall" invariant lives
			// in BlurtClient's constructor, which checks the COMBINED local + clearnet
			// + hidden pool. Here we only enforce: any clearnet endpoint present must
			// be https://.
			(arr) => arr.every((u) => u.startsWith('https://')),
			'all clearnet RPC endpoints must be https:// URLs'
		),
	// Hidden-service RPC endpoints (.onion / .b32.i2p), reached SERVER-SIDE via
	// the indexer's Tor SOCKS + i2pd proxies (see hiddenServiceDispatcher). These
	// are http:// (self-authenticating transports need no TLS), so they live in a
	// separate knob from the https-only clearnet pool above. The host refine is a
	// SECURITY GUARD: only genuine .onion/.i2p hosts are accepted here, so a
	// clearnet http:// URL can never sneak past the https requirement via this
	// knob. An https:// entry is rewritten to http:// at load, with a warning
	// (hiddenRpcEndpointsForDial) — the hidden transports refuse https.
	MORPHIT_INDEXER_HIDDEN_RPC_ENDPOINTS: z
		.string()
		// Baked default = the public hidden nodes (Star/Jade), so EVERY instance —
		// manual or Ansible — carries them in its pool and shows them on the
		// Settings card. Override or empty via the env var.
		.default([...DEFAULT_HIDDEN_BLURT_RPC_ENDPOINTS].join(','))
		.transform((s) =>
			s
				.split(',')
				.map((u) => u.trim())
				.filter(Boolean)
		)
		.refine(
			(arr) =>
				arr.every((u) => {
					try {
						const h = new URL(u).hostname.toLowerCase();
						return h.endsWith('.onion') || h.endsWith('.i2p');
					} catch {
						return false;
					}
				}),
			'hidden RPC endpoints must be .onion or .b32.i2p URLs'
		),
	// Local (loopback) Blurt RPC endpoints — a CO-LOCATED blurtd reached over
	// http://127.0.0.1:PORT. This is the fastest and most private chain source:
	// the read never leaves the box (no network hop, no IP exposure, ~0 latency),
	// so it's preferred ahead of clearnet and hidden. SECURITY GUARD: only
	// loopback hosts are accepted, so this knob can never be turned into an SSRF
	// vector pointed at an arbitrary internal/external host. Empty by default.
	MORPHIT_INDEXER_LOCAL_RPC_ENDPOINTS: z
		.string()
		.default('')
		.transform((s) =>
			s
				.split(',')
				.map((u) => u.trim())
				.filter(Boolean)
		)
		.refine(
			(arr) =>
				arr.every((u) => {
					try {
						const url = new URL(u);
						const h = url.hostname.toLowerCase();
						return (
							(url.protocol === 'http:' || url.protocol === 'https:') &&
							(h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]')
						);
					} catch {
						return false;
					}
				}),
			'local RPC endpoints must be loopback (e.g. http://127.0.0.1:8091)'
		),
	// Auto-detect a co-located blurtd on the standard loopback RPC port at
	// startup and read from it directly (instant + private, zero config).
	// Default on; 'false' disables the probe.
	MORPHIT_INDEXER_LOCAL_RPC_AUTODETECT: z
		.string()
		.default('true')
		.transform((s) => s.trim().toLowerCase() !== 'false'),
	MORPHIT_INDEXER_START_BLOCK: z.coerce.number().int().nonnegative().default(MORPHIT_GENESIS_BLOCK),
	MORPHIT_INDEXER_BLOCK_INTERVAL_MS: z.coerce.number().int().positive().default(3000),
	// concurrent prefetch windows during catch-up.  0 = auto (one per endpoint).
	MORPHIT_INDEXER_BACKFILL_CONCURRENCY: z.coerce.number().int().min(0).max(64).default(0),
	// v1.15.x — catch-up strategy. 'fifo' = the classic await-oldest prefetch;
	// 'flow' = the out-of-order reorder-buffer path (deep buffer, cursor hedge,
	// memory governor). Opt-in while it's live-validated; default flips later.
	MORPHIT_INDEXER_BACKFILL_MODE: z.enum(['fifo', 'flow']).default('fifo'),
	// flow governor: hard buffer cap in MB (0 = auto: budget × fraction, auto-capped).
	MORPHIT_INDEXER_BACKFILL_MAX_BUFFER_MB: z.coerce.number().int().min(0).max(65536).default(0),
	// flow governor: fraction of the memory budget the buffer may use when auto-sizing.
	MORPHIT_INDEXER_BACKFILL_MEM_FRACTION: z.coerce.number().min(0.01).max(0.9).default(0.25),
	// flow hedge: cursor-window deadline = factor × fastest-endpoint latency. 0 = off.
	MORPHIT_INDEXER_BACKFILL_HEDGE_FACTOR: z.coerce.number().min(0).max(50).default(3),
	MORPHIT_INDEXER_ERROR_BACKOFF_MS: z.coerce.number().int().positive().default(5000),
	// v1.7.0 — the head-block fast path has NO on/off switch (ADR-0051,
	// superseding ADR-0048's opt-out). It writes no state (only notification
	// queue rows), so the worst a broken fast path can do is fail to make things fast: there is
	// nothing to protect an operator from, and nobody prefers slow.
	// MORPHIT_INDEXER_CHAT_FASTPATH_ENABLED was REMOVED, not renamed — a flag
	// that is always true is a branch that can be wrong, config that can
	// drift, and a second path every smoke has to cover.
	//
	// Poll interval for the head scanner, kept at a FIXED RATE (a slow tick
	// does not push the next one back). 1000ms since v1.21.14: a message the
	// federation could not push arrives by this scanner, and 2000ms plus the
	// tick itself measured up to ~5.1 s from broadcast to emit with 100 ms RPC
	// calls (audit S-H4) — before either browser hop. Lower = tighter latency
	// + more head polls. This one IS a real lever for an operator whose node is
	// straining, so it stays.
	MORPHIT_INDEXER_FASTPATH_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
	MORPHIT_INDEXER_STALE_LAG_THRESHOLD: z.coerce.number().int().positive().default(30),

	MORPHIT_INDEXER_LISTEN_HOST: z.string().default('127.0.0.1'),
	MORPHIT_INDEXER_LISTEN_PORT: z.coerce.number().int().min(1).max(65535).default(8081),
	MORPHIT_INDEXER_PUBLIC_ORIGIN: z.string().url(),
	// v1.20.0 (E2) — the reverse proxies the per-IP limiter believes. Unset: the
	// code default (loopback + 172.16.0.0/12, Docker's default bridge pool —
	// the ansible bridge is 172.20.0.0/16, morphit.io's 172.18.0.0/24), so
	// existing nodes need no env change. Set: REPLACES that list
	// (loopback stays trusted regardless). Comma-separated CIDRs or addresses.
	MORPHIT_INDEXER_TRUSTED_PROXY_CIDRS: z
		.string()
		.optional()
		.transform((v) =>
			v === undefined || v.trim() === ''
				? undefined
				: v
						.split(',')
						.map((o) => o.trim())
						.filter(Boolean)
		),
	MORPHIT_INDEXER_LIST_RATE_PER_MIN: z.coerce.number().int().positive().default(120),
	MORPHIT_INDEXER_RESOURCE_RATE_PER_MIN: z.coerce.number().int().positive().default(600),
	MORPHIT_INDEXER_MAX_BODY_BYTES: z.coerce.number().int().positive().default(4096),
	// v1.16.12 — /v1/broadcast carries avatars + signed txs, so it needs a far
	// larger cap than the small read default (4 KB 413'd every avatar upload).
	// 128 KB: comfortably above a ~8 KB avatar broadcast, at/above the relay's
	// own 64 KB body cap which is the authoritative limiter.
	MORPHIT_INDEXER_MAX_BROADCAST_BODY_BYTES: z.coerce.number().int().positive().default(131072),
	// v1.18.0 — /v1/federation/chat-fast accepts a BATCH of signed chat
	// transactions from a peer instance (up to BATCH_MAX = 64). Batching is the
	// entire reason per-peer throughput is viable over a hidden transport, where
	// one connection completes one round trip at a time; on the 4 KB read default
	// a batch of more than three was 413'd, with the result that the fast path
	// worked while idle and turned itself off under load. 256 KB covers a full
	// batch of maximum-length messages with room for the JSON framing; the sender
	// keeps itself under BATCH_MAX_BYTES (200 KB) so it never builds a request a
	// peer with this cap would refuse.
	MORPHIT_INDEXER_MAX_FEDERATION_BODY_BYTES: z.coerce.number().int().positive().default(262144),
	MORPHIT_INDEXER_DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

	MORPHIT_INDEXER_OFFICIAL_POSTING_PUBKEY: z
		.string()
		.startsWith('BLT', 'official posting pubkey must be a BLT-prefixed key'),

	MORPHIT_INDEXER_OFFICIAL_ACCOUNT_NAME: z.string().min(3).max(16).default('morphit'),

	/** Per-instance operator's Blurt account.  Defaults to empty
	 *  string here in the schema; the loader below substitutes the
	 *  officialAccountName value if the operator hasn't set this
	 *  explicitly.  Lets the canonical deployment work without any
	 *  config change while community operators get a dedicated knob. */
	MORPHIT_INDEXER_OPERATOR_ACCOUNT_NAME: z.string().max(16).default(''),

	// federated operators earn 90% of BLURT listing fees, so they set
	// the Blurt account those fees land in (the wizard writes this from their
	// "fees account" answer). Accept ANY string here (even empty/garbage)
	// rather than min/max — an operator who nulls or fat-fingers it must NOT
	// crash the indexer at boot; the mapping below validates against the
	// canonical account-name shape and FALLS BACK to the treasury (@morphit-fees)
	// when it's empty or malformed. /v1/instance then advertises the RESOLVED
	// account, so the frontend always pays the same place the indexer verifies.
	MORPHIT_INDEXER_FEE_RECIPIENT: z.string().default(CANONICAL_TREASURY.blurt),
	MORPHIT_INDEXER_FEE_BASE_BLURT: z.coerce.number().positive().default(125),
	MORPHIT_INDEXER_FEE_TOLERANCE: z.coerce.number().positive().max(0.5).default(0.001),

	/** Operator-level instance-wide asset disable list
	 *  (the default-on rule for new assets).  Comma-separated uppercase tickers from the
	 *  canonical registry — e.g. `MORPHIT_INDEXER_DISABLED_ASSETS="USDT"`
	 *  to refuse all USDT orders on this instance.  The indexer's
	 *  order handler rejects orders posted with a disabled asset;
	 *  the frontend's asset picker hides the asset.  Default empty
	 *  (everything in the registry is enabled).
	 *
	 *  Use cases:
	 *  - Operators with philosophical objections to a specific
	 *    asset (USDT centralization, future stablecoin freezes)
	 *  - Operators in jurisdictions where a specific asset has
	 *    regulatory constraints they don't want to take on
	 *  - Operators running a private instance for a specific
	 *    community that only wants BTC+XMR
	 *
	 *  The frozen fee_method invariant separately blocks USDT from paying
	 *  fees regardless of this knob.  This knob blocks USDT from
	 *  being TRADED at all on the instance.
	 *
	 *  Per-asset opt-out is OPERATOR-LEVEL not user-level —
	 *  individual users who object to an asset pick a different
	 *  Morphit instance.  Federation rules: orders for an asset
	 *  disabled on instance A but enabled on instance B still
	 *  appear in B's orderbook (the asset's chain history is
	 *  shared); A hides every order for that asset from its own
	 *  pages, whichever instance posted it (api/localHiding.ts;
	 *  before the consensus activation time A's order handler
	 *  refused them). */
	MORPHIT_INDEXER_DISABLED_ASSETS: z
		.string()
		.default('')
		.transform((s) =>
			s
				.split(',')
				.map((t) => t.trim().toUpperCase())
				.filter((t) => t.length > 0)
		),

	/** Operator-level instance-wide payment-method disable list —
	 *  the payment-method analogue of MORPHIT_INDEXER_DISABLED_ASSETS.
	 *  Comma-separated canonical payment-method keys, LOWERCASE
	 *  (e.g. `MORPHIT_INDEXER_DISABLED_PAYMENT_METHODS="barter_goods"`
	 *  to turn Barter off on this instance).  The order handler
	 *  rejects an order whose payment methods are ALL disabled; the
	 *  frontend picker + orderbook filter hide the disabled methods.
	 *  Default empty (every canonical method offered).  Parser is
	 *  whitespace / case / trailing-comma tolerant.  Federation:
	 *  cross-instance read-only visibility preserved. */
	MORPHIT_INDEXER_DISABLED_PAYMENT_METHODS: z
		.string()
		.default('')
		.transform((s) =>
			s
				.split(',')
				.map((t) => t.trim().toLowerCase())
				.filter((t) => t.length > 0)
		),

	/** public Matrix room alias for user→operator
	 *  contact.  EXPOSED via /v1/instance.operator_matrix_room.
	 *  Rendered on /support, /about-this-instance, and footer.
	 *
	 *  Must be a well-formed Matrix room alias (`#room:server`).
	 *  Validation via parseRoomAlias() from
	 *  @morphit/operator-config — single source of truth shared
	 *  with the ops-cli wizard, matrix-bot, and persona
	 *  sentinels.
	 *
	 *  Empty string (default) = no Matrix contact surface; the
	 *  frontend hides the "Contact via Matrix" link entirely.
	 *
	 *  This is INTENTIONALLY a separate variable from
	 *  MORPHIT_MATRIX_BOT_ALERT_MXID (the bot's private alert
	 *  destination).  The two NEVER cross-pollinate:
	 *    - alert MXID:  PRIVATE, @user:server, bot-only,
	 *                   NEVER exposed via /v1/instance.
	 *    - matrix_room: PUBLIC,  #room:server, API-exposed,
	 *                   rendered by frontend.
	 *
	 *  Memory's @user:server vs #room:server rule: blanket
	 *  @→# replacement would route security alerts to a public
	 *  room.  The validator below refuses to load an @-prefixed
	 *  value into this slot; persona sentinels independently
	 *  verify the rule. */
	MORPHIT_INDEXER_OPERATOR_MATRIX_ROOM: z
		.string()
		.default('')
		.transform((s, ctx) => {
			const trimmed = s.trim();
			if (trimmed === '') return null;
			// parseRoomAlias is statically imported at the top
			// of this file. It was previously loaded via require() here,
			// which is undefined under ESM (this file runs under tsx as
			// ESM): boot crashed with "require is not defined" the moment
			// an operator set a non-empty MORPHIT_INDEXER_OPERATOR_MATRIX_ROOM
			// (empty values return above, which is why it hid so long).
			const parsed = parseRoomAlias(trimmed);
			if (parsed === null) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message:
						`MORPHIT_INDEXER_OPERATOR_MATRIX_ROOM must be a valid Matrix room ` +
						`alias (#room:server).  Got: ${JSON.stringify(trimmed)}.  ` +
						`If you meant a private MXID (@user:server) — that goes in ` +
						`MORPHIT_MATRIX_BOT_ALERT_MXID, NOT here.  /v1/instance is a ` +
						`public API; an MXID exposed here would leak the operator's ` +
						`private Matrix identity to every visitor.`
				});
				return z.NEVER;
			}
			return parsed;
		}),

	/** Public advertisement of the MCP endpoint.  When true,
	 *  /v1/instance includes an `mcp_url` field constructed from
	 *  the public origin so AI agent operators can discover this
	 *  instance.  False means /v1/instance omits mcp_url entirely.
	 *  The morphit-mcp systemd service runs (or not) independently
	 *  of this flag — this is strictly about public discoverability. */
	MORPHIT_MCP_ADVERTISE: z
		.string()
		.default('false')
		.transform((s) => {
			const v = s.trim().toLowerCase();
			return v === 'true' || v === '1' || v === 'yes';
		}),

	// Account-creation fee fallback — used by /v1/chain-fee
	// when condenser_api.get_chain_properties is unreachable.
	// Set to the current witness-consensus value (default 100).
	// The relay has its own copy of this knob for the same
	// purpose at signup time; both should track the same value.
	MORPHIT_INDEXER_ACCOUNT_CREATION_FEE_BLURT: z.coerce.number().positive().default(100),
	MORPHIT_INDEXER_ATTESTATION_PHASE: z.enum(['launch', 'steady']).default('launch'),

	// Price feed.  ON by default: it powers the fiat equivalents the
	// Morphit frontend shows next to BLURT / BTC / XMR amounts (the profile
	// balance card + the listing-fee fiat echo).  BTC and XMR come from the
	// Haveno / Bisq pricenodes over Tor (MORPHIT_INDEXER_PRICENODE_URLS),
	// BLURT from api.blurt.blog; the clearnet aggregators below are the
	// fallback where clearnet is allowed.  Server-side calls from the
	// operator's box, in the background, never user-facing.  Operators who
	// want an instance that makes zero external price calls can set this
	// to false (the UI then shows BLURT only).
	MORPHIT_INDEXER_PRICE_FEED_ENABLED: z
		.enum(['true', 'false'])
		.default('true')
		.transform((s) => s === 'true'),
	MORPHIT_INDEXER_PRICE_FEED_STATIC_FLOOR: z.coerce.number().positive().default(0.001),
	MORPHIT_INDEXER_PRICE_REFRESH_INTERVAL_MS: z.coerce
		.number()
		.int()
		.positive()
		.default(5 * 60 * 1000),
	MORPHIT_INDEXER_COINGECKO_BASE_URL: z.string().default('https://api.coingecko.com/api/v3'),
	MORPHIT_INDEXER_COINGECKO_API_KEY: z.string().optional(),
	// Additional no-key crypto→USD sources (averaged with Coingecko).
	MORPHIT_INDEXER_COINPAPRIKA_BASE_URL: z.string().default('https://api.coinpaprika.com/v1'),
	MORPHIT_INDEXER_KRAKEN_BASE_URL: z.string().default('https://api.kraken.com/0/public'),
	MORPHIT_INDEXER_CRYPTOCOMPARE_BASE_URL: z.string().default('https://min-api.cryptocompare.com'),
	MORPHIT_INDEXER_CRYPTOCOMPARE_API_KEY: z.string().optional(),
	MORPHIT_INDEXER_BINANCE_BASE_URL: z.string().default('https://api.binance.com'),
	MORPHIT_INDEXER_COINBASE_BASE_URL: z.string().default('https://api.exchange.coinbase.com'),
	MORPHIT_INDEXER_OKX_BASE_URL: z.string().default('https://www.okx.com'),
	MORPHIT_INDEXER_BYBIT_BASE_URL: z.string().default('https://api.bybit.com'),
	MORPHIT_INDEXER_COINLORE_BASE_URL: z.string().default('https://api.coinlore.net'),
	MORPHIT_INDEXER_COINCAP_BASE_URL: z.string().default('https://rest.coincap.io/v3'),
	MORPHIT_INDEXER_COINCAP_API_KEY: z.string().optional(),
	MORPHIT_INDEXER_MESSARI_BASE_URL: z.string().default('https://data.messari.io'),
	MORPHIT_INDEXER_MESSARI_API_KEY: z.string().optional(),
	// Blurt-native price feed (BLURT/USD): BLURT's second primary source
	// (v1.24.11), used only when Cexius (below) gives no price and never
	// while frozen. Set empty to disable.
	MORPHIT_INDEXER_BLURT_PRICE_FEED_URL: z.string().default('https://api.blurt.blog/price_info'),
	// Cexius exchange public API (v1.24.0): the median of its BLURT/USDT
	// trades of the last 24 hours is BLURT's first primary source (v1.24.11).
	// Set empty to disable.
	MORPHIT_INDEXER_CEXIUS_BASE_URL: z.string().default('https://cexius.com/api/v2'),
	MORPHIT_INDEXER_PRICE_OUTLIER_TOLERANCE: z.coerce.number().positive().max(1).default(0.05),

	// ─── USD→fiat FX feed (multi-currency $1-equivalent floor) ──
	// ON by default (matches the price feed).  Generic server-side
	// table fetch (base=USD) — privacy-preserving, no per-user query.
	MORPHIT_INDEXER_FX_FEED_ENABLED: z
		.enum(['true', 'false'])
		.default('true')
		.transform((s) => s === 'true'),
	// FX moves slowly; refresh hourly by default.
	MORPHIT_INDEXER_FX_REFRESH_INTERVAL_MS: z.coerce
		.number()
		.int()
		.positive()
		.default(60 * 60 * 1000),
	MORPHIT_INDEXER_FX_FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
	// Free, no-key, privacy-respecting providers (deep failover chain).
	MORPHIT_INDEXER_FX_FRANKFURTER_BASE_URL: z.string().default('https://api.frankfurter.dev/v1'),
	MORPHIT_INDEXER_FX_ER_API_BASE_URL: z.string().default('https://open.er-api.com/v6'),
	MORPHIT_INDEXER_FX_CURRENCY_API_BASE_URL: z
		.string()
		// jsDelivr `@latest` 302-redirects to the concrete dated version;
		// the currency-api fetcher follows that hop (same-host only). See
		// currencyApiFetcher.ts / fetchUtil.ts followSameHostRedirect.
		.default('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1'),

	// ─── morphit_native (self-sovereign) price feed ──────
	// Default OFF (operators opt in when they trust their data).
	MORPHIT_INDEXER_PRICE_FEED_NATIVE_ENABLED: z
		.enum(['true', 'false'])
		.default('false')
		.transform((s) => s === 'true'),
	// Comma-separated lowercase tickers; default USDT/USDC/DAI.
	MORPHIT_INDEXER_PRICE_FEED_STABLECOIN_KEYS: z
		.string()
		.default('usdt,usdc,dai')
		.transform((s) =>
			s
				.split(',')
				.map((t) => t.trim().toLowerCase())
				.filter((t) => t.length > 0)
		),
	// BLURT's plausibility envelope for the native derivation (other
	// assets use their own range from price/factory.ts
	// CP130_ASSET_DEFAULTS). Defaults match BLURT's historical range; an
	// operator can tighten these but the hardcoded outer bounds in
	// morphitNativeFetcher.ts take precedence (defense E).
	MORPHIT_INDEXER_PRICE_FEED_NATIVE_PLAUSIBLE_MIN: z.coerce.number().positive().default(0.0001),
	MORPHIT_INDEXER_PRICE_FEED_NATIVE_PLAUSIBLE_MAX: z.coerce.number().positive().default(0.1),
	// denomination fiat ticker.  3-8 uppercase chars.  Default
	// 'USD' preserves behavior; operators in non-USD markets
	// (or hedging against USD erosion) can set EUR, GBP, JPY, BRL,
	// CNY, INR, RUB, XDR, XAU, or any other valid 3-8 char ticker.
	// See ADR-0040.
	MORPHIT_INDEXER_PRICE_FEED_DENOMINATION_FIAT: z
		.string()
		.regex(/^[A-Z]{3,8}$/, 'must be 3-8 uppercase letters (e.g. USD, EUR, XDR, XAU)')
		.default('USD'),
	// Defense F — cross-instance peer disagreement detector.
	// The ALERT is opt-in (default false): when enabled, sustained
	// median-vs-self disagreement alerts. The sampling of peer instances'
	// price-receipt endpoint runs on every node (v1.21.15).  See ADR-0041.
	MORPHIT_INDEXER_PEER_PRICE_MONITOR_ENABLED: z
		.string()
		.transform((s) => s === 'true')
		.default('false'),
	MORPHIT_INDEXER_PEER_PRICE_SAMPLE_INTERVAL_MINUTES: z.coerce
		.number()
		.int()
		.positive()
		.default(30),
	// per-asset static-floor defaults for BTC + XMR.  These
	// are USD-shaped defaults; operators in non-USD denominations
	// override to match their unit.  See ADR-0042.
	MORPHIT_INDEXER_PRICE_FEED_BTC_STATIC_FLOOR: z.coerce.number().positive().default(64_700),
	MORPHIT_INDEXER_PRICE_FEED_XMR_STATIC_FLOOR: z.coerce.number().positive().default(333),

	// Featured-slot auction.
	MORPHIT_INDEXER_FEATURE_FEE_BLURT_PER_HOUR: z.coerce.number().positive().default(50),

	// BTC fee verification.  Default amount targets ~$0.25 USD at
	// $60K BTC.  Once a release pins treasury amounts (the normal
	// case) the pinned amount is used and this one is ignored.
	// Address defaults to the
	// canonical treasury (CANONICAL_TREASURY.btc) so every instance
	// routes BTC fees to the canonical treasury out of the box; the
	// chain-pinned release op overrides it once broadcast
	// (treasurySource.ts).  Set this to an explicit empty string to
	// turn BTC fees OFF on this instance — that holds even when a
	// release pins an address, and /v1/instance then shows the BTC
	// treasury as null. A zero-clearnet node (no clearnet RPC) takes them
	// through the onion explorers in the lists below, and advertises a
	// method only while one of those answers.
	MORPHIT_INDEXER_BTC_FEE_ADDRESS: z.string().default(CANONICAL_TREASURY.btc),
	MORPHIT_INDEXER_BTC_FEE_SATOSHIS: z.coerce.number().int().min(0).default(416),
	// Esplora API bases. Default (@morphit/operator-config, feeSources.ts):
	// the onion explorers (asked first, over Tor), then the I2P one (through
	// i2pd), then blockstream.info and mempool.space as the clearnet fallback
	// (never on a zero-clearnet node).
	MORPHIT_INDEXER_BTC_EXPLORER_URLS: z
		.string()
		.default(DEFAULT_BTC_FEE_EXPLORERS.join(','))
		.refine(
			(s) =>
				s
					.split(',')
					.map((u) => u.trim())
					.filter((u) => u.length > 0)
					.every((u) => isAcceptableSourceUrl(u)),
			'all BTC explorer URLs must be https://, or http:// to a .onion / .i2p service (cleartext over the open internet exposes the txid+address)'
		),

	// v1.24.0: trade payment checks for HIVE and STEEM (fee/grapheneTxCheck.ts).
	// Empty: not checked here. Default: @morphit/operator-config feeSources.ts.
	MORPHIT_INDEXER_HIVE_PAYMENT_NODES: z
		.string()
		.default(DEFAULT_HIVE_PAYMENT_NODES.join(','))
		.refine(
			(s) => listOf(s).every((u) => isAcceptableSourceUrl(u)),
			'all HIVE payment nodes must be https://, or http:// to a .onion / .i2p service'
		),
	MORPHIT_INDEXER_STEEM_PAYMENT_NODES: z
		.string()
		.default(DEFAULT_STEEM_PAYMENT_NODES.join(','))
		.refine(
			(s) => listOf(s).every((u) => isAcceptableSourceUrl(u)),
			'all STEEM payment nodes must be https://, or http:// to a .onion / .i2p service'
		),

	// XMR fee verification.
	//
	// the `MORPHIT_INDEXER_XMR_FEE_VIEWKEY` env var that
	// existed during the transition has been removed
	// entirely.  No code path reads it.  No verification flow uses
	// it.  If your `indexer.env` still has a line for it, the line
	// is harmless (zod ignores unknown env vars) — you can safely
	// delete it next time you touch the file.  See ADR-0011
	// later+ amendment for the design rationale (per-payment
	// proofs eliminate the need for any indexer to hold a view
	// key).
	//
	// Default piconero amount targets ~$0.25 USD at $320 XMR;
	// a chain-pinned amount overrides it.
	// Address defaults to the canonical treasury
	// (CANONICAL_TREASURY.xmr) so every instance routes XMR fees to
	// the canonical treasury out of the box; the chain-pinned
	// release op overrides it once broadcast (treasurySource.ts).
	// Set this to an explicit empty string to turn XMR fees OFF on
	// this instance, even when a release pins an address.
	MORPHIT_INDEXER_XMR_FEE_ADDRESS: z.string().default(CANONICAL_TREASURY.xmr),
	MORPHIT_INDEXER_XMR_FEE_PICONERO: z
		.string()
		.default('781250000')
		.refine((s) => /^\d+$/.test(s), 'piconero must be a non-negative integer string'),
	MORPHIT_INDEXER_XMR_EXPLORER_URLS: z
		.string()
		.default(
			// Two onion xmrblocks explorers first (over Tor), then one on I2P
			// (through i2pd), then the clearnet fallback: two txprove explorers,
			// the raw-tx moneroblocks.info and three public nodes. See config/xmrExplorers.ts and
			// docs/OPERATIONS.md §40.4.
			DEFAULT_XMR_EXPLORERS.join(',')
		)
		.refine(
			(s) => parseXmrExplorerList(s) !== null,
			'all XMR explorer URLs must be https:// (with an optional raw-tx+ / node+ prefix), or http:// to a .onion / .i2p service — cleartext over the open internet would leak the tx key'
		),

	// Haveno / Bisq pricenodes (`<base>/getAllMarketPrices`), over Tor: BTC and
	// XMR prices and the USD→fiat table are their consensus (price/pricenodes.ts).
	// Default: the five live ones (@morphit/operator-config, feeSources.ts). Set
	// empty for none (the clearnet price / FX sources then, where allowed).
	MORPHIT_INDEXER_PRICENODE_URLS: z
		.string()
		.default(DEFAULT_PRICENODES.join(','))
		.transform((s) =>
			s
				.split(',')
				.map((u) => u.trim().replace(/\/+$/, ''))
				.filter((u) => u.length > 0)
		)
		.refine(
			(list) => list.every((u) => isAcceptableSourceUrl(u)),
			'all pricenode URLs must be https://, or http:// to a .onion / .i2p service'
		),

	// quorum gates (BTC + XMR).  Minimum number of
	// explorers that must return a successful, agreeing response
	// before the fee verifier promotes a payment to `verified`.
	// Both default to TWO (resolveBtcQuorum / resolveXmrQuorum
	// below): one explorer's word — a compromised default or one an
	// operator added — must not be enough to mark a fee paid. Left
	// unset, the quorum is lowered to the number of configured
	// explorers when fewer are configured (with a boot line saying
	// so); set explicitly, it must be <= that number.
	MORPHIT_INDEXER_BTC_MIN_SUCCESSFUL_RESPONSES: z.coerce.number().int().positive().optional(),
	// v1.20.0: XMR defaults to TWO agreeing explorers — less trust in
	// any one of them. Left unset it resolves to min(2, number of configured
	// explorers) in resolveXmrQuorum below, so an instance whose own list has
	// a single explorer still boots (quorum 1, with a boot line saying why).
	MORPHIT_INDEXER_XMR_MIN_SUCCESSFUL_RESPONSES: z.coerce.number().int().positive().optional(),

	// ADR-0010 §3 low-balance auto-refill.
	// The relay's account name — used to exclude it from the
	// scanner's candidate list (the relay isn't a Morphit user,
	// and would in any case self-refund via recurrent_transfer).
	MORPHIT_INDEXER_RELAY_ACCOUNT: z.string().min(3).max(16).default('morphit-relay'),
	// Poll cadence — how often we scan for users below the threshold.
	// Default every hour (v1.24.10; was 6 hours): a new member chatting
	// through their first trade can spend their last BLURT within an hour,
	// and a top-up six hours later came after they had given up.
	MORPHIT_INDEXER_LOW_BALANCE_REFILL_INTERVAL_MS: z.coerce
		.number()
		.int()
		.positive()
		.default(60 * 60_000),
	// Balance below which we consider the user needs a dust top-up.
	// Default 1.5 BLURT (v1.24.10; was 0.5): a short chat message costs about
	// 0.2 BLURT, so 0.5 meant about two messages left — the top-up came only
	// once the member was already stuck. 1.5 is about seven messages.
	MORPHIT_INDEXER_LOW_BALANCE_THRESHOLD_BLURT: z.coerce.number().positive().default(1.5),
	// How recently must the user have had a Morphit op to count as
	// active? Default 7 days — a user who hasn't touched Morphit in
	// a week doesn't need a dust refill from us.
	MORPHIT_INDEXER_LOW_BALANCE_ACTIVITY_WINDOW_DAYS: z.coerce.number().int().positive().default(7),
	// Cooldown after a refill before we'll consider the same account
	// again. Default 3 days — stops a user who burns through dust
	// in a day from becoming a refill treadmill.
	MORPHIT_INDEXER_LOW_BALANCE_REFILL_COOLDOWN_DAYS: z.coerce.number().int().positive().default(3),
	// Amount per refill. Default 2 BLURT (v1.24.10; was 1): about ten short
	// chat messages, enough to finish a trade. The one-time starter balance
	// is 4 BLURT. At most once per account per cooldown.
	MORPHIT_INDEXER_LOW_BALANCE_REFILL_AMOUNT_BLURT: z.coerce.number().positive().default(2),
	// Max accounts to process per scan. Hard cap to bound RPC load
	// and damage if a bug sends refills to everyone. Default 50;
	// at hourly scans that's at most 1,200 balance checks a day, and each
	// account is refilled at most once per cooldown.
	MORPHIT_INDEXER_LOW_BALANCE_MAX_BATCH: z.coerce.number().int().positive().max(500).default(50),

	// ─── Operator-account balance monitoring ─────────────────────
	// Distinct from ADR-0010 §3 above, which refills USER accounts.
	// These fields alert the instance admin when the OPERATOR's own
	// service accounts (relay, fees) cross below thresholds, so
	// they can top up before the relay starves or notice if fees
	// are being swept unexpectedly.
	//
	// Defaults are 0 (= disabled) so an operator upgrading without
	// reading release notes gets no surprise alerts. Thresholds
	// must be set explicitly to opt in.
	MORPHIT_INDEXER_OPERATOR_BALANCE_INTERVAL_MS: z.coerce
		.number()
		.int()
		.positive()
		.default(15 * 60_000), // 15 min — operational urgency
	MORPHIT_INDEXER_OPERATOR_BALANCE_RELAY_THRESHOLD_BLURT: z.coerce
		.number()
		.nonnegative()
		.default(0),
	MORPHIT_INDEXER_OPERATOR_BALANCE_FEES_THRESHOLD_BLURT: z.coerce.number().nonnegative().default(0),
	MORPHIT_INDEXER_OPERATOR_BALANCE_FAILURE_ALERT_THRESHOLD: z.coerce
		.number()
		.int()
		.positive()
		.default(3),

	/** When a LOW_BALANCE alert fires on the relay account, the
	 *  scanner fetches this URL to check for anomalous signup
	 *  volume and attaches a kill-switch recommendation to the
	 *  alert if a drain looks likely. Typical colocated
	 *  deployment has this as http://127.0.0.1:8080/v1/health?verbose=1.
	 *  Leave empty to disable the anomaly probe entirely. */
	MORPHIT_INDEXER_RELAY_HEALTH_URL: z.string().default('http://127.0.0.1:8080/v1/health'),

	MORPHIT_INDEXER_VERBOSE_HEALTH: z
		.enum(['true', 'false', '1', '0'])
		.default('false')
		.transform((s) => s === 'true' || s === '1'),

	// ── Per-instance branding (Phase D) ──
	// All optional.  /v1/instance falls back to defaults when
	// any of these is unset, so an unbranded instance still
	// works.
	MORPHIT_INSTANCE_NAME: z.string().max(64).optional(),
	// The SITE's brand name (docs/BRANDING.md) — used here for RSS feed titles.
	// Accept any string (non-fatal, like the contact URL): an unusable name is
	// dropped by sanitizeBrandName below and the feeds say "Morphit".
	MORPHIT_INSTANCE_BRAND_NAME: z.string().optional(),
	MORPHIT_INSTANCE_TAGLINE: z.string().max(200).optional(),
	// v1.16.7 — accept ANY string here (non-fatal). A bad contact URL (e.g. a
	// bare email typed into `edit → branding`) must never fail config validation
	// and crash-loop the whole indexer. It's normalized/dropped below.
	MORPHIT_INSTANCE_CONTACT_URL: z.string().optional(),
	MORPHIT_INSTANCE_TOR_ADDRESS: z.string().max(80).optional(),
	// Optional: the Matrix homeserver the alert bot uses, IF one runs. The
	// clearnet-elimination gate checks it — a clearnet homeserver voids the
	// "zero clearnet" claim; unset means no bot (clean); .onion/.i2p is clean.
	MORPHIT_INSTANCE_MATRIX_HOMESERVER: z.string().max(255).optional(),
	MORPHIT_INSTANCE_LOKINET_ADDRESS: z.string().max(80).optional(),
	/** I2P long-form b32 address (`<52-char-base32>.b32.i2p`).  This
	 *  is the canonical, always-resolvable form.  Recommended for
	 *  every i2p-hosted instance — works on any i2p router with no
	 *  address-book setup. */
	MORPHIT_INSTANCE_I2P_B32_ADDRESS: z.string().max(80).optional(),
	/** I2P human-readable name (`something.i2p`).  Optional.  Only
	 *  resolves on routers whose address book has the mapping;
	 *  many operators publish both. */
	MORPHIT_INSTANCE_I2P_NAME_ADDRESS: z.string().max(80).optional(),
	/** Legacy single-field I2P (pre-2026-05).  If set and neither
	 *  _B32_ nor _NAME_ is set, the loader routes the value to
	 *  the appropriate new field based on the `.b32.i2p` suffix.
	 *  New deployments should use the explicit two-field form. */
	MORPHIT_INSTANCE_I2P_ADDRESS: z.string().max(80).optional(),
	MORPHIT_INSTANCE_NOSTR_PUBKEY: z.string().max(80).optional(),
	/** ENS .eth name (`something.eth`).  Optional. A registered Ethereum
	 *  name pointing at the instance (typically via contenthash → IPFS).
	 *  Advertised as a footer pill; not resolved server-side. */
	MORPHIT_INSTANCE_ENS_NAME: z.string().max(80).optional(),
	MORPHIT_INSTANCE_ORIGIN: z.string().url().optional(),
	/** Frontend chat-link external explorer URL templates.
	 *  When a counterparty sends a BTC or XMR txid in chat, the
	 *  frontend renders it as a clickable link substituting `{txid}`
	 *  into this template.  Operators can point these at their own
	 *  self-hosted explorers (or different third-party ones) to keep
	 *  user IPs off whichever third party the operator distrusts.
	 *
	 *  Validation: must be https://, must contain literal `{txid}`,
	 *  must parse as a URL after substitution (defense against URL-
	 *  injection via a hostile env-var write).  When unset, the
	 *  frontend falls back to its bundled defaults (mempool.space
	 *  and xmrchain.net). */
	MORPHIT_FRONTEND_BTC_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	MORPHIT_FRONTEND_XMR_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// BCH chat-link explorer URL.  Same shape
	// contract as BTC/XMR; when unset, frontend falls back to the
	// bundled blockchair.com/bitcoin-cash default.
	MORPHIT_FRONTEND_BCH_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// LTC chat-link explorer URL.  Same shape
	// contract as BTC/XMR/BCH; when unset, frontend falls back to
	// the bundled litecoinspace.org default.
	MORPHIT_FRONTEND_LTC_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// DASH chat-link explorer URL.  Same shape
	// contract as BTC/XMR/BCH/LTC; when unset, frontend falls
	// back to the bundled insight.dash.org default.
	MORPHIT_FRONTEND_DASH_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// DOGE chat-link explorer URL.  Same shape
	// contract as every single-network coin; when unset, frontend
	// falls back to the bundled blockchair.com/dogecoin default.
	MORPHIT_FRONTEND_DOGE_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// ZEC chat-link explorer URL override.
	// Single-network like the coins above.  When unset,
	// falls back to the bundled mainnet.zcashexplorer.app default.
	MORPHIT_FRONTEND_ZEC_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// ARRR (Pirate Chain) chat-link explorer URL
	// override.  Single-network like the coins above.
	// When unset, falls back to the bundled
	// explorer.piratechain.com default.
	MORPHIT_FRONTEND_ARRR_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// DCR (Decred) chat-link explorer URL
	// override.  Single-network like the coins above.
	// When unset, falls back to the bundled
	// dcrdata.decred.org default.
	MORPHIT_FRONTEND_DCR_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// SOL (Solana) chat-link explorer URL
	// override.  Single-network like all the other tradable
	// assets.  When unset, falls back to the bundled
	// explorer.solana.com default.
	MORPHIT_FRONTEND_SOL_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// ETH (Ethereum) chat-link explorer URL
	// override.  Single-network like all the other tradable
	// assets.  When unset, falls back to the bundled
	// eth.blockscout.com default.
	MORPHIT_FRONTEND_ETH_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// XRP (Ripple) chat-link explorer URL
	// override.  Single-network XRPL mainnet.  When unset,
	// falls back to the bundled livenet.xrpl.org default.
	MORPHIT_FRONTEND_XRP_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// eCash (ECX) chat-link explorer URL override.  Single-network.  When
	// unset, falls back to the bundled explorer.ecash.com default.
	MORPHIT_FRONTEND_ECX_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// HIVE chat-link explorer URL override.  Single-network.  When unset,
	// falls back to the bundled hivescan.info default.
	MORPHIT_FRONTEND_HIVE_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// STEEM chat-link explorer URL override.  Single-network.  When unset,
	// falls back to the bundled steemscan.com default.
	MORPHIT_FRONTEND_STEEM_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// BTS chat-link explorer URL override.  Single-network.  When unset,
	// falls back to the bundled www.bitshareschain.com default.
	MORPHIT_FRONTEND_BTS_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// USDT per-network chat-link explorer URLs.
	// DD-11 closure: these were missing since an earlier release so the
	// public-API per-network override never worked.  Frontend
	// defensive-fallback hid the breakage.  Each undefined →
	// frontend uses bundled default for that network.
	MORPHIT_FRONTEND_USDT_ERC20_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	MORPHIT_FRONTEND_USDT_TRC20_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	MORPHIT_FRONTEND_USDT_SPL_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	MORPHIT_FRONTEND_USDT_BEP20_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// USDC per-network chat-link explorer URLs.
	// DD-10 closure.  4 networks: erc20, spl, base, polygon.
	// BEP-20 intentionally not supported (ADR-0028 §1, Binance-Peg
	// + 18-decimal divergence).
	MORPHIT_FRONTEND_USDC_ERC20_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	MORPHIT_FRONTEND_USDC_SPL_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	MORPHIT_FRONTEND_USDC_BASE_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	MORPHIT_FRONTEND_USDC_POLYGON_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// DAI per-network chat-link explorer URLs.
	// 4 networks: ERC-20 (Ethereum), Polygon, Base, Arbitrum.
	// SPL/TRC-20/BEP-20 intentionally NOT supported per ADR-0029 §1
	// (no canonical Maker-issued DAI on those chains).
	MORPHIT_FRONTEND_DAI_ERC20_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	MORPHIT_FRONTEND_DAI_POLYGON_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	MORPHIT_FRONTEND_DAI_BASE_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	MORPHIT_FRONTEND_DAI_ARBITRUM_CHAT_LINK_URL: z
		.string()
		.max(512)
		.optional()
		.refine(
			(s) => s === undefined || isValidChatLinkTemplate(s),
			'must be https:// (or http:// to a Tor v3 .onion or .i2p host), contain {txid}, and parse as URL'
		),
	// Backlog item 5 — operator earnings pipeline.
	// Charset matches the operator-register handler's TAG_PATTERN
	// (a-z, 0-9, ., _, -; 1..64 chars).  Validated here so a
	// misconfigured operator-config fails to start the indexer
	// rather than silently shipping malformed tags in order ops.
	MORPHIT_INSTANCE_OPERATOR_TAG: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[a-z0-9._-]+$/, 'operator_tag must be [a-z0-9._-]+')
		.optional(),
	// SEO override knobs — task #4. Operators with non-default
	// homepages (curated communities, language-specific instances)
	// can swap the title/description/keywords without forking.
	MORPHIT_INSTANCE_SEO_TITLE: z.string().max(200).optional(),
	MORPHIT_INSTANCE_SEO_DESCRIPTION: z.string().max(500).optional(),
	MORPHIT_INSTANCE_SEO_KEYWORDS: z.string().max(500).optional(),
	// optional Twitter/X handle for twitter:site card
	// attribution.  Must start with `@`; max 16 chars (Twitter limit).
	// Operators without X presence leave unset.
	MORPHIT_INSTANCE_SEO_TWITTER_SITE: z
		.string()
		.regex(/^@[A-Za-z0-9_]{1,15}$/, '@handle, 1-15 alphanumeric+underscore chars')
		.optional()
});

/**
 * MORPHIT_INDEXER_HIDDEN_RPC_ENDPOINTS as the transport will dial them (v1.20.0).
 *
 * The hidden-network connectors now REFUSE an `https:` URL (S9): Tor and I2P
 * carry plain HTTP, the network itself encrypts and authenticates, and a
 * missing port has always meant 80. An operator who wrote
 * `https://<host>.onion` had a working node — dialled as plaintext HTTP to the
 * URL's port — that the refusal would silently drop from the pool. So it is
 * rewritten here to the `http://` URL that was always what went on the wire:
 * same host, same explicit port (WHATWG parsing already reads `:443` on an
 * https URL as "no port", i.e. 80, which is what was dialled), same path. Each
 * rewrite is reported through `warn` so the operator can fix the env file.
 * `http://` endpoints pass untouched. The host guard (.onion / .i2p only) runs
 * before this, in the schema.
 */
export function hiddenRpcEndpointsForDial(
	urls: readonly string[],
	warn: (message: string) => void
): string[] {
	return urls.map((raw) => {
		let u: URL;
		try {
			u = new URL(raw);
		} catch {
			return raw;
		}
		if (u.protocol !== 'https:') return raw;
		const dial = `http://${u.host}${u.pathname === '/' ? '' : u.pathname}${u.search}`;
		warn(
			`[config] MORPHIT_INDEXER_HIDDEN_RPC_ENDPOINTS '${raw}' rewritten to '${dial}': Tor/I2P carry plain HTTP (the network encrypts and authenticates) and the hidden transports refuse https:// — write it as http:// in the env file`
		);
		return dial;
	});
}

/** The default XMR fee-verification quorum (v1.20.0): two agreeing explorers. */
export const DEFAULT_XMR_MIN_SUCCESSFUL_RESPONSES = 2;

/** The default BTC fee-verification quorum: two agreeing explorers. */
export const DEFAULT_BTC_MIN_SUCCESSFUL_RESPONSES = 2;

/** How many BTC explorers must agree before a Bitcoin fee counts as paid —
 *  the same rule as resolveXmrQuorum. */
export function resolveBtcQuorum(
	explicit: number | undefined,
	explorerCount: number
): { value: number; note: string | null } {
	if (explicit !== undefined) return { value: explicit, note: null };
	if (explorerCount >= DEFAULT_BTC_MIN_SUCCESSFUL_RESPONSES) {
		return { value: DEFAULT_BTC_MIN_SUCCESSFUL_RESPONSES, note: null };
	}
	const value = Math.max(1, explorerCount);
	return {
		value,
		note:
			`[config] MORPHIT_INDEXER_BTC_MIN_SUCCESSFUL_RESPONSES: only ${explorerCount} BTC explorer operator(s) configured, ` +
			`so a Bitcoin fee is accepted on ${value} operator's word. Add an explorer run by someone else to ` +
			`MORPHIT_INDEXER_BTC_EXPLORER_URLS (the default list has ${DEFAULT_BTC_FEE_EXPLORERS.length}) to require two to agree.`
	};
}

/**
 * v1.20.0 — how many XMR explorers must agree before a Monero fee counts as
 * paid. An explicit MORPHIT_INDEXER_XMR_MIN_SUCCESSFUL_RESPONSES is used as
 * given (validated against the list length where the list is parsed). Unset,
 * it is DEFAULT_XMR_MIN_SUCCESSFUL_RESPONSES, lowered to the number of
 * explorers when the operator configured fewer — a quorum that can never be
 * met would stop every XMR fee from verifying — with a calm note saying so.
 */
export function resolveXmrQuorum(
	explicit: number | undefined,
	explorerCount: number
): { value: number; note: string | null } {
	if (explicit !== undefined) return { value: explicit, note: null };
	if (explorerCount >= DEFAULT_XMR_MIN_SUCCESSFUL_RESPONSES) {
		return { value: DEFAULT_XMR_MIN_SUCCESSFUL_RESPONSES, note: null };
	}
	const value = Math.max(1, explorerCount);
	return {
		value,
		note:
			`[config] MORPHIT_INDEXER_XMR_MIN_SUCCESSFUL_RESPONSES: only ${explorerCount} XMR explorer operator(s) configured, ` +
			`so a Monero fee is accepted on ${value} operator's word. Add an explorer run by someone else to ` +
			`MORPHIT_INDEXER_XMR_EXPLORER_URLS (the default list has ${DEFAULT_XMR_EXPLORERS.length}) to require two to agree.`
	};
}

export function loadConfig(): Config {
	const parsed = envSchema.safeParse(process.env);
	if (!parsed.success) {
		const issues = parsed.error.issues
			.map((i) => `  - ${i.path.join('.')}: ${i.message}`)
			.join('\n');
		throw new Error(`config validation failed:\n${issues}`);
	}
	const e = parsed.data;
	return {
		databaseUrl: e.MORPHIT_INDEXER_DATABASE_URL,
		databasePoolMax: e.MORPHIT_INDEXER_DB_POOL_MAX,
		chainId: e.MORPHIT_INDEXER_CHAIN_ID,
		blurtRpcEndpoints: e.MORPHIT_INDEXER_RPC_ENDPOINTS,
		hiddenRpcEndpoints: hiddenRpcEndpointsForDial(e.MORPHIT_INDEXER_HIDDEN_RPC_ENDPOINTS, (m) =>
			// eslint-disable-next-line no-console
			console.warn(m)
		),
		localRpcEndpoints: e.MORPHIT_INDEXER_LOCAL_RPC_ENDPOINTS,
		localRpcAutodetect: e.MORPHIT_INDEXER_LOCAL_RPC_AUTODETECT,
		startBlock: e.MORPHIT_INDEXER_START_BLOCK,
		blockIntervalMs: e.MORPHIT_INDEXER_BLOCK_INTERVAL_MS,
		backfillConcurrency: e.MORPHIT_INDEXER_BACKFILL_CONCURRENCY,
		backfillMode: e.MORPHIT_INDEXER_BACKFILL_MODE,
		backfillMaxBufferMb: e.MORPHIT_INDEXER_BACKFILL_MAX_BUFFER_MB,
		backfillMemFraction: e.MORPHIT_INDEXER_BACKFILL_MEM_FRACTION,
		backfillHedgeFactor: e.MORPHIT_INDEXER_BACKFILL_HEDGE_FACTOR,
		errorBackoffMs: e.MORPHIT_INDEXER_ERROR_BACKOFF_MS,
		fastPathIntervalMs: e.MORPHIT_INDEXER_FASTPATH_INTERVAL_MS,
		staleLagThreshold: e.MORPHIT_INDEXER_STALE_LAG_THRESHOLD,

		listenHost: e.MORPHIT_INDEXER_LISTEN_HOST,
		listenPort: e.MORPHIT_INDEXER_LISTEN_PORT,
		publicOrigin: e.MORPHIT_INDEXER_PUBLIC_ORIGIN,
		trustedProxyCidrs: e.MORPHIT_INDEXER_TRUSTED_PROXY_CIDRS,
		listRatePerMin: e.MORPHIT_INDEXER_LIST_RATE_PER_MIN,
		resourceRatePerMin: e.MORPHIT_INDEXER_RESOURCE_RATE_PER_MIN,
		maxRequestBodyBytes: e.MORPHIT_INDEXER_MAX_BODY_BYTES,
		maxBroadcastBodyBytes: e.MORPHIT_INDEXER_MAX_BROADCAST_BODY_BYTES,
		maxFederationBodyBytes: e.MORPHIT_INDEXER_MAX_FEDERATION_BODY_BYTES,

		officialPostingPubkey: e.MORPHIT_INDEXER_OFFICIAL_POSTING_PUBKEY,
		officialAccountName: e.MORPHIT_INDEXER_OFFICIAL_ACCOUNT_NAME,
		// B3 fix — per-instance operator account.  Falls back to
		// officialAccountName for back-compat with the canonical
		// deployment that has no need to distinguish them.
		operatorAccountName:
			e.MORPHIT_INDEXER_OPERATOR_ACCOUNT_NAME.length > 0
				? e.MORPHIT_INDEXER_OPERATOR_ACCOUNT_NAME
				: e.MORPHIT_INDEXER_OFFICIAL_ACCOUNT_NAME,

		feeRecipient: resolveFeeRecipient(e.MORPHIT_INDEXER_FEE_RECIPIENT).recipient,
		feeBaseBlurt: e.MORPHIT_INDEXER_FEE_BASE_BLURT,
		disabledAssets: e.MORPHIT_INDEXER_DISABLED_ASSETS,
		disabledPaymentMethods: e.MORPHIT_INDEXER_DISABLED_PAYMENT_METHODS,
		operatorMatrixRoom: e.MORPHIT_INDEXER_OPERATOR_MATRIX_ROOM,
		mcpAdvertise: e.MORPHIT_MCP_ADVERTISE,
		feeTolerance: e.MORPHIT_INDEXER_FEE_TOLERANCE,
		accountCreationFeeBlurtFallback: e.MORPHIT_INDEXER_ACCOUNT_CREATION_FEE_BLURT,
		attestationPhase: e.MORPHIT_INDEXER_ATTESTATION_PHASE,
		priceFeedEnabled: e.MORPHIT_INDEXER_PRICE_FEED_ENABLED,
		priceFeedStaticFloor: e.MORPHIT_INDEXER_PRICE_FEED_STATIC_FLOOR,
		priceRefreshIntervalMs: e.MORPHIT_INDEXER_PRICE_REFRESH_INTERVAL_MS,
		coingeckoBaseUrl: e.MORPHIT_INDEXER_COINGECKO_BASE_URL,
		coingeckoApiKey: e.MORPHIT_INDEXER_COINGECKO_API_KEY,
		coinpaprikaBaseUrl: e.MORPHIT_INDEXER_COINPAPRIKA_BASE_URL,
		krakenBaseUrl: e.MORPHIT_INDEXER_KRAKEN_BASE_URL,
		cryptocompareBaseUrl: e.MORPHIT_INDEXER_CRYPTOCOMPARE_BASE_URL,
		cryptocompareApiKey: e.MORPHIT_INDEXER_CRYPTOCOMPARE_API_KEY,
		binanceBaseUrl: e.MORPHIT_INDEXER_BINANCE_BASE_URL,
		coinbaseBaseUrl: e.MORPHIT_INDEXER_COINBASE_BASE_URL,
		okxBaseUrl: e.MORPHIT_INDEXER_OKX_BASE_URL,
		bybitBaseUrl: e.MORPHIT_INDEXER_BYBIT_BASE_URL,
		coinloreBaseUrl: e.MORPHIT_INDEXER_COINLORE_BASE_URL,
		coincapBaseUrl: e.MORPHIT_INDEXER_COINCAP_BASE_URL,
		coincapApiKey: e.MORPHIT_INDEXER_COINCAP_API_KEY,
		messariBaseUrl: e.MORPHIT_INDEXER_MESSARI_BASE_URL,
		messariApiKey: e.MORPHIT_INDEXER_MESSARI_API_KEY,
		blurtPriceFeedUrl: e.MORPHIT_INDEXER_BLURT_PRICE_FEED_URL,
		cexiusBaseUrl: e.MORPHIT_INDEXER_CEXIUS_BASE_URL,
		priceOutlierTolerance: e.MORPHIT_INDEXER_PRICE_OUTLIER_TOLERANCE,
		// USD→fiat FX feed
		fxFeedEnabled: e.MORPHIT_INDEXER_FX_FEED_ENABLED,
		fxRefreshIntervalMs: e.MORPHIT_INDEXER_FX_REFRESH_INTERVAL_MS,
		fxFetchTimeoutMs: e.MORPHIT_INDEXER_FX_FETCH_TIMEOUT_MS,
		fxFrankfurterBaseUrl: e.MORPHIT_INDEXER_FX_FRANKFURTER_BASE_URL,
		fxErApiBaseUrl: e.MORPHIT_INDEXER_FX_ER_API_BASE_URL,
		fxCurrencyApiBaseUrl: e.MORPHIT_INDEXER_FX_CURRENCY_API_BASE_URL,
		// morphit_native price feed
		priceFeedNativeEnabled: e.MORPHIT_INDEXER_PRICE_FEED_NATIVE_ENABLED,
		priceFeedStablecoinKeys: e.MORPHIT_INDEXER_PRICE_FEED_STABLECOIN_KEYS,
		priceFeedNativePlausibleMin: e.MORPHIT_INDEXER_PRICE_FEED_NATIVE_PLAUSIBLE_MIN,
		priceFeedNativePlausibleMax: e.MORPHIT_INDEXER_PRICE_FEED_NATIVE_PLAUSIBLE_MAX,
		priceFeedDenominationFiat: e.MORPHIT_INDEXER_PRICE_FEED_DENOMINATION_FIAT,
		priceFeedPeerMonitorEnabled: e.MORPHIT_INDEXER_PEER_PRICE_MONITOR_ENABLED,
		priceFeedPeerSampleIntervalMinutes: e.MORPHIT_INDEXER_PEER_PRICE_SAMPLE_INTERVAL_MINUTES,
		priceFeedBtcStaticFloor: e.MORPHIT_INDEXER_PRICE_FEED_BTC_STATIC_FLOOR,
		priceFeedXmrStaticFloor: e.MORPHIT_INDEXER_PRICE_FEED_XMR_STATIC_FLOOR,

		featureFeeBlurtPerHour: e.MORPHIT_INDEXER_FEATURE_FEE_BLURT_PER_HOUR,

		btcFeeAddress: e.MORPHIT_INDEXER_BTC_FEE_ADDRESS,
		btcFeeSatoshis: e.MORPHIT_INDEXER_BTC_FEE_SATOSHIS,
		btcExplorerUrls: (() => {
			const list = e.MORPHIT_INDEXER_BTC_EXPLORER_URLS.split(',')
				.map((s) => s.trim())
				.filter(Boolean);
			const explicit = e.MORPHIT_INDEXER_BTC_MIN_SUCCESSFUL_RESPONSES;
			const operators = explorerOperatorCount(list);
			if (explicit !== undefined && explicit > operators && list.length > 0) {
				throw new Error(
					`MORPHIT_INDEXER_BTC_MIN_SUCCESSFUL_RESPONSES=${explicit} ` +
						`exceeds the number of distinct BTC explorer operators configured (${operators}; ` +
						`two addresses of one operator count once). ` +
						`Quorum can never be met. Reduce the threshold or add explorers run by others.`
				);
			}
			return list;
		})(),
		btcMinSuccessfulResponses: (() => {
			const list = e.MORPHIT_INDEXER_BTC_EXPLORER_URLS.split(',')
				.map((s) => s.trim())
				.filter(Boolean);
			const q = resolveBtcQuorum(
				e.MORPHIT_INDEXER_BTC_MIN_SUCCESSFUL_RESPONSES,
				explorerOperatorCount(list)
			);
			if (q.note !== null && list.length > 0) console.warn(q.note);
			return q.value;
		})(),

		hivePaymentNodes: listOf(e.MORPHIT_INDEXER_HIVE_PAYMENT_NODES),
		steemPaymentNodes: listOf(e.MORPHIT_INDEXER_STEEM_PAYMENT_NODES),

		xmrFeeAddress: e.MORPHIT_INDEXER_XMR_FEE_ADDRESS,
		xmrFeePiconero: BigInt(e.MORPHIT_INDEXER_XMR_FEE_PICONERO),
		xmrExplorerUrls: (() => {
			const list = parseXmrExplorerList(e.MORPHIT_INDEXER_XMR_EXPLORER_URLS) ?? [];
			const explicit = e.MORPHIT_INDEXER_XMR_MIN_SUCCESSFUL_RESPONSES;
			const operators = explorerOperatorCount(list);
			if (explicit !== undefined && explicit > operators && list.length > 0) {
				throw new Error(
					`MORPHIT_INDEXER_XMR_MIN_SUCCESSFUL_RESPONSES=${explicit} ` +
						`exceeds the number of distinct XMR explorer operators configured (${operators}; ` +
						`two addresses of one operator count once). ` +
						`Quorum can never be met. Reduce the threshold or add explorers run by others.`
				);
			}
			return list;
		})(),
		xmrMinSuccessfulResponses: (() => {
			const list = parseXmrExplorerList(e.MORPHIT_INDEXER_XMR_EXPLORER_URLS) ?? [];
			const q = resolveXmrQuorum(
				e.MORPHIT_INDEXER_XMR_MIN_SUCCESSFUL_RESPONSES,
				explorerOperatorCount(list)
			);
			if (q.note !== null) console.warn(q.note);
			return q.value;
		})(),
		pricenodeUrls: e.MORPHIT_INDEXER_PRICENODE_URLS,
		hiddenProxies: hiddenServiceProxyConfigFromEnv(process.env),

		lowBalanceRefillIntervalMs: e.MORPHIT_INDEXER_LOW_BALANCE_REFILL_INTERVAL_MS,
		lowBalanceThresholdBlurt: e.MORPHIT_INDEXER_LOW_BALANCE_THRESHOLD_BLURT,
		lowBalanceActivityWindowDays: e.MORPHIT_INDEXER_LOW_BALANCE_ACTIVITY_WINDOW_DAYS,
		lowBalanceRefillCooldownDays: e.MORPHIT_INDEXER_LOW_BALANCE_REFILL_COOLDOWN_DAYS,
		lowBalanceRefillAmountBlurt: e.MORPHIT_INDEXER_LOW_BALANCE_REFILL_AMOUNT_BLURT,
		lowBalanceMaxBatch: e.MORPHIT_INDEXER_LOW_BALANCE_MAX_BATCH,

		relayAccount: e.MORPHIT_INDEXER_RELAY_ACCOUNT,

		operatorBalanceIntervalMs: e.MORPHIT_INDEXER_OPERATOR_BALANCE_INTERVAL_MS,
		operatorBalanceRelayThresholdBlurt: e.MORPHIT_INDEXER_OPERATOR_BALANCE_RELAY_THRESHOLD_BLURT,
		operatorBalanceFeesThresholdBlurt: e.MORPHIT_INDEXER_OPERATOR_BALANCE_FEES_THRESHOLD_BLURT,
		operatorBalanceFailureAlertThreshold:
			e.MORPHIT_INDEXER_OPERATOR_BALANCE_FAILURE_ALERT_THRESHOLD,
		relayHealthUrl: e.MORPHIT_INDEXER_RELAY_HEALTH_URL,

		verboseHealth: e.MORPHIT_INDEXER_VERBOSE_HEALTH,
		instanceName: e.MORPHIT_INSTANCE_NAME,
		instanceBrandName: sanitizeBrandName(e.MORPHIT_INSTANCE_BRAND_NAME) ?? undefined,
		instanceTagline: e.MORPHIT_INSTANCE_TAGLINE,
		instanceContactUrl: (() => {
			const norm = normalizeContactUrl(e.MORPHIT_INSTANCE_CONTACT_URL);
			const raw = (e.MORPHIT_INSTANCE_CONTACT_URL ?? '').trim();
			if (raw !== '' && norm !== raw) {
				// eslint-disable-next-line no-console
				console.warn(
					norm
						? `[config] MORPHIT_INSTANCE_CONTACT_URL '${raw}' repaired to '${norm}' (a contact URL needs a scheme, e.g. mailto:)`
						: `[config] MORPHIT_INSTANCE_CONTACT_URL '${raw}' is not a valid contact URL — ignoring it (the instance runs fine without a contact link)`
				);
			}
			return norm;
		})(),
		instanceTorAddress: e.MORPHIT_INSTANCE_TOR_ADDRESS,
		instanceMatrixHomeserver: e.MORPHIT_INSTANCE_MATRIX_HOMESERVER,
		instanceLokinetAddress: e.MORPHIT_INSTANCE_LOKINET_ADDRESS,
		// I2P: support new (B32 + NAME) and legacy (single ADDRESS).
		// If both new fields are set, use them as-is.  If only the
		// legacy field is set, route by suffix:
		//   - `.b32.i2p` → instanceI2pB32Address
		//   - anything else `.i2p` → instanceI2pNameAddress
		// This preserves backwards-compat for operators who haven't
		// migrated their env files yet, while letting new operators
		// publish both forms.
		instanceI2pB32Address: ((): string | undefined => {
			if (e.MORPHIT_INSTANCE_I2P_B32_ADDRESS) {
				return e.MORPHIT_INSTANCE_I2P_B32_ADDRESS;
			}
			const legacy = e.MORPHIT_INSTANCE_I2P_ADDRESS;
			if (legacy && legacy.toLowerCase().endsWith('.b32.i2p')) {
				return legacy;
			}
			return undefined;
		})(),
		instanceI2pNameAddress: ((): string | undefined => {
			if (e.MORPHIT_INSTANCE_I2P_NAME_ADDRESS) {
				return e.MORPHIT_INSTANCE_I2P_NAME_ADDRESS;
			}
			const legacy = e.MORPHIT_INSTANCE_I2P_ADDRESS;
			if (
				legacy &&
				!legacy.toLowerCase().endsWith('.b32.i2p') &&
				legacy.toLowerCase().endsWith('.i2p')
			) {
				return legacy;
			}
			return undefined;
		})(),
		instanceNostrPubkey: e.MORPHIT_INSTANCE_NOSTR_PUBKEY,
		instanceEnsName: e.MORPHIT_INSTANCE_ENS_NAME,
		instanceOrigin: e.MORPHIT_INSTANCE_ORIGIN,
		instanceOperatorTag: e.MORPHIT_INSTANCE_OPERATOR_TAG,
		instanceSeoTitle: e.MORPHIT_INSTANCE_SEO_TITLE,
		instanceSeoDescription: e.MORPHIT_INSTANCE_SEO_DESCRIPTION,
		instanceSeoKeywords: e.MORPHIT_INSTANCE_SEO_KEYWORDS,
		instanceSeoTwitterSite: e.MORPHIT_INSTANCE_SEO_TWITTER_SITE,
		frontendBtcChatLinkUrl: e.MORPHIT_FRONTEND_BTC_CHAT_LINK_URL,
		frontendXmrChatLinkUrl: e.MORPHIT_FRONTEND_XMR_CHAT_LINK_URL,
		frontendBchChatLinkUrl: e.MORPHIT_FRONTEND_BCH_CHAT_LINK_URL,
		frontendLtcChatLinkUrl: e.MORPHIT_FRONTEND_LTC_CHAT_LINK_URL,
		frontendDashChatLinkUrl: e.MORPHIT_FRONTEND_DASH_CHAT_LINK_URL,
		frontendDogeChatLinkUrl: e.MORPHIT_FRONTEND_DOGE_CHAT_LINK_URL,
		frontendZecChatLinkUrl: e.MORPHIT_FRONTEND_ZEC_CHAT_LINK_URL,
		frontendArrrChatLinkUrl: e.MORPHIT_FRONTEND_ARRR_CHAT_LINK_URL,
		frontendDcrChatLinkUrl: e.MORPHIT_FRONTEND_DCR_CHAT_LINK_URL,
		frontendSolChatLinkUrl: e.MORPHIT_FRONTEND_SOL_CHAT_LINK_URL,
		frontendEthChatLinkUrl: e.MORPHIT_FRONTEND_ETH_CHAT_LINK_URL,
		frontendXrpChatLinkUrl: e.MORPHIT_FRONTEND_XRP_CHAT_LINK_URL,
		frontendEcxChatLinkUrl: e.MORPHIT_FRONTEND_ECX_CHAT_LINK_URL,
		frontendHiveChatLinkUrl: e.MORPHIT_FRONTEND_HIVE_CHAT_LINK_URL,
		frontendSteemChatLinkUrl: e.MORPHIT_FRONTEND_STEEM_CHAT_LINK_URL,
		frontendBtsChatLinkUrl: e.MORPHIT_FRONTEND_BTS_CHAT_LINK_URL,
		// multi-network USDT + USDC chat-link
		// overrides.  Independent fields per (asset, network) since
		// the underlying explorers vary per chain and an operator's
		// trust-posture can differ per chain too.
		frontendUsdtErc20ChatLinkUrl: e.MORPHIT_FRONTEND_USDT_ERC20_CHAT_LINK_URL,
		frontendUsdtTrc20ChatLinkUrl: e.MORPHIT_FRONTEND_USDT_TRC20_CHAT_LINK_URL,
		frontendUsdtSplChatLinkUrl: e.MORPHIT_FRONTEND_USDT_SPL_CHAT_LINK_URL,
		frontendUsdtBep20ChatLinkUrl: e.MORPHIT_FRONTEND_USDT_BEP20_CHAT_LINK_URL,
		frontendUsdcErc20ChatLinkUrl: e.MORPHIT_FRONTEND_USDC_ERC20_CHAT_LINK_URL,
		frontendUsdcSplChatLinkUrl: e.MORPHIT_FRONTEND_USDC_SPL_CHAT_LINK_URL,
		frontendUsdcBaseChatLinkUrl: e.MORPHIT_FRONTEND_USDC_BASE_CHAT_LINK_URL,
		frontendUsdcPolygonChatLinkUrl: e.MORPHIT_FRONTEND_USDC_POLYGON_CHAT_LINK_URL,
		// DAI per-network env vars.
		frontendDaiErc20ChatLinkUrl: e.MORPHIT_FRONTEND_DAI_ERC20_CHAT_LINK_URL,
		frontendDaiPolygonChatLinkUrl: e.MORPHIT_FRONTEND_DAI_POLYGON_CHAT_LINK_URL,
		frontendDaiBaseChatLinkUrl: e.MORPHIT_FRONTEND_DAI_BASE_CHAT_LINK_URL,
		frontendDaiArbitrumChatLinkUrl: e.MORPHIT_FRONTEND_DAI_ARBITRUM_CHAT_LINK_URL
	};
}
