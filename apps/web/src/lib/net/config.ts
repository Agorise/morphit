/**
 * Morphit — network configuration.
 *
 * Single source of truth for environment-specific constants: Blurt account
 * names, the canonical Morphit posting pubkey for release-op verification,
 * relay origin, op namespaces. Everything in here is known
 * to the code by import, never hardcoded elsewhere.
 *
 * As of Phase 3a kickoff (2026-04-18), `MORPHIT_ACCOUNT` and
 * `MORPHIT_RELAY_ACCOUNT` are no longer placeholders — both are registered
 * on Blurt mainnet.
 */

export const NETWORK = 'blurt-mainnet';

/** Morphit's own account on Blurt — used for on-chain announcements
 *  (release-discovery ops, authoritative endpoint list, etc.). Writes
 *  from this account are signed by the project operator only.
 *
 *  Registered 2026-04-18. */
export const MORPHIT_ACCOUNT = 'morphit';

/** The posting relay's own account. It pays the small Blurt network
 *  fee (an operation flat fee + a bandwidth fee, deducted from LIQUID
 *  BLURT — NOT mana; mana on Blurt is only voting power) on behalf of
 *  new users during account creation, and broadcasts signed ops they
 *  hand it. It never holds user private keys.
 *
 *  Registered 2026-04-18. */
export const MORPHIT_RELAY_ACCOUNT = 'morphit-relay';

/**
 * Posting public key of the canonical `@morphit` Blurt account.
 *
 * The browser's release check ($net/releaseFetch) accepts a
 * `morphit_release_v1` op only when the transaction that carries it, read
 * from the block that holds it, has a signature that recovers to this key.
 * Whoever serves a made-up op cannot produce that signature, so the op is
 * refused and its contents (release hashes, treasury addresses) are never
 * used.
 *
 * Source of truth: blocks.blurtwallet.com/#/@morphit. If @morphit ever
 * rotates this key, releases signed by the new key show as a trust-anchor
 * mismatch in clients that still pin the old one, until a release that pins
 * the new key ships.
 *
 * This value is NON-SENSITIVE — posting pubkeys are public by design,
 * visible on every op the account has ever signed.
 */
export const MORPHIT_OFFICIAL_POSTING_PUBKEY =
	'BLT6CVC6C3PgmMe5xDtxFXJvGHaLnUTtcsK1ghHomDqLPWW7yeMp9';

/**
 * Base location of Morphit's posting relay service.
 *
 * The relay is a small service on the operator's VPS that pays
 * the Blurt account-creation fee (in BLURT) for new users on their
 * behalf, without ever holding user private keys (see docs/adr/0006-security-posture-phase3a.md).
 *
 * Default is a same-origin relative path ('/relay') assuming
 * the colocated topology documented in OPERATIONS.md §14: nginx
 * on the public hostname reverse-proxies `/relay/*` to the
 * relay bound to loopback. In that topology the relay needs NO
 * DNS record of its own and the frontend's Origin header
 * automatically matches the public hostname — making
 * MORPHIT_RELAY_ALLOWED_ORIGINS setup trivial.
 *
 * Operators running a split topology (relay on a distinct
 * subdomain like `relay.example.com`) can override to an
 * absolute URL. Both forms are supported — resolveOrigin()
 * normalizes them into a full URL at fetch time.
 *
 * If set to an absolute URL, it must be included in the
 * frontend's CSP `connect-src` directive. Same-origin
 * relative paths are covered by `'self'` automatically.
 */
export const MORPHIT_RELAY_ORIGIN = '/relay';

/**
 * Base location for the Morphit indexer — the read-only HTTP
 * API that exposes queryable state derived from on-chain
 * `morphit_*` ops (orderbook, profiles, feedback, release
 * discovery, chat ciphertext). See docs/adr/0008-phase3b-indexer-architecture.md and
 * ADR-0008.
 *
 * The indexer is public-read, no authentication; every response
 * includes `Cache-Control: max-age=3` which matches the
 * indexer's chain-polling cadence.
 *
 * This is a BUILD-TIME constant (the bundle reads no runtime
 * env — vite bakes only `__MORPHIT_VERSION__`). As shipped it is
 * the empty string = same origin, which is correct for the
 * colocated single-host topology where one reverse proxy serves
 * the SPA and proxies `/v1/*` and `/rss/*` to the loopback-bound
 * indexer (see docs/RUN-A-MORPHIT-NODE.md §5).
 *
 * Operators running a split topology (indexer on its own
 * subdomain like `indexer.example.com`) set this to that
 * absolute URL and rebuild, and must add the origin to the
 * frontend CSP `connect-src` (see ops/nginx/web.conf).
 *
 * IMPORTANT — only the *origin* (scheme + host + port) of this
 * value is ever used. Every consumer composes requests as
 * `new URL('/v1/...', resolveOrigin(MORPHIT_INDEXER_ORIGIN))`,
 * and a root-absolute first arg discards any path on the base.
 * A stray path here (e.g. the old '/api/indexer') is therefore
 * silently dropped — but it WAS a trap for SSE/RSS/view builders
 * that string-concatenated the origin (those now use new URL
 * too). Do not reintroduce a path: keep this '' or a bare
 * absolute URL with no path.
 */
export const MORPHIT_INDEXER_ORIGIN = '';

/**
 * Resolve a configured origin (which may be a relative path or
 * an absolute URL) into an absolute URL suitable for fetch()
 * or `new URL(path, base)`.
 *
 * - Absolute URLs (`https://...`, `http://...`) return unchanged.
 * - Anything else is treated as a path on the current page's
 *   origin, resolved against `window.location.origin`.
 *
 * Must be called at fetch time, not at module load. If called
 * during prerender/SSR with a relative origin, `window` is
 * undefined and this function throws a clear error rather than
 * producing a broken URL silently.
 */
export function resolveOrigin(originOrPath: string): string {
	if (/^https?:\/\//i.test(originOrPath)) {
		return originOrPath;
	}
	if (typeof window === 'undefined') {
		throw new Error(
			`resolveOrigin(${JSON.stringify(originOrPath)}) called without window — ` +
				'relative origins can only be resolved in the browser. ' +
				'Move this call into an event handler, onMount, or similar.'
		);
	}
	// Empty string = same origin. Return the BARE origin with NO trailing
	// slash, so BOTH composition styles produce a single-slash URL:
	//   • `new URL('/v1/…', here)`        → https://host/v1/…   (documented)
	//   • `${here}/v1/…`  (string concat) → https://host/v1/…   (was the trap)
	// Previously this fell through to `${origin}${'/'}` = "https://host/",
	// and a string-concatenating consumer then produced "https://host//v1/…"
	// — a DOUBLE slash that a reverse proxy with `merge_slashes off`
	// (e.g. BunkerWeb) 404s, which made valid indexer reads (account-keys
	// existence check) read as "invalid". root-cause fix.
	if (originOrPath === '') {
		return window.location.origin;
	}
	// Window exists. Normalize the path so e.g. both '/relay' and
	// 'relay' work, and so we don't double-slash when appending.
	const path = originOrPath.startsWith('/') ? originOrPath : `/${originOrPath}`;
	return `${window.location.origin}${path}`;
}

/** localStorage key that once held a user-edited endpoint list. Nothing reads
 *  it any more (the custom-endpoint setting was removed); the name is kept so
 *  the storage classification still covers a value an older build left. */
export const ENDPOINTS_STORAGE_KEY = 'morphit.rpcEndpoints';

/** Morphit-specific `custom_json` op ids, all versioned with a `_vN`
 *  suffix so indexers can evolve schemas without breaking old payloads. */
export const OP_IDS = {
	profile: 'morphit_profile_v1',
	order: 'morphit_order_v1',
	orderReplace: 'morphit_order_replace_v1',
	orderCancel: 'morphit_order_cancel_v1',
	orderComplete: 'morphit_order_complete_v1',
	/** The owner takes his order off the public orderbook while he trades on
	 *  it, or puts it back (v1.24.18). */
	orderInTrade: 'morphit_order_in_trade_v1',
	feedback: 'morphit_feedback_v1',
	feedbackResponse: 'morphit_feedback_response_v1',
	chatMessage: 'morphit_chat_v1',
	chatIdentity: 'morphit_chat_identity_v1',
	chatRead: 'morphit_chat_read_v1',
	chatFolders: 'morphit_chat_folders_v1',
	settings: 'morphit_settings_v1',
	releaseDiscovery: 'morphit_release_v1',
	rpcDirectory: 'morphit_rpc_v1',
	feeAttest: 'morphit_fee_attest_v1',
	featureBid: 'morphit_feature_bid_v1',
	operatorRegister: 'morphit_operator_register_v1',
	block: 'morphit_block_v1',
	/** Operator-instance block.  Item 3 — the operator account
	 *  signs this op to mark a user as blocked on this instance.
	 *  The blocked user's listings are filtered out of the
	 *  operator's orderbook view; the user can still operate
	 *  unaffected on other instances.  See ADR-0018. */
	operatorBlock: 'morphit_operator_block_v1',
	/** Operator-instance payment-method addition.  ADR-0021 —
	 *  operators broadcast region-specific payment methods that
	 *  augment (but cannot override or remove) the canonical
	 *  registry.  Keys are stored on chain in the order's
	 *  `payment_methods` array prefixed `@instance:` so cross-
	 *  instance filtering can detect them. */
	operatorPaymentMethod: 'morphit_payment_method_addition_v1',
	strangerFee: 'morphit_stranger_fee_v1'
} as const;

export type MorphitOpId = (typeof OP_IDS)[keyof typeof OP_IDS];

/** Which library performs the secp256k1 ECDSA when signing Blurt
 *  transactions.
 *
 *  - `'dblurt'` (default): @beblurt/dblurt's own signer.  dblurt 0.17
 *    itself signs with @noble/secp256k1 (RFC 6979 with extra entropy,
 *    canonical-signature loop); `elliptic` is not in the dependency tree.
 *  - `'noble'`: Morphit's direct @noble/secp256k1 signer over the same
 *    digest (nobleSigner.ts; already this app's keygen library).  Proven
 *    equivalent for chain acceptance — the chain verifies by public-key
 *    recovery, and these signatures recover to the correct key under
 *    dblurt's own verifier (scripts/blurt-noble-signer-recovery-proof.ts:
 *    300/300).  See ADR-0046.
 *
 *  Both use the same curve library, so the choice is about which code path
 *  emits the signature, not about a vulnerable dependency.  Both reuse
 *  dblurt's serializer + chain-id binding to compute the digest. */
export const SIGNER_BACKEND: 'dblurt' | 'noble' = 'dblurt';
