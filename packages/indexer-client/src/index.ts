import type { AssetTicker, NativeCoinTicker, SameTickerSet } from '@morphit/asset-registry';
/**
 * @morphit/indexer-client — shared types for the indexer HTTP API.
 *
 * Both the indexer itself (to validate its own response shapes) and
 * the frontend (to type its fetch wrappers) import from this package.
 * Keeping the types in one place means a mismatch fails type-check
 * before it fails at runtime.
 *
 * This module exports types only — no runtime code. Do not add
 * helpers here; they belong in the consuming app.
 */

// ─── Health ────────────────────────────────────────────────────────

/** GET /v1/health. The public body carries the chain position and coarse
 *  booleans only; `version`, `uptime_sec`, the RPC counts and host figures are
 *  added for a LOCAL caller (X-Morphit-Local-Health: 1, stripped at every
 *  public edge), so they are optional here. */
export interface HealthResponse {
	readonly status: 'ok' | 'degraded';
	readonly version?: string;
	readonly uptime_sec?: number;
	readonly chain_head_block: number;
	readonly indexed_block: number;
	readonly lag_blocks: number;
	/** Human-readable context for `lag_blocks` (normal range +
	 *  seconds-behind at Blurt's 3s block time). Optional: indexers
	 *  older than v1.0.0-beta.14 don't send it. */
	readonly lag_blocks_note?: string;
	readonly stale: boolean;
	/** Catch-up progress for the UI while a fresh node replays the chain.
	 *  Optional: indexers older than v1.13.3 don't send it. `behind` is false
	 *  once synced; `eta_utc` is null until there's enough signal to estimate.
	 *  `blocks_per_sec` (the host's rate) is sent to a local caller only. */
	readonly sync?: {
		readonly behind: boolean;
		readonly pct_complete: number | null;
		readonly blocks_per_sec?: number;
		readonly eta_seconds: number | null;
		readonly eta_utc: string | null;
	};
	/** At least one Blurt RPC endpoint is answering. */
	readonly rpc_ok?: boolean;
}

// ─── Listing fee ───────────────────────────────────────────────────

/** Quote for the current listing fee. Returned by /v1/listing-fee.
 *  Frontend consumes this on the compose-order page to show the
 *  user the BLURT amount the indexer expects.
 *
 *  Fees are BLURT-native: `base_fee_blurt` is the tier-1 amount.
 *  Sybil-tier escalation (1×, 1×, 1×, 1.25×, ... compounding past
 *  10) is applied client-side from the user's recent-order count;
 *  the indexer verifies the same multiplier when the order op
 *  arrives.
 *
 *  Optional fields `base_fee_fiat`, `blurt_price_fiat`, and
 *  `denomination_fiat` are present iff the operator has enabled the
 *  BLURT/fiat price feed AND a live (non-stale) value is available.
 *  Used by the UI for ambient "(~$0.12)" subtext alongside BLURT
 *  amounts.  Frontends that don't see these fields just show BLURT
 *  only.
 *
 *  The `denomination_fiat` field tells the frontend which fiat the
 *  numeric values are in — operator-configured (USD, EUR, GBP, JPY,
 *  BRL, CNY, INR, RUB, AED, XDR, XAU, etc.).  Default USD.  See
 *  ADR-0040 for the design.
 *
 *  rename: older these were `base_fee_usd` and
 *  `blurt_price_usd`.  Renamed denomination-agnostic. */
export interface ListingFeeResponse {
	readonly base_fee_blurt: number;
	/** Per-hour BLURT cost for boosting an order to the featured
	 *  orderbook. */
	readonly feature_fee_blurt_per_hour: number;
	readonly quote_ttl_seconds: number;
	readonly base_fee_fiat?: number;
	readonly blurt_price_fiat?: number;
	readonly denomination_fiat?: string;
	/** (v1.24.11) Where `blurt_price_fiat` came from: `cexius` (the median of
	 *  Cexius's BLURT/USDT trades of the last 24 hours), `blurt_price_feed`
	 *  (api.blurt.blog), `federated`, `morphit_native`, … Present with it. */
	readonly blurt_price_source?: string;
	/** (v1.24.11) Each primary BLURT source's last reading: `used` (the
	 *  price), `standby`, `frozen` (left out: unchanged for six hours while
	 *  another source moved), `far_apart`, `down`. */
	readonly blurt_price_readings?: ReadonlyArray<{
		readonly source: string;
		readonly price: number | null;
		readonly status: 'used' | 'standby' | 'frozen' | 'far_apart' | 'down';
	}>;
	/** Model A: true when `base_fee_blurt` is the live
	 *  USD-tracked amount (canonical LISTING_FEE_USD.blurt re-priced at
	 *  the current rate), false/absent when it's the pinned fallback
	 *  (price feed off/stale, or a non-USD denomination). */
	readonly base_fee_blurt_live?: boolean;
	/** Model A: live BTC fee amount the UI should quote — the
	 *  canonical USD target (LISTING_FEE_USD.btc ≈ $0.25) converted at
	 *  the current BTC/USD rate.  Present iff USD-denominated, the BTC
	 *  price feed is live, and the operator accepts BTC for fees.  The
	 *  verifier still enforces the chain-pinned amount ±
	 *  FEE_PRICE_TOLERANCE (authoritative + deterministic). */
	readonly btc_fee_satoshis?: number;
	/** USD value of `btc_fee_satoshis` (≈ operator target, constant as
	 *  BTC moves). */
	readonly btc_fee_fiat?: number;
	/** Live BTC/USD price used for the BTC fee scaling. */
	readonly btc_price_fiat?: number;
	/** True alongside the BTC live-amount fields. */
	readonly btc_fee_live?: boolean;
	/** Model A: live XMR fee amount as a piconero decimal string
	 *  (matches /v1/release's representation). Same gating + semantics
	 *  as the BTC fields. */
	readonly xmr_fee_piconero?: string;
	/** USD value of `xmr_fee_piconero`. */
	readonly xmr_fee_fiat?: number;
	/** Live XMR/USD price used for the XMR fee scaling. */
	readonly xmr_price_fiat?: number;
	/** True alongside the XMR live-amount fields. */
	readonly xmr_fee_live?: boolean;
	/** defense H — NOT-AN-ORACLE warning string.  Present
	 *  alongside the `_fiat` fields.  Downstream protocols using
	 *  these numbers as oracle input do so against this explicit
	 *  recommendation.  See ADR-0039. */
	readonly price_warning?: string;
	/** v1.23.2: USD per 1 coin for every coin but BLURT, BTC, XMR and ECX
	 *  (that is ETH, LTC, BCH, DASH, DOGE, ZEC, ARRR, DCR, SOL, XRP, HIVE,
	 *  STEEM, BTS, USDT, USDC and DAI) this instance has a fresh price for — always USD,
	 *  whatever `denomination_fiat` says. Display only. Absent when none is
	 *  fresh. */
	readonly asset_prices_usd?: Readonly<Record<string, number>>;
}

// ─── Order view counts ─────────────────────────────────────────────

/** GET /v1/orders/:account/:permlink/views response.  The counter is
 *  public and unauthenticated (the web app displays it only to the
 *  order's author); it carries the count and nothing else — no viewer
 *  and no time of any view.  See apps/indexer/src/api/orderViewsLogic.ts. */
export interface OrderViewsResponse {
	readonly count: number;
}

/** POST /v1/orders/:account/:permlink/view response.  Returns
 *  the post-increment count. */
export interface OrderViewIncrementResponse {
	readonly count: number;
}

/** GET /v1/orders/:account/view_counts?permlinks=a,b,… (at most 100) — the
 *  counts for several of one account's orders; 0 for an order nobody viewed. */
export interface OrderViewCountsResponse {
	readonly counts: Readonly<Record<string, number>>;
}

// ─── Orderbook ─────────────────────────────────────────────────────

/** An order's derived state, as stored in the indexer's `orders`
 *  table. Wire format is JSON-serialisable — all timestamps are
 *  ISO-8601 strings, numerics are plain numbers.
 *
 *  `status` and `fee_status` are present on responses from
 *  /v1/orders/:account (where a user sees all their orders
 *  regardless of state) but absent on /v1/orderbook (which
 *  only ever returns live orders with an established fee —
 *  either natively verified or attested — so the fields
 *  would be redundant). Hence optional.
 */
export interface OrderRecord {
	readonly account: string;
	readonly permlink: string;
	readonly side: 'buy' | 'sell';
	readonly asset: AssetTicker;
	readonly fiat_currency: string;
	readonly amount_min: number | null;
	readonly amount_max: number | null;
	readonly price_model: unknown; // opaque to the indexer; frontend interprets
	readonly location_region: string | null;
	readonly payment_methods: readonly string[];
	/** for a BARTER (goods/services) order, the crypto tickers the
	 *  seller accepts as settlement (e.g. ['BTC','XMR']). Null/absent for
	 *  every crypto asset (they settle in themselves) and on older rows. */
	readonly accepted_assets?: readonly string[] | null;
	/** v1.9.0 — a BARTER order's inline "what am I offering" label (e.g.
	 *  "bananas"), rendered in the order title + on-chain announcement in place of
	 *  the generic "goods/services". Letters-only, ≤24 chars. Absent/null for
	 *  crypto orders and blank barter titles; optional for backward-compat. */
	readonly specific_barter_title?: string | null;
	readonly terms: string | null;
	/** v1.15.0 — the language the order is written in (a SUPPORTED_LOCALES code),
	 *  or null for untagged/legacy orders (shown only when no language filter is set). */
	readonly lang?: string | null;
	readonly status?: 'live' | 'cancelled' | 'expired' | 'completed';
	readonly fee_status?:
		| 'verified'
		// ADR-0011 sub-phase 4b: external-chain payment path for
		// BTC/XMR fees. 'pending_external' is the initial state
		// when the fee is declared; 'verified_by_attestation' is
		// set after ≥2 distinct attestors meet the Finding I
		// eligibility gate (100 BLURT loyalty OR 30-day account
		// age under 'launch' phase, AND under 'steady').
		| 'pending_external'
		| 'verified_by_attestation'
		// Order-placement audit Finding O19: this external_tx_id
		// has already been claimed by another order.  An attacker
		// trying to reuse one off-chain payment across multiple
		// listings hits this status.  The order is recorded for
		// audit visibility but is not part of the live orderbook.
		| 'reused'
		// type drift correction.  These three values
		// are emitted by the BLURT-fee verifier path AND are in
		// the DB CHECK constraint at apps/indexer/src/db/schema.sql,
		// but were missing from this published type.  The order-
		// detail page renders a branch for each.  Pre-Part-70 a
		// frontend rendering `order.fee_status === 'underpaid'`
		// failed svelte-check ("comparison appears unintentional;
		// types have no overlap") because the type narrowed to
		// only the 4 values above.
		| 'unverified'
		| 'missing'
		| 'underpaid'
		// v1.20.0 (MK-H2): a BTC-fee order posted with its OWN fee
		// address (see `btc_fee`), not yet paid.  Not on the orderbook.
		| 'awaiting_payment'
		// v1.20.0 (M-X1): an XMR-fee order that carried only a wallet
		// OutProof, which no explorer can check. Never re-checked; the
		// payer can post again with the payment's transaction key.
		| 'proof_unsupported';
	/** v1.20.0 (MK-H2) — only on a BTC-fee order posted after the
	 *  treasury xpub pin (from /v1/orders/:account): the order's own
	 *  fee address, its receive index under the pinned xpub, the
	 *  amount asked (satoshis) and what the explorers last saw arrive,
	 *  confirmed and still unconfirmed.  The frontend re-derives the
	 *  address from the chain-verified xpub + index before showing it. */
	readonly btc_fee?: {
		readonly index: number;
		readonly address: string;
		readonly sats: number;
		readonly received_sats: number;
		readonly unconfirmed_sats: number;
		/** (V3-10) The treasury key (canonical xpub) the order was numbered
		 *  under — the pin in force at its block. */
		readonly xpub?: string;
	};
	/** ADR-0011: how the fee was paid. Omitted on legacy
	 *  ADR-0009 orders (which were always BLURT). Values:
	 *    'blurt'              — standard sibling-transfer path
	 *    'waived_first_buy'   — onboarding waiver, one per account
	 *    'btc' / 'xmr'        — sub-phase 4b; not yet emitted */
	readonly fee_method?: 'blurt' | 'waived_first_buy' | 'btc' | 'xmr';
	/** sub-network for multi-network assets
	 *  (USDT, USDC, DAI).  For USDT: one of 'erc20'|'trc20'|'spl'|
	 *  'bep20' when `asset === 'USDT'`.  For USDC: one of
	 *  'erc20'|'spl'|'base'|'polygon' when `asset === 'USDC'`.  For
	 *  DAI: one of 'erc20'|'polygon'|'base'|'arbitrum' when
	 *  `asset === 'DAI'`.  Null otherwise (older rows and
	 *  orders with a single-network asset: every asset but
	 *  USDT, USDC and DAI). */
	readonly asset_network?: string | null;
	/** Number of feedback rows this account has received.
	 *  Proxy for "completed trades." Zero on accounts with no
	 *  feedback yet. */
	readonly feedback_count?: number;
	/** Weighted average rating (1-5) across received feedback.
	 *  Null when feedback_count is zero. */
	readonly weighted_rating?: number | null;
	/** Composite REPUTATION SCORE (0-5), distinct from the raw
	 *  weighted_rating and from the trade count. A compilation of
	 *  factors — sock-puppet-filtered time-decayed rating (Bayesian-
	 *  shrunk by volume), a track-record bonus for sustained
	 *  above-neutral behaviour, and recency — computed by the indexer
	 *  (see indexer/reputation/score.ts). Null when feedback_count is
	 *  zero (card shows nothing; the 🌱 chip signals newness). The card
	 *  shows this as "⭐ 4.06" and the trade COUNT separately. Optional
	 *  for backward compatibility with older indexer instances. */
	readonly reputation_score?: number | null;
	/** True when the poster has fewer than 4 received feedback
	 *  rows. Drives the "🌱 New trader" chip in the frontend
	 *  orderbook. The underlying welcome-bonus trigger fires on
	 *  the first review regardless — this flag is purely a UI
	 *  hint that sticks around for the first four trades to give
	 *  newcomers a visible grace period. */
	/** v1.5.5: the account the owner traded WITH on this completed order, as
	 *  named in morphit_order_complete_v1 (and only stored when that pair
	 *  cleared the provable-counterparty bar). Null/absent otherwise. */
	readonly completed_counterparty?: string | null;
	/** v1.24.18: the order's owner took it off the public orderbook while he
	 *  trades on it (morphit_order_in_trade_v1), and when that last changed.
	 *  Only /v1/orders/:account sends them; absent from older indexers. */
	readonly in_trade?: boolean;
	readonly in_trade_at?: string;
	/** v1.5.5: COMPLETED-TRADE count for this order's owner — completions, not
	 *  reviews, and both sides of a trade are credited. Distinct from the
	 *  ratings count (`feedback_count`), which says how many RATINGS back the
	 *  star average; a trade with no stars counts here and not there.
	 *
	 *  Returned by EVERY surface that feeds an order card — /v1/orderbook, its
	 *  SSE stream, /v1/orderbook/featured and the owner-view
	 *  /v1/orders/:account — so a card renders "1 trade · ★5.00 (34)"
	 *  identically wherever it appears, and does not change meaning when the
	 *  live stream replaces a polled row. Also drives `is_new_trader`, the
	 *  `min_trades` filter and `sort=trades` — all three used the feedback
	 *  count as a stand-in before v1.5.5, because no trade data existed.
	 *  Optional/absent from older indexers. */
	readonly trade_count?: number;
	/** v1.5.5: now `trade_count < 4` (was: fewer than 4 reviews). Consistent
	 *  across all four card surfaces since an earlier release. */
	readonly is_new_trader?: boolean;
	/** v1.8.15 — true iff this order's owner appears in a
	 *  suspicious_reciprocity pair (Signal B). Populated by
	 *  /v1/orders/:account so the order DETAIL page's "POSTED BY" card can
	 *  render the same trust pill as the profile Reputation card. Optional:
	 *  omitted by the orderbook/featured endpoints and by older indexers,
	 *  which the frontend treats as "not flagged". */
	readonly reciprocity_flagged?: boolean;
	/** Number of distinct accounts who have messaged this order's
	 *  owner about THIS order in the last 24h.  Drives a "💬 N
	 *  talking now" chip on order rows.  Optional for backward
	 *  compatibility with pre-v25 indexer instances; older indexers
	 *  omit the field, which the frontend treats as "not enough
	 *  data, suppress the chip" rather than "zero engagement." */
	readonly engagement_24h?: number;
	/** ISO-8601 timestamp of this account's first COMPLETED trade
	 *  (earliest counterparty feedback). Drives the "N trades since
	 *  {month year}" line on order cards. Null/omitted when the account
	 *  has never completed a trade (card shows the count with no
	 *  "since"). Optional for backward compatibility with older
	 *  indexer instances. */
	readonly first_trade_at?: string | null;
	/** Primary posting public key (base58 "BLT…") of this order's owner,
	 *  for the display-only truncated identity anchor "(BLT5vw…7Bjw)" on
	 *  order cards. Served inline by the indexer (accounts.posting_pubkey)
	 *  so the frontend needn't resolve keys per-card. Null/omitted when
	 *  not captured yet, or on older indexer instances. Never used for
	 *  verification — signatures resolve keys live from the chain. */
	readonly posting_pubkey?: string | null;
	/** The poster's display name and profile metadata, served INLINE by the
	 *  indexer (LEFT JOIN profiles) so an order card renders the correct
	 *  identity on FIRST paint.
	 *
	 *  v1.8.13: without these the browser made a SECOND round-trip for
	 *  names and avatars, so cards painted `@account` + identicon and swapped to
	 *  the real identity seconds later (~7s on morphit.io). His objection was
	 *  not slowness but TRUST — a card that rewrites its own identity in front
	 *  of you is indistinguishable from a scam. On a marketplace where the
	 *  counterparty's identity is the product, that is a defect, not polish.
	 *  Optional so an older indexer simply omits them and the client falls back
	 *  to the batch fetch as before. */
	readonly display_name?: string | null;
	readonly profile_json_metadata?: unknown;
	readonly created_at: string;
	readonly updated_at: string;
	/** v1.21.17: on a completed order, when it was completed (the completion
	 *  op's block time). updated_at is not that time: a fee re-check, an
	 *  attestation or the partner named later moves it. Absent on any other
	 *  order, and from an older indexer. */
	readonly completed_at?: string;
	readonly expires_at: string | null;
}

export interface OrderbookQuery {
	/** v1.7.0 — narrow to ONE trader, or with `permlink`, to ONE order.
	 *
	 *  Added for the order detail page's live subscription: it wants that order's
	 *  events and nothing else, rather than a snapshot of every order the trader
	 *  has live. Server-side, these compose with the existing predicates at the
	 *  same chokepoint (`buildWhereClauses`), so a watched order is still subject
	 *  to live-only, fee-verified-only, unexpired-only and the operator block
	 *  list — this NARROWS the result set, it never widens it. */
	readonly account?: string;
	readonly permlink?: string;
	readonly asset?: AssetTicker;
	readonly side?: 'buy' | 'sell';
	readonly fiat_currency?: string;
	readonly location_region?: string;
	/** Comma-separated list of payment methods. Matches any of. */
	readonly payment_methods?: string;
	/** v1.15.0 — comma-separated language codes; only orders in these langs are
	 *  returned (untagged orders do not match). Omit for no language filtering. */
	readonly langs?: string;
	/** Only include orders posted by accounts with ≥N received
	 *  feedback rows. Use 0 (or omit) to include all. */
	readonly min_trades?: number;
	/** Sort mode. Default 'recent' preserves behavior; 'rating'
	 *  surfaces highest-weighted-rating first; 'trades'
	 *  surfaces most-experienced traders first. */
	readonly sort?: 'recent' | 'rating' | 'trades';
	/** Opaque cursor from a previous response; omit for first page. */
	readonly cursor?: string;
	/** 1..100, default 50. */
	readonly limit?: number;
}

export interface OrderbookResponse {
	readonly items: readonly OrderRecord[];
	readonly next_cursor: string | null;
	readonly indexed_block: number;
}

// ─── Featured orderbook ───────────────────────────────────────────
//
// Phase 5 item 5 — featured-slot auction. Up to 3 concurrently
// active featured slots; `max_slots` surfaces the hard cap so
// clients can render "N of 3 slots filled" UX without guessing.

export interface FeaturedBid {
	/** Hours the bidder paid for. 1..168. */
	readonly hours_requested: number;
	/** Total BLURT paid for this bid, stringified NUMERIC. */
	readonly blurt_paid: string;
	/** Effective per-hour rate, used for rank-sort ties. */
	readonly blurt_per_hour: string;
	readonly effective_at: string;
	readonly expires_at: string;
}

export interface FeaturedSlot {
	readonly order: OrderRecord;
	readonly bid: FeaturedBid;
}

export interface FeaturedOrderbookResponse {
	readonly featured: readonly FeaturedSlot[];
	/** Currently 3; the indexer's hard cap (MAX_SLOTS). Exposed in the
	 *  response so the client doesn't have to hard-code it. */
	readonly max_slots: number;
}

// ─── Clearing-price history (featured-slot auction) ────────────────

/** Single day's clearing-price summary.  See
 *  apps/indexer/src/api/clearingPriceHistory.ts for the
 *  definition of "clearing price" — short version: the rate
 *  the lowest-ranked currently-visible bid was paying, i.e.
 *  the price you'd need to beat to displace someone visible.
 *
 *  When fewer than `max_slots` bids are active, the slot is
 *  under-filled and the clearing price is reported as 0
 *  (anyone with a positive bid would be visible). */
export interface ClearingPricePoint {
	/** Calendar day in UTC, formatted YYYY-MM-DD. */
	readonly day: string;
	/** Clearing rate in BLURT/hour; 0 when under-filled. */
	readonly clearing_blurt_per_hour: number;
	/** How many of the max_slots positions were filled this
	 *  day. 0..max_slots. */
	readonly active_visible_count: number;
	/** Currently 3; mirrors max_slots from the parent response
	 *  so per-point rendering doesn't need to look up. */
	readonly max_slots: number;
}

export interface ClearingPriceHistoryResponse {
	readonly points: readonly ClearingPricePoint[];
	/** Echo of the requested window: 7, 30, or 90. */
	readonly window_days: number;
	/** Currently 3; same as in FeaturedOrderbookResponse. */
	readonly max_slots: number;
}

// ─── Bid history (featured-slot auction) ───────────────────────────

/** A single bid placed by some account on one of their orders.
 *  Returned by /v1/orderbook/featured/bids?account=X.
 *  gives a bidder context on their own recent activity
 *  ("what did I pay last time, how did it perform"). */
export interface FeaturedBidHistoryEntry {
	/** Permlink of the bidder's own order that this bid promoted. */
	readonly order_permlink: string;
	readonly hours_requested: number;
	/** Total BLURT paid, stringified NUMERIC. */
	readonly blurt_paid: string;
	readonly blurt_per_hour: string;
	readonly effective_at: string;
	readonly expires_at: string;
	/** True if the bid is currently in the top-N visible
	 *  featured set.  When false but `expires_at` is still in
	 *  the future, the bid is "outranked" — paid for but not
	 *  visible because higher bidders occupy all slots. */
	readonly is_visible: boolean;
	/** Status of the underlying order at query time.  When the
	 *  order is no longer 'live' (cancelled / completed), the
	 *  bid won't appear in featured orderbook even if it would
	 *  rank — important UX context. */
	readonly order_status: string;
	/** v1.24.18: its owner is trading on it, so it is off the orderbook and
	 *  holds no featured place. Absent from older indexers. */
	readonly order_in_trade?: boolean;
	/** the promoted order's summary fields, so the "prior
	 *  featured orders" modal can render a human line. All null when the order has
	 *  since been pruned (the bid history LEFT JOINs orders). */
	readonly order_side: string | null;
	readonly order_asset: string | null;
	readonly order_fiat_currency: string | null;
	readonly order_amount_min: number | null;
	readonly order_amount_max: number | null;
	/** v1.9.5 — the promoted order's settlement, so the bid-history line
	 *  names it ("…for BTC or XMR" / "…with Bank transfer"). accepted_assets for
	 *  barter, payment_methods for crypto; both null when the order was pruned. */
	readonly order_accepted_assets: readonly string[] | null;
	readonly order_payment_methods: readonly string[] | null;
	/** number of anti-snipe extensions applied
	 *  to this bid.  Zero on a normally-elapsed bid; non-zero
	 *  if a later bidder triggered the soft-close extension
	 *  while this bid was in the top-MAX_SLOTS and expiring
	 *  within the snipe window. */
	readonly extension_count: number;
	/** ISO timestamp of the most-recent extension, or null if
	 *  never extended.. */
	readonly last_extended_at: string | null;
}

export interface FeaturedBidHistoryResponse {
	readonly account: string;
	readonly bids: readonly FeaturedBidHistoryEntry[];
	/** Mirrors MAX_SLOTS so the client renders "ranked X / 3"
	 *  consistently with the rest of the auction UI. */
	readonly max_slots: number;
}

// ─── Orders by account ─────────────────────────────────────────────

export interface AccountOrdersResponse {
	readonly items: readonly OrderRecord[];
	readonly next_cursor: string | null;
}

/** GET /v1/orders/:account/:permlink — one order (404 when this instance has
 *  none, or hides its owner). Use this, not a search of AccountOrdersResponse,
 *  which is only the newest page. */
export interface OrderResponse {
	readonly item: OrderRecord;
}

/** GET /v1/orders/:account/sybil_tier[?at=ISO] — how many of the account's
 *  orders count toward its Sybil fee tier at `at` (default now): live then, or
 *  created in the 24 hours before. The next order is the (count + 1)-th. */
export interface SybilTierResponse {
	readonly account: string;
	readonly at: string;
	readonly count: number;
}

// ─── Profiles ──────────────────────────────────────────────────────

export interface ProfileResponse {
	readonly account: string;
	/** v1.5.5: NULL when the account is known on-chain but has never set a
	 *  Morphit profile. The batch endpoint returns every requested account the
	 *  indexer knows from either its profiles or its accounts, so such an
	 *  account still resolves — that's how a review card can show its truncated
	 *  posting key without the person having set a display name. */
	readonly display_name: string | null;
	readonly json_metadata: unknown;
	/** v1.5.5: NULL for a profile-less account (no profile op to source). */
	readonly source_block_num: number | null;
	/** v1.5.5: NULL for a profile-less account. */
	readonly updated_at: string | null;
	/** (D7/E): the account's posting public key (base58), joined
	 *  from `accounts`, so a profile/review card can render the truncated
	 *  key under a display name. Optional/absent from older indexers;
	 *  null when no key has been indexed for the account. */
	readonly posting_pubkey?: string | null;
}

/** Response shape for `GET /v1/account/:account/balance`.
 *  The indexer fetches the account + dynamic global properties from
 *  the Blurt RPC pool SERVER-side and returns just the fields the
 *  frontend balance math needs, so the browser never opens a
 *  cross-origin connection to a third-party RPC node (privacy: those
 *  nodes never see the user's IP or which account they viewed).
 *  Mirrors `AccountBalanceBody` in apps/indexer/src/api/accountBalance.ts. */
export interface AccountBalanceResponse {
	readonly account: {
		readonly name: string;
		/** Liquid BLURT, e.g. "42.500 BLURT". */
		readonly balance: string;
		/** Staked VESTS, e.g. "1000000.000000 VESTS". */
		readonly vesting_shares: string;
		/** VESTS delegated TO this account by others, e.g.
		 *  "0.000000 VESTS". Part of the EFFECTIVE vesting used as the
		 *  voting-manabar ceiling (own + received − delegated). */
		readonly received_vesting_shares: string;
		/** VESTS this account has delegated OUT to others, e.g.
		 *  "0.000000 VESTS". Subtracted from the manabar ceiling — an
		 *  account that delegates BP out (e.g. loyalty grants) has a
		 *  lower effective stake, so its voting power % is higher than an
		 *  owned-only figure would suggest. */
		readonly delegated_vesting_shares: string;
		readonly voting_manabar: {
			readonly current_mana: string;
			readonly last_update_time: number;
		} | null;
		/** Legacy voting power (0–10000) + last-vote timestamp, regenerated
		 *  by the frontend into the "Voting" % classic Blurt explorers show. */
		readonly voting_power: number | null;
		readonly last_vote_time: string | null;
		/** First posting-authority public key (e.g. "BLT6…"), or null if
		 *  the account has none. Lets the block explorer's account page
		 *  render the posting key WITHOUT a direct getAccount RPC read. */
		readonly posting_pub: string | null;
		/** unclaimed author/curation rewards awaiting claim_reward_balance.
		 *  `reward_blurt_balance` is liquid BLURT ("0.000 BLURT");
		 *  `reward_vesting_balance` is the VESTS the claim op consumes
		 *  ("0.000000 VESTS"); `reward_vesting_blurt` is the chain's BLURT
		 *  value of that vesting reward (shown as BP). Zero sentinels when
		 *  the account has nothing to claim. */
		readonly reward_blurt_balance: string;
		readonly reward_vesting_balance: string;
		readonly reward_vesting_blurt: string;
		/** power-down (withdraw_vesting) progress. `vesting_withdraw_rate`
		 *  is the per-week VESTS payout ("0.000000 VESTS" when idle);
		 *  `next_vesting_withdrawal` is the next-payout ISO timestamp (a 1970
		 *  epoch sentinel when idle); `to_withdraw` / `withdrawn` are raw
		 *  VESTS×1e6 integer strings (total scheduled / already paid). The wallet
		 *  uses these to show an in-progress power-down (amount left + finish). */
		readonly vesting_withdraw_rate: string;
		readonly next_vesting_withdrawal: string;
		readonly to_withdraw: string;
		readonly withdrawn: string;
	};
	readonly dgp: {
		readonly head_block_number: number;
		readonly current_supply: string;
		readonly total_vesting_fund_blurt: string;
		readonly total_vesting_shares: string;
	};
}

/** (v1.24.11, ADR-0055 M3 + M4) One of an account's trading partners, from
 *  `GET /v1/accounts/:account/partners`: a completed fee-paid order either
 *  way or an order-bound review either way (pairs flagged by Signal A or B
 *  left out), the latest rating each way, and when they last traded. */
export interface TradingPartner {
	readonly account: string;
	/** The latest rating `:account` gave this partner (null: none). */
	readonly rating_given: number | null;
	/** The latest rating this partner gave `:account` (null: none). */
	readonly rating_received: number | null;
	readonly last_at: string | null;
}
export interface PartnersResponse {
	readonly account: string;
	/** Newest first, at most 500. */
	readonly partners: readonly TradingPartner[];
}

/** (v1.24.14) One finished trade of an account, from
 *  `GET /v1/accounts/:account/reviews-due`, seen from that account's side. */
export interface ReviewDue {
	readonly peer: string;
	readonly order_owner: string;
	readonly order_permlink: string;
	readonly order_status: string;
	readonly side: string;
	readonly asset: string;
	readonly completed_counterparty: string | null;
	/** When the chain first showed the trade is done. */
	readonly done_at: string;
	/** `:account` sent a review of `peer` for it, whatever became of it. */
	readonly reviewed: boolean;
	readonly peer_reviewed: boolean;
	/** BLURT `peer` sent `:account` for it (one transfer), or null. */
	readonly blurt_in: number | null;
	/** v1.24.19: an order for BLURT whose BLURT the chain does not show: not done
	 *  for the one who waits for it. Absent from older indexers. */
	readonly awaiting_blurt?: boolean;
	/** `:account` owns the order and may name `peer` on it now. */
	readonly nameable: boolean;
}
export interface ReviewsDueResponse {
	/** Newest first, at most 20. */
	readonly items: readonly ReviewDue[];
}

/** A single account-history entry exactly as Blurt's
 *  `get_account_history` RPC returns it: `[sequence, op]`. The op shape
 *  matches the frontend `HistoryOp` (apps/web/src/lib/pnl/categorize.ts),
 *  so the browser's existing parsing + P&L categorization is unchanged. */
export interface AccountHistoryOp {
	readonly block: number;
	readonly trx_id: string;
	readonly timestamp: string;
	readonly op: readonly [string, Record<string, unknown>];
}
export type AccountHistoryEntry = readonly [number, AccountHistoryOp];

/** Response shape for `GET /v1/account/:account/history?from=&limit=`.
 *  The indexer relays ONE page of Blurt `get_account_history` from the
 *  RPC pool SERVER-side, so the browser never opens a cross-origin
 *  connection to a third-party RPC node (privacy #1: those nodes never
 *  see the user's IP or which account's history they viewed). The
 *  browser keeps its own pagination / time-window / page-cap logic and
 *  merely swaps the per-page SOURCE from direct-RPC to this endpoint.
 *  Mirrors `AccountHistoryBody` in apps/indexer/src/api/accountHistory.ts. */
export interface AccountHistoryResponse {
	readonly entries: readonly AccountHistoryEntry[];
}

/** Response shapes for the `/v1/chain` explorer proxies. Both
 *  relay the Blurt condenser result VERBATIM (the indexer is a privacy
 *  passthrough — the browser never opens a cross-origin RPC connection),
 *  so the payload is typed `unknown` here and the web consumer narrows it
 *  to its own `BlurtBlock` / `BlurtTransaction` shape. */
export interface ChainBlockResponse {
	readonly block: unknown;
}
export interface ChainTxResponse {
	readonly tx: unknown;
}

/** A Blurt public authority block (owner / active / posting). Structural
 *  twin of the web client's `BlurtAuthority`. Contains only PUBLIC keys. */
export interface BlurtAuthority {
	weight_threshold: number;
	account_auths: Array<[string, number]>;
	key_auths: Array<[string, number]>;
}

/** Response for `GET /v1/account/:name/keys`. PUBLIC key
 *  authorities only — used for client-side key-verify at login/import so
 *  the browser never reveals IP↔account to third-party RPC operators. No
 *  secret is ever present. */
export interface AccountKeysResponse {
	readonly account: {
		readonly name: string;
		readonly owner: BlurtAuthority;
		readonly active: BlurtAuthority;
		readonly posting: BlurtAuthority;
		readonly memo_key: string;
	};
}

/** Response shape for `GET /v1/profiles?accounts=alice,bob,...`.
 *  Keyed by account so callers can do `response.profiles[account]`
 *  directly. An account the indexer does not know at all is absent — the
 *  caller uses `in` / optional chaining to distinguish; a known account that
 *  has not set a profile is present with `display_name` / `json_metadata`
 *  null (and its `posting_pubkey`, when indexed).
 *
 *  Max batch size is enforced server-side at 100 accounts per call
 *  (see apps/indexer/src/api/profiles.ts and
 *  docs/BATCH-PROFILES-DESIGN.md). Over-limit requests return 400
 *  with code `bad_request`. */
export interface BatchProfilesResponse {
	readonly profiles: Readonly<Record<string, ProfileResponse>>;
}

// ─── Feedback ──────────────────────────────────────────────────────

export interface FeedbackRecord {
	readonly id: number;
	readonly reviewer: string;
	readonly subject: string;
	readonly rating: 1 | 2 | 3 | 4 | 5;
	readonly comment: string | null;
	readonly order_permlink: string | null;
	/** (D1/D2): the OWNER account of the cited order — the
	 *  subject OR the reviewer (intake accepts either). The
	 *  "View the order" link must target THIS account, not the review's
	 *  subject, or it 404s to the "being posted" limbo. Null when there's
	 *  no cited order; optional/absent from older indexers (fall back to
	 *  the subject). */
	readonly order_account?: string | null;
	readonly created_at: string;
	/** The trx_id of the original feedback op. Needed when the
	 *  subject wants to publish a `morphit_feedback_response_v1`
	 *  op referring back to this feedback — the on-chain op
	 *  references its parent by trx_id, not by the indexer's
	 *  internal numeric id. */
	readonly source_trx_id: string;
	/** True iff the (reviewer, subject) pair is flagged in
	 *  suspicious_reciprocity or related_accounts.  The summary's
	 *  weighted_rating + count already exclude these, so the per-
	 *  row flag is what the frontend uses to render a clear visual
	 *  treatment so the displayed list reconciles with the summary
	 *  (Finding R15 from the feedback/reputation audit).
	 *  Optional for back-compat with pre-R15 indexers; absent means
	 *  "treat as not suppressed" — which is also the correct
	 *  behavior for indexers that haven't run the signal detectors
	 *  yet on a fresh DB. */
	readonly suppressed?: boolean;
	/** v1.23.5: the (reviewer, subject) pair is flagged by the anti-ring
	 *  signals. `suppressed` is also true for an earlier review that does not
	 *  count YET (its trade not proven: reviewing back can make it count); this
	 *  one is true only when nothing can. Absent from older indexers. */
	readonly pair_flagged?: boolean;
	/** the REVIEWED account's current reputation —
	 *  exclusion-filtered + decay-weighted, identical to the headline
	 *  figure on their own profile. Present on `/feedback-given`
	 *  responses so a "reviews this user has left" card can show
	 *  "★ 4.97 (12)" without a per-subject fetch. `weighted_rating` is
	 *  null when `count` is 0. Optional/absent from older indexers. */
	readonly subject_reputation?: {
		readonly count: number;
		readonly weighted_rating: number | null;
		/** v1.24.12: the composite score an order card shows. Absent from
		 *  older indexers (fall back to `weighted_rating`). */
		readonly reputation_score?: number | null;
		/** v1.24.12: completed trades, as on an order card. Absent from
		 *  older indexers. */
		readonly trade_count?: number;
		/** v1.24.12: fewer than 4 completed trades (the 🌱 chip). */
		readonly is_new_trader?: boolean;
	} | null;
	/** v1.8.0: the REVIEWER's current reputation —
	 *  exclusion-filtered + decay-weighted, identical to the headline
	 *  figure on their own profile. Present on `/accounts/:account/feedback`
	 *  (received) responses so a "reviews this user has received" card can
	 *  show "★ 4.97 (12)" next to the reviewer without a per-reviewer fetch,
	 *  mirroring `subject_reputation` on the given endpoint. `weighted_rating`
	 *  is null when `count` is 0. Optional/absent from older indexers. */
	readonly reviewer_reputation?: {
		readonly count: number;
		readonly weighted_rating: number | null;
		/** v1.24.12: the composite score an order card shows. Absent from
		 *  older indexers (fall back to `weighted_rating`). */
		readonly reputation_score?: number | null;
		/** v1.24.12: completed trades, as on an order card. Absent from
		 *  older indexers. */
		readonly trade_count?: number;
		/** v1.24.12: fewer than 4 completed trades (the 🌱 chip). */
		readonly is_new_trader?: boolean;
	} | null;
	/** ADR-0014 verified-chat badge.  True iff the (reviewer,
	 *  subject) pair satisfied the bidirectional-chat conformance
	 *  at the time the feedback was signed:
	 *    - ≥2 messages from each side
	 *    - ≥15 minutes between earliest and latest pair message
	 *    - no suspicious_reciprocity flag on the pair
	 *  The badge is a "conversation looks real" signal, NOT a
	 *  proof of distinct identity.  Optional for back-compat
	 *  with pre-v26 indexers; absent means "the indexer is too
	 *  old to compute this — frontends render no badge."
	 *  Frontends should NOT treat absent as `false` in any
	 *  prominent way; an unrendered badge is the right UX. */
	readonly has_verified_chat?: boolean;
	/** v1.24.12: the review was admitted on a BLURT transfer between the two
	 *  about the cited order, not a two-way conversation (from the activation
	 *  time). Absent on older indexers: render no badge. */
	readonly proven_by_transfer?: boolean;
	readonly responses: readonly FeedbackResponseRecord[];
}

export interface FeedbackResponseRecord {
	readonly responder: string;
	readonly comment: string;
	readonly created_at: string;
}

export interface FeedbackSidedRating {
	readonly count: number;
	readonly weighted_rating: number | null; // null when count = 0
}

export interface FeedbackSummary {
	readonly count: number;
	readonly weighted_rating: number; // 0..5, 2-decimal precision
	readonly by_rating: Readonly<Record<'1' | '2' | '3' | '4' | '5', number>>;
	// separate weighted_rating + count for buy-side and
	// sell-side trades.  Useful when a trader's experience differs
	// dramatically by role (great buyer, careless seller, or vice
	// versa).  Each leaf is null when count on that side is 0.
	readonly by_side: {
		readonly buy: FeedbackSidedRating;
		readonly sell: FeedbackSidedRating;
	};
	// ISO-8601 timestamp of the account's most recent
	// trade-relevant activity (verified-fee order posted OR
	// feedback received).  Null when the account has neither.
	// Readers see "last traded N days/months/years ago" — informs
	// trust without changing the numeric score.
	readonly last_traded_at: string | null;
	// true iff the account appears in a suspicious_reciprocity
	// pair (Signal B, ADR-0009 §5) — surfaced as a trust pill on the profile
	// Reputation card (green when false = no reciprocity concerns). Optional so
	// older payloads without the field read as "not flagged".
	readonly reciprocity_flagged?: boolean;
}

export interface AccountFeedbackResponse {
	readonly summary: FeedbackSummary;
	readonly items: readonly FeedbackRecord[];
	readonly next_cursor: string | null;
}

/** Reputation receipt — the "show your work" endpoint.
 *
 *  Returns the FULL set of feedback rows about an account (including
 *  excluded ones, with reasons), plus the computed weighted_rating
 *  and the formula used.  A third party with access to the chain
 *  can re-derive the score independently and verify it matches.
 *
 *  Privacy posture: receipt for account X exposes which (X, Y) pairs
 *  are flagged by the signal tables.  This information is already
 *  implicit in the missing rows of X's published aggregate, so no
 *  new privacy leak.
 *
 *  Honest limitations: the `as_of` parameter pins the wall-clock
 *  used for decay-weight computation, but signal-table flags are
 *  always evaluated at REQUEST time (no historical flag-state
 *  reconstruction). */
export type ReputationExclusionReason =
	| null
	| 'no_order_permlink'
	| 'suspicious_reciprocity'
	| 'related_accounts'
	| 'one_way_pile_on'
	| 'review_concentration'
	/** The reviewer has a later order-bound review of this subject, and this
	 *  one is not a proven, spaced repeat trade (v1.23.5): it weighs 0. */
	| 'superseded_by_later_review';

export interface ReputationReceiptRow {
	readonly source_trx_id: string;
	readonly reviewer: string;
	readonly rating: number; // 1..5 integer
	readonly created_at: string; // ISO-8601
	readonly order_permlink: string | null;
	readonly age_days: number; // 2-decimal precision
	readonly decay_weight: number; // 5-decimal precision, in (0, 1]
	/** v1.23.5: 1 (the reviewer's latest review), 0.5 (an earlier review of a
	 *  proven, spaced repeat trade) or 0. Absent from older indexers. */
	readonly review_weight?: number;
	/** v1.23.5: both reviewed each other citing that order, and its owner
	 *  completed it naming the other. Absent from older indexers. */
	readonly proven?: boolean;
	readonly included: boolean;
	readonly excluded_reason: ReputationExclusionReason;
}

export interface ReputationReceiptResponse {
	readonly account: string;
	readonly as_of: string; // ISO-8601 — wall-clock used for decay
	readonly decay_half_life_days: number; // canonical: 365
	readonly formula: string; // human-readable formula description
	readonly summary: {
		/** ALL rating rows about this subject, INCLUDING ones this endpoint
		 *  excluded as fraud. It exists for the audit trail — do not use it as
		 *  a trust signal (see `trade_count`). */
		readonly count_total: number;
		readonly count_included: number;
		readonly count_excluded: number;
		/** v1.23.5: the included rows' review weights summed — the score's n
		 *  (a repeat trade's review counts half). Absent from older indexers. */
		readonly count_weighted?: number;
		/** COMPLETED TRADES (both parties credited, sock-puppet-pair
		 *  filtered). What the 🌱 new-trader sprout keys off since v1.5.5,
		 *  matching every order-card surface. Optional/absent from older
		 *  indexers; treat absent as 0. */
		readonly trade_count?: number;
		/** v1.24.10 (ADR-0055 M1): trading partners, and how many of them are
		 *  independent (they also trade outside this account's circle) — the
		 *  "Traded with N different people" line. Absent from older indexers. */
		readonly partners?: number;
		readonly independent_partners?: number;
		/** v1.24.10 (ADR-0055 M2): the score 30 days ago, and whether the rise
		 *  cap held today's down. */
		readonly reputation_previous_score?: number | null;
		readonly reputation_rise_capped?: boolean;
		readonly weight_sum: number;
		readonly weighted_rating: number | null;
		// Composite reputation score + factor breakdown — the
		// "⭐ 4.06" shown on order cards, re-derivable from `rows`.
		readonly reputation_score?: number | null;
		readonly reputation_base?: number | null;
		readonly reputation_bonus?: number;
		readonly reputation_experience_frac?: number;
		readonly reputation_recency_frac?: number;
	};
	readonly rows: readonly ReputationReceiptRow[];
}

/** Response shape for `/v1/accounts/:account/feedback-given` —
 *  feedback this account has *left* for other accounts. Unlike
 *  AccountFeedbackResponse there's no summary: weighted-rating
 *  numbers don't make sense for "reviews I've given" (they'd
 *  just tell you how generous this reviewer is, not their
 *  reputation). If a display needs a count it can use
 *  `items.length` on a full fetch or run a separate HEAD-ish
 *  endpoint in the future. */
export interface AccountFeedbackGivenResponse {
	readonly items: readonly FeedbackRecord[];
	readonly next_cursor: string | null;
}

/** Query of GET /v1/feedback/status: one review, named as its op names it.
 *  `order_permlink` omitted = a review that cites no order. */
export interface FeedbackStatusQuery {
	readonly reviewer: string;
	readonly subject: string;
	readonly order_permlink?: string;
}

/** Response from GET /v1/feedback/status — what this indexer did with a
 *  review, from its own event log:
 *   - `indexed`: applied (wins over a later re-send refused as a duplicate);
 *   - `refused`: every such review was refused; `reason` is the newest one's
 *     stable slug, e.g. `order_permlink_not_found_or_unverified` (the cited
 *     order is not a valid citation for this pair) or
 *     `no_verified_counterparty` (no substantiated conversation);
 *   - `unknown`: not seen — not broadcast, or in a block this indexer has not
 *     applied yet. */
export interface FeedbackStatusResponse {
	readonly state: 'indexed' | 'refused' | 'unknown';
	readonly reason?: string;
	/** Block time (ISO 8601) and transaction of the op the state comes from;
	 *  absent for `unknown`. */
	readonly block_time?: string;
	readonly trx_id?: string;
	/** `refused` only: the consensus activation time (ISO 8601), present when
	 *  the review was refused before it and only for that — it cites a
	 *  first-buy waiver order whose trade with this pair is now proven (a
	 *  transfer from the activation time on), and the pair still has its
	 *  conversation — so sending it again makes it count. */
	readonly resend_from?: string;
	/** `refused` only: the refused review's rating (1..5) and comment (`null`
	 *  when it had none), each present only when well-formed, so the form can
	 *  be filled in again. */
	readonly rating?: number;
	readonly comment?: string | null;
	/** `refused` only: the review cites a first-buy waiver order completed
	 *  naming this pair and everything else is in place, but the partner
	 *  (`from`) has not yet sent the order's owner (`to`) at least 50.000 BLURT
	 *  in one transfer from the consensus activation time on. Once they do, the
	 *  review can be sent again. Never together with `resend_from`. */
	readonly waiting_for_transfer?: { readonly from: string; readonly to: string };
}

// ─── Release discovery ─────────────────────────────────────────────

export interface ReleaseResponse {
	readonly version: string;
	readonly hash_manifest: unknown;
	readonly endpoints: unknown;
	readonly signer: string;
	readonly source_trx_id: string;
	readonly source_block_num: number;
	readonly created_at: string;
}

/** GET /v1/fx.  The indexer's cached USD→fiat table so the
 *  client can compute the "$1 USD-equivalent" first-order minimum
 *  (and other fiat echoes) in the user's LOCAL currency without
 *  itself calling an FX provider.  The whole table is served; the
 *  client picks its own currency locally (privacy — the indexer
 *  never learns which fiat a user chose). */
export interface FxResponse {
	readonly base: 'USD';
	/** UPPERCASE fiat code → units of that fiat per 1 USD. */
	readonly rates: Readonly<Record<string, number>>;
	readonly source: string;
	readonly stale: boolean;
	readonly updated_at: string;
	readonly currency_count: number;
}

/**
 * GET /v1/stats — aggregate-only network summary for third-party P2P
 * aggregators. Every field is a coarse aggregate; nothing per-account. Kept in
 * sync with the indexer's buildStatsResponse (apps/indexer/src/api/stats.ts).
 */
export interface StatsResponse {
	readonly network: 'morphit';
	readonly generated_at: string;
	readonly orders: { readonly active: number; readonly total: number };
	readonly trades: { readonly completed_total: number; readonly completed_30d: number };
	readonly assets: {
		readonly supported: readonly string[];
		readonly with_active_orders: number;
	};
	readonly fiat_currencies: { readonly with_active_orders: number };
}

/**
 * GET /v1/rpc-endpoints — per-node health of the PUBLIC Blurt RPC nodes (the
 * clearnet canon when the instance uses clearnet, the built-in hidden canon it
 * uses, the signed directory's hidden nodes; never the operator's own
 * upstreams). Answered from the indexer's RpcHealthProber, which measures every
 * listed node every 20 s; `?probe=1` waits for a fresh round
 * (apps/indexer/src/api/rpcHealth.ts).
 */
/** WHY the indexer's active probe of a node failed. Closed
 *  vocabulary; mirrors `RpcProbeFailure` in the indexer's api/rpcHealth.ts.
 *  NOTE: there is deliberately no 'cors' member — the probe is server-side, so
 *  CORS can never be the cause of a node showing red on the settings card. */
export type RpcProbeFailure =
	| 'timeout'
	| 'tls'
	| 'dns'
	| 'refused'
	| 'network'
	| 'transport_off'
	| 'http'
	| 'rpc_error'
	| 'bad_body';

export interface RpcEndpointHealth {
	readonly url: string;
	/** Transport the indexer reaches this node over: `clearnet` (ordinary
	 *  HTTP(S)), `tor` (a `.onion`, via the Tor SOCKS proxy), or `i2p` (a
	 *  `.b32.i2p`, via the i2pd HTTP proxy). The Settings card badges the hidden
	 *  ones; the browser never reaches them itself — the indexer probes them
	 *  server-side and reports what it sees. Older indexers omit this; treat a
	 *  missing value as `clearnet`. */
	readonly transport?: 'clearnet' | 'tor' | 'i2p' | 'local';
	readonly healthy: boolean;
	readonly latency_ms: number | null;
	readonly consecutive_failures: number;
	readonly cooldown_ms: number;
	/** why the node's most recent measurement failed, so the card shows a
	 *  one-line reason instead of a flat "unreachable". Absent/null when healthy
	 *  or not measured yet. */
	readonly failure_reason?: RpcProbeFailure | null;
	/** HTTP status when `failure_reason === 'http'` (e.g. 403 = blocked by a
	 *  security policy in front of the node), else absent/null. */
	readonly http_status?: number | null;
	/** Optional operator handle from the on-chain RPC directory (morphit_rpc_v1
	 *  `name`). Cosmetic + untrusted; absent when the operator published no name. */
	readonly name?: string;
	/** When the indexer last measured this node (ISO); null when it has not
	 *  measured it yet. Absent from indexers before v1.21.6. */
	readonly checked_at?: string | null;
}
export interface RpcEndpointsResponse {
	readonly network: 'morphit';
	readonly generated_at: string;
	readonly endpoints: readonly RpcEndpointHealth[];
}

// ─── Witnesses (v1.23.0, the /witnesses page) ──────────────────────

/** One Blurt witness as GET /v1/witnesses ranks it
 *  (apps/indexer/src/indexer/witnessRanking.ts has the rules). */
export interface WitnessRow {
	readonly owner: string;
	/** Vote rank, 1 = most votes. */
	readonly rank: number;
	/** The witness's own link (announcement, site), http(s) only; null when absent or unsafe. */
	readonly url: string | null;
	readonly created: string;
	/** Weeks since the witness was created. */
	readonly weeks: number;
	readonly total_missed: number;
	/** Blocks missed in the last `missed_window_hours` (24, or less when this
	 *  instance has watched for less); null when not known yet. */
	readonly missed_recent: number | null;
	readonly missed_window_hours: number | null;
	readonly version: string;
	/** A whole major.minor behind the newest a producing witness runs. */
	readonly version_behind: boolean;
	/** Votes received, in BLURT Power. */
	readonly votes_bp: number;
	/** BP more needed to pass the witness one rank up; null for rank 1. */
	readonly needs_bp: number | null;
	/** Signing key set and a block produced in the last 30 days. */
	readonly producing: boolean;
	/** The witness switched itself off (signing key cleared). */
	readonly disabled: boolean;
	readonly score: number;
	/** 0..5 in thirds. */
	readonly stars: number;
	/** This instance's path to the witness's picture; null when none. */
	readonly avatar: string | null;
}

export interface WitnessesResponse {
	readonly network: 'morphit';
	readonly generated_at: string;
	readonly head_block: number;
	readonly newest_version: string | null;
	/** This instance serves the pictures (false on a zero-clearnet one: no "display" link). */
	readonly avatars: boolean;
	readonly max_votes: number;
	readonly producing_window_days: number;
	readonly missed_window_hours: number;
	/** Producing witnesses first, by stars; then the rest by rank. */
	readonly witnesses: readonly WitnessRow[];
}

export interface WitnessVotesResponse {
	readonly account: string;
	readonly votes: readonly string[];
	/** Votes through this proxy; the account's own votes do not count then. */
	readonly proxy: string | null;
	readonly max_votes: number;
}

// ─── Chat ciphertext ───────────────────────────────────────────────

export interface ChatMessageRecord {
	readonly id: number;
	readonly sender: string;
	readonly recipient: string;
	readonly ciphertext: string; // base64 opaque
	readonly header: unknown; // ECIES envelope header (ephemeral_pub, nonce, client_tag — opaque to indexer; see ADR-0015)
	readonly created_at: string;
	/** Blurt transaction id of the custom_json op that anchored this
	 *  message on-chain — the immutable, signed, publicly-verifiable
	 *  proof of authorship + time. Present on all messages served by a
	 *  later indexer; optional so older clients/instances still type-
	 *  check. Consumed by the chat PDF export for on-chain evidence. */
	readonly source_trx_id?: string;
	/** the order this message is about, or null. The inbox threads
	 *  conversations by it and the transcript filters on it, so a reply about
	 *  order A never appears in the discussion about order B. Optional so an
	 *  older instance that doesn't send it still type-checks. */
	readonly order_permlink?: string | null;
}

export interface ChatHistoryResponse {
	readonly items: readonly ChatMessageRecord[];
	readonly next_cursor: string | null;
}

// ─── Operators (Phase 5b scaffolding) ──────────────────────────────
// Shape-stable types — the wire contract is independent of the
// open ADR-0013 questions (fee amount, referrer mechanism, split
// %). Those questions govern *how* rows are populated, not what
// columns are returned.

/** Per-operator figures since inception (v1.21.8: every operator — see
 *  apps/indexer/src/indexer/operatorStats.ts). */
export interface OperatorStats {
	/** BLURT that reached the operator's fees account in Morphit fee payments
	 *  (listing, first-contact, featured-slot). From chain data alone: the
	 *  same on every node. */
	readonly cumulative_blurt_earned: number;
	/** Orders carrying the operator's tag whose fee this node holds as paid
	 *  (verified, or verified by attestation). This node's own count: nodes
	 *  can differ a little. */
	readonly total_orders_attributed: number;
}

/** One operator in the public directory. Fields correspond 1:1
 *  with the `operators` table, plus its fees account and stats. */
export interface OperatorRecord {
	readonly account: string;
	readonly tag: string;
	readonly display_name: string;
	readonly contact_url: string | null;
	readonly registered_at: string;
	readonly is_active: boolean;
	/** The fees account it registered on chain most recently, or null
	 *  (v1.21.8; absent from older indexers). */
	readonly fee_account?: string | null;
	/** From v1.21.8, present for every operator the indexer has counted
	 *  (absent for one registered since the last count, and for all until
	 *  the first count after the upgrade or a restore); an older indexer
	 *  omitted it for an operator with nothing attributed. */
	readonly stats?: OperatorStats;
}

export interface OperatorsResponse {
	readonly operators: readonly OperatorRecord[];
}

// ─── Chat identity (ADR-0015) ──────────────────────────────────────

/** Response from GET /v1/chat-identity/:account.
 *
 *  Published X25519 chat public key for an account, derived per
 *  ADR-0015 (BLAKE2b(posting_priv, info="morphit-chat-v1/identity/...")
 *  then X25519-clamped). Senders use this to encrypt messages to
 *  the account via ECIES-style per-message keys.
 *
 *  The `source_block_num` and `source_trx_id` fields identify the
 *  on-chain `morphit_chat_identity_v1` op that established this
 *  pubkey. Clients implementing the chain-anchored TOFU defense
 *  (ADR-0015 §S2) pin this triple per peer and re-verify the op
 *  directly against a Blurt RPC if the indexer ever returns a
 *  different reference, defending against an indexer that swaps
 *  chat_pub values to MITM chat content. */
export interface ChatIdentityResponse {
	readonly account: string;
	/** Base64-encoded 32-byte X25519 public key. */
	readonly chat_pub: string;
	readonly source_block_num: number;
	readonly source_trx_id: string;
	readonly updated_at: string;
}

// ─── Conversations list ────────────────────────────────────────────

/** The order a conversation thread is about, if any.
 *
 *  Derived (server-side, `apps/indexer/src/api/conversations.ts`): the
 *  inbox has one item per (peer, `order_permlink`) thread, and this is
 *  the order that thread's permlink names.  `account` is the order's
 *  OWNER, which is EITHER party — the caller or the peer, whoever owns
 *  an order with that permlink (the op validator only accepts a
 *  permlink naming an order one of the two owns; the peer's order is
 *  preferred if both do).  It is not always the recipient: a reply in
 *  a thread about your own order is sent BY the owner.  The fiat band
 *  fields feed the shared `orderTitleParts`
 *  helper so the client renders the same "I'm buying 500 MXN or more
 *  worth of BLURT" sentence used everywhere else.  `null` on the
 *  parent when the conversation references no order. */
export interface ConversationOrderRef {
	/** Order permlink (link target: /@{account}/{permlink}). */
	readonly permlink: string;
	/** Order owner account — either party to the thread, not always the
	 *  message recipient. */
	readonly account: string;
	/** 'buy' | 'sell'. */
	readonly side: string;
	/** Asset ticker (BLURT, BTC, …). Never translated. */
	readonly asset: string;
	/** Fiat/quote currency the amount band is denominated in. */
	readonly fiat_currency: string;
	/** Minimum trade size, in fiat. null = no lower bound. */
	readonly amount_min: number | null;
	/** Maximum trade size, in fiat. null = no upper bound. */
	readonly amount_max: number | null;
	/** 'live' | 'cancelled' | 'expired'. The inbox renders it beside the
	 *  "RE: <title>" subline, so a conversation about a dead order says so
	 *  without the user having to open it. */
	readonly status: string;
	/** v1.21.17: what the order settles in — its payment-method ids (crypto
	 *  orders: `pay_xmr`, `paypal` …) and, for a barter order, the accepted
	 *  coins and its own title — so the inbox subject is the full sentence.
	 *  Optional because an indexer older than v1.21.17 does not send them
	 *  (the web app talks to its own instance, which ships with it). */
	readonly payment_methods?: readonly string[];
	readonly accepted_assets?: readonly string[] | null;
	readonly specific_barter_title?: string | null;
	/** v1.24.18: off the public orderbook while its owner trades on it. */
	readonly in_trade?: boolean;
}

/** One peer the account has a chat history with. */
export interface ConversationSummary {
	readonly peer: string;
	readonly last_message_at: string;
	readonly message_count: number;
	/** v1.7.5 — was the most recent message in this thread sent BY the caller?
	 *
	 *  A thread whose last word is your own has nothing waiting to be read, on ANY
	 *  device. Without this the client can only compare `last_message_at` against
	 *  a LOCAL read cursor, so a message you send from your laptop marks the
	 *  thread unread on your phone — your own words, nagging you.
	 *
	 *  Optional so an older instance still type-checks; absent is treated as
	 *  "unknown", which falls back to the old timestamp-only rule rather than
	 *  silently marking everything read. */
	readonly last_message_is_mine?: boolean;
	/** The order THIS THREAD is about, or null when it cites none.
	 *  Frontend renders it as a "RE: <linked title> (Live)" subline
	 *  under the peer's handle; an order-less thread gets no subline. */
	readonly order: ConversationOrderRef | null;
}

/* items are DISCUSSIONS, not people. The same `peer` may appear several
 * times, once per order discussed plus once for an order-less thread, so `peer`
 * alone is not a unique key. Key a list on `(peer, order?.permlink ?? null)`. */

/** Response from GET /v1/conversations/:account. Items sorted by
 *  `last_message_at` descending — most recent conversation first.
 *
 *  Unread tracking: for cross-device correctness clients should
 *  merge this response with GET /v1/chat-read-state/:account
 *  (the on-chain read receipts). Offline-first fallback is local
 *  `readState` (localStorage). */
export interface ConversationsResponse {
	readonly account: string;
	readonly items: readonly ConversationSummary[];
}

// ─── Order counterparties (feedback gate) ────────────────

/** One candidate trade partner for an order: someone who messaged the
 *  order owner naming this order. `reviewable` is true iff the owner may
 *  leave feedback on this peer for this order (≥2 messages each way over
 *  ≥15 minutes AND the pair is not flagged for suspicious reciprocity).
 *  It does not say which condition failed, but the conversation is public,
 *  so `false` on a qualifying conversation reveals the flag. See
 *  GET /v1/orders/:owner/:permlink/counterparties. */
export interface OrderCounterparty {
	readonly peer: string;
	readonly reviewable: boolean;
}

/** Response from GET /v1/orders/:owner/:permlink/counterparties. */
export interface OrderCounterpartiesResponse {
	readonly owner: string;
	readonly permlink: string;
	readonly items: readonly OrderCounterparty[];
}

/** Response from GET /v1/orders/:owner/counterparty_lists?permlinks=a,b,…
 *  (at most 50 orders, each list at most 50 peers): every named order's list,
 *  as the single read returns it (empty when nobody wrote about it). */
export interface OrderCounterpartyListsResponse {
	readonly owner: string;
	readonly lists: Readonly<Record<string, readonly OrderCounterparty[]>>;
}

// ─── Chat read state (on-chain read receipts, Phase B inbox) ─────

/** One (peer, last_read_at) pair for a given reader, derived from
 *  the reader's `morphit_chat_read_v1` op history. A message with
 *  `created_at <= last_read_at` is considered read. */
export interface ChatReadStateEntry {
	readonly peer: string;
	readonly last_read_at: string;
	/** WHICH discussion this ack is for: the order's permlink, `''` for
	 *  the thread that cites no order, or `'*'` for a legacy peer-wide ack.
	 *  Optional so a client still type-checks against an older instance,
	 *  where every ack was peer-wide by construction. */
	readonly order_permlink?: string;
}

/** Response from GET /v1/chat-read-state/:account. Items sorted
 *  by `last_read_at` descending (most recently-read conversations
 *  first). See `apps/web/src/lib/chat/readState.ts` on the client
 *  for the offline-first companion. */
export interface ChatReadStateResponse {
	readonly account: string;
	readonly items: readonly ChatReadStateEntry[];
}

/** GET /v1/chat-folders/:account — the account's ENCRYPTED chat folder
 *  organization blob, or `enc: null` if never saved. The
 *  blob is opaque ciphertext, decrypted client-side with a posting-key-derived
 *  key. */
export interface ChatFoldersResponse {
	readonly account: string;
	readonly enc: string | null;
	readonly updated_at: string | null;
}

/** GET /v1/settings/:account — the account's ENCRYPTED settings blob
 *  (v1.5.0 settings-to-chain mirroring), or `enc: null` if never saved. The
 *  blob is opaque ciphertext, decrypted client-side with a posting-key-
 *  derived key. Same shape as ChatFoldersResponse. */
export interface UserSettingsResponse {
	readonly account: string;
	readonly enc: string | null;
	readonly updated_at: string | null;
}

// ─── Block list (Finding H layer 1) ───────────────────────────────
// One entry per account the owner has currently blocked. Rows with
// state='unblocked' are omitted server-side; this type represents
// the CURRENT block list, not an audit history.

export interface BlockEntry {
	/** Account the owner has blocked. */
	readonly blocked: string;
	/** Blurt block number where the ORIGINAL block decision
	 *  landed. Stays fixed across unblock/re-block cycles. */
	readonly since_block_num: number;
	/** Blurt transaction id of the ORIGINAL block decision.
	 *  Usable as `blocks.blurtwallet.com/tx/<trx_id>` for audit. */
	readonly since_trx_id: string;
	/** Block time of the original block decision. ISO 8601. */
	readonly created_at: string;
	/** Block time of the most-recent state change. ISO 8601. */
	readonly updated_at: string;
}

export interface BlocksResponse {
	readonly account: string;
	readonly items: readonly BlockEntry[];
}

// ─── Chat admission (Finding H layer 2) ───────────────────────────
// Derived state for the frontend's "can I message this person?"
// check when opening a new conversation.

export type ChatAdmissionReason = 'prior_exchange' | 'fee_paid' | 'none';

export interface ChatAdmissionResponse {
	readonly me: string;
	readonly peer: string;
	readonly admitted: boolean;
	readonly reason: ChatAdmissionReason;
}

// ─── Attestor eligibility (Finding I) ─────────────────────────────
// Fee-attestation gating to prevent sybil self-verification of
// BTC/XMR orders. An attestor must meet loyalty + age thresholds
// under the active phase rule.

export type AttestorEligibilityReason =
	// eligible outcomes
	| 'loyalty'
	| 'age'
	| 'both'
	// ineligible outcomes
	| 'insufficient_loyalty_and_young_account'
	| 'insufficient_loyalty'
	| 'young_account'
	| 'account_not_found';

export interface AttestorEligibilityResponse {
	readonly account: string;
	readonly phase: 'launch' | 'steady';
	readonly eligible: boolean;
	readonly reason: AttestorEligibilityReason;
	readonly loyalty_blurt: number;
	readonly age_days: number;
	readonly missing_loyalty_blurt: number;
	readonly days_until_eligible: number | null;
}

// ─── Stranger-fee quote ────────────────────────────────────────────
// Pre-quote endpoint that the frontend calls when opening the
// pay-to-message modal. The price is per-sender and escalates
// (doubles) for each first-contact fee paid in the last 5
// minutes, capped at 128× base (= 640 BLURT). Frontend uses the
// multiplier + recent_count to render a warning banner so the
// user knows the cost BEFORE they sign.
export interface StrangerFeeQuoteResponse {
	readonly account: string;
	/** Base price in BLURT — the floor every sender starts at.
	 *  Provided so the UI can show "doubled from 5 BLURT because
	 *  you've messaged N strangers recently." */
	readonly base_price_blurt: number;
	/** Current price the sender's NEXT first-contact fee will
	 *  cost, in BLURT. */
	readonly price_blurt: number;
	/** 1, 2, 4, ..., 128. */
	readonly multiplier: number;
	/** How many of the sender's stranger-fee payments fall in
	 *  the sliding window. */
	readonly recent_count: number;
	/** Length of the sliding window in minutes. */
	readonly window_minutes: number;
	/** True iff the multiplier has reached its ceiling. */
	readonly capped: boolean;
	/** The ceiling itself, for context. */
	readonly max_multiplier: number;
}

// ─── Trade payment check ───────────────────────────────────────────
// GET /v1/payment-check?asset=btc|xmr&txid=<64 hex>&address=<addr>
//   [&tx_key=<64×n hex, n = 1..17>, XMR only and required there]
// GET /v1/payment-check?asset=hive|steem&txid=<40 hex>&address=<account>
//   [&memo=<the ask's memo>]  (v1.24.0; asked of those chains' API nodes)
// The seller's screen in a crypto-for-crypto trade polls this to see
// whether the buyer's BTC / XMR payment reached the address shared in
// the chat, and how deep it is. 400 on a malformed query, 429 past the
// `payment-check` rate-limit tier. Answers are display-only.

export type PaymentCheckAsset = 'btc' | 'xmr' | 'hive' | 'steem';

/** The query, as sent. `tx_key` only for XMR: the transaction key the
 *  wallet shows for the sent transaction, as shown — the main key, or the
 *  main key followed by one additional key per output (64 hex each) when
 *  the transaction has additional keys. Surrounding whitespace is
 *  ignored. */
export interface PaymentCheckQuery {
	readonly asset: PaymentCheckAsset;
	readonly txid: string;
	readonly address: string;
	readonly tx_key?: string;
	/** v1.24.0 — HIVE / STEEM only: the ask's memo (6-32 of a-z0-9). */
	readonly memo?: string;
}

interface PaymentCheckCommon {
	readonly asset: PaymentCheckAsset;
	/** The txid asked about, lowercase. */
	readonly txid: string;
	/** Depth at which the payment counts as confirmed: 3. */
	readonly required_confirmations: number;
	/** When the explorers gave this answer (ISO). It can be older than
	 *  the request: a recent answer is reused, and kept while a re-check
	 *  gets no answer. */
	readonly checked_at: string;
	/** (v1.23.2) Seconds since `checked_at`, by this instance's clock — so a
	 *  browser whose clock is off can still tell how old the answer is. */
	readonly age_seconds?: number;
}

/** 200 body, discriminated by `status`:
 *   - `found`: the explorers agree the transaction exists. `amount` is
 *     what it pays to the address, in coin units as a decimal string
 *     ("0" when nothing goes there: a wrong address, an XMR key that
 *     proves nothing, or a BTC transaction that spends from the address —
 *     its owner's own spend, whose change is no payment); `confirmations`
 *     is a lower bound, 0 = mempool; `tx_time` (v1.21.17) is the ISO time
 *     of the block holding the transaction, the earliest the agreeing
 *     explorers give when their times agree — null when none of them puts it
 *     in a block with a time (treat null as "not known yet"), or when their
 *     times cannot both be true, which `tx_time_disputed: true` says (the
 *     payment cannot be dated here); both absent from an older instance;
 *   - `not_found`: enough explorers positively said "no such
 *     transaction" (for XMR also: the key was refused);
 *   - `unavailable`: no agreed answer yet (explorers down, disagreeing,
 *     or still being asked) — ask again. */
export type PaymentCheckResponse =
	| (PaymentCheckCommon & {
			readonly status: 'found';
			readonly amount: string;
			readonly confirmations: number;
			readonly tx_time?: string | null;
			readonly tx_time_disputed?: true;
			/** v1.24.0 — HIVE / STEEM asked with a memo: a transfer in this
			 *  transaction reached the account without it (`amount` counts only
			 *  those that carry it). */
			readonly memo_mismatch?: true;
	  })
	| (PaymentCheckCommon & {
			readonly status: 'not_found' | 'unavailable';
			readonly amount: null;
			readonly confirmations: null;
			readonly tx_time?: null;
	  });

// ─── Error envelope ────────────────────────────────────────────────
// Every non-2xx response from the indexer returns this shape.

export interface ErrorResponse {
	readonly status: 'error';
	readonly code: ErrorCode;
	readonly message: string;
}

export type ErrorCode =
	| 'not_found'
	| 'bad_request'
	| 'rate_limited'
	| 'internal'
	| 'service_starting'; // indexer still doing initial sync

// ─── Instance branding (Phase D) ───────────────────────────────────

/** /v1/instance response.  Returns this Morphit instance's
 *  per-operator branding for the frontend to display.  All
 *  fields are nullable — the frontend has hardcoded fallbacks
 *  for unbranded instances.  Cached client-side for 5 minutes.*/
export interface InstanceResponse {
	readonly name: string | null;
	readonly tagline: string | null;
	readonly contact_url: string | null;
	readonly alt_networks: {
		readonly tor: string | null;
		readonly lokinet: string | null;
		/** I2P long-form b32 address (`<base32>.b32.i2p`). */
		readonly i2p_b32: string | null;
		/** I2P human-readable name (`something.i2p`). */
		readonly i2p_name: string | null;
		/** ENS .eth name (`something.eth`). */
		readonly ens: string | null;
		/** Deprecated legacy single field.  Pre-2026-05 indexers
		 *  populated this; post-2026-05 indexers leave it `null`
		 *  in favor of the explicit two-field form.  Kept on the
		 *  wire for one release cycle so this client can talk to
		 *  legacy indexers. */
		readonly i2p?: string | null;
		readonly nostr: string | null;
	};
	readonly fee_recipient: string;
	/** v1.20.0 (G1) — true when fee_recipient is the canonical treasury or
	 *  matches this operator's on-chain registration; false when it is not
	 *  registered; null when the indexer could not tell. Absent on older indexers. */
	readonly fee_recipient_registered?: boolean | null;
	readonly relay_account: string;
	/** v1.16.1 — this instance proved zero clearnet use (every private-transport leg). */
	readonly clearnet_eliminated: boolean;
	/** v1.16.1 — legs still preventing elimination (empty ⇔ eliminated). Operator
	 *  diagnostic, sent only to a local caller (X-Morphit-Local-Health: 1). */
	readonly clearnet_eliminated_missing?: readonly string[];
	/** v1.23.3 — this instance fetches accounts' Blurt profile pictures for its
	 *  pages (/v1/avatars); false on a hidden-only instance. Absent on older
	 *  indexers (then treated as false). */
	readonly blurt_pictures?: boolean;
	/** Backlog item 5 — operator earnings.  When non-null,
	 *  the frontend includes this on every order op as
	 *  `operator_tag`, and the indexer credits 90% of BLURT-paid
	 *  listing fees to the operator who registered this tag.
	 *  When null (unbranded instance), orders go out without
	 *  attribution and the treasury keeps 100%.  Optional in
	 *  the response — older indexer builds (pre-v27 schema) omit
	 *  the field, in which case the frontend treats it as null. */
	readonly operator_tag?: string | null;
	/** Optional SEO override (task #4).  All fields nullable;
	 *  null means "use bundled i18n default."  Operators with
	 *  curated audiences set these to override homepage SEO
	 *  copy without forking the frontend. */
	readonly seo?: {
		readonly title: string | null;
		readonly description: string | null;
		readonly keywords: string | null;
		/** optional Twitter/X handle for twitter:site
		 *  card attribution.  Older indexer builds (older) omit
		 *  the field; frontend treats absence as null. */
		readonly twitter_site?: string | null;
	};
	/** Frontend chat-link URL templates.  Optional —
	 *  older indexer builds (older) omit the field; in that
	 *  case the frontend uses its bundled defaults (mempool.space
	 *  for BTC, xmrchain.net for XMR).  When present, each field
	 *  is either a `https://…/{txid}…` template or null (meaning
	 *  "use the bundled default for this asset"). */
	readonly chat_link_urls?: {
		readonly btc: string | null;
		readonly xmr: string | null;
		/** BCH chat-link explorer URL override.
		 *  Optional; older indexer builds (older-cp21) omit
		 *  the field.  When present, either an `https://…/{txid}…`
		 *  template (operator override) or null (use bundled
		 *  blockchair.com/bitcoin-cash default). */
		readonly bch?: string | null;
		/** LTC chat-link explorer URL override.
		 *  Same pattern as BCH.  Bundled default:
		 *  litecoinspace.org.  Optional for back-compat with pre-
		 *  indexers.
		 *
		 *  CP33 NOTE: this field was MISSING from the indexer-
		 *  client mirror until a later fix — a later change shipped the indexer-
		 *  side InstanceResponse with `ltc: string | null` but
		 *  never extended this mirror.  the "4 canonical
		 *  wire-format surface" sweep caught the USDT analog
		 *  but didn't notice LTC.  Closed in
		 *  as CODE-4. */
		readonly ltc?: string | null;
		/** DASH chat-link explorer URL override.
		 *  Same pattern as BCH/LTC.  Bundled default:
		 *  insight.dash.org.  Optional for back-compat with
		 *  older indexers.
		 *
		 *  CP33 NOTE: same wire-format-asymmetry as LTC above —
		 *  A later change shipped the indexer side without extending this
		 *  mirror.  Closed as CODE-4. */
		readonly dash?: string | null;
		/** DOGE chat-link explorer URL override.
		 *  Same pattern as BCH/LTC/DASH (single-network mainnet).
		 *  Bundled default: blockchair.com/dogecoin.  Optional
		 *  for back-compat with older indexers. */
		readonly doge?: string | null;
		/** ZEC chat-link explorer URL override.
		 *  Same pattern as BCH/LTC/DASH/DOGE (single-network
		 *  mainnet).  Bundled default:
		 *  mainnet.zcashexplorer.app.  Optional for back-compat
		 *  with older indexers. */
		readonly zec?: string | null;
		readonly arrr?: string | null;
		readonly dcr?: string | null;
		readonly sol?: string | null;
		readonly eth?: string | null;
		readonly xrp?: string | null;
		readonly ecx?: string | null;
		readonly hive?: string | null;
		readonly steem?: string | null;
		readonly bts?: string | null;
		/** USDT per-network explorer URL overrides.
		 *  Optional sub-map; older indexer builds (older)
		 *  omit this field, in which case the frontend uses its
		 *  bundled defaults from `lib/assets/networks.ts`.  Each
		 *  per-network field is either a `https://…/{txid}…`
		 *  template (operator override) or null (use bundled
		 *  default for that network). */
		readonly usdt?: {
			readonly erc20: string | null;
			readonly trc20: string | null;
			readonly spl: string | null;
			readonly bep20: string | null;
		};
		/** USDC per-network explorer URL overrides.
		 *  Same shape as USDT above with USDC's 4-network set
		 *  (erc20/spl/base/polygon).  BEP-20 intentionally absent
		 *  per ADR-0028 §1 (Binance-Peg + 18-decimal divergence).
		 *  Older indexer builds (older) omit this field; frontend
		 *  defensive-fallback supplies a 4-network null sub-map. */
		readonly usdc?: {
			readonly erc20: string | null;
			readonly spl: string | null;
			readonly base: string | null;
			readonly polygon: string | null;
		};
		/** DAI per-network explorer URL overrides.
		 *  4 networks (all EVM-family): ERC-20 (Ethereum native),
		 *  Polygon, Base, Arbitrum.  No SPL/TRC-20/BEP-20 per
		 *  ADR-0029 §1 (no canonical Maker-issued DAI on those
		 *  chains).  Older indexer builds (older) omit this
		 *  field; frontend defensive-fallback supplies a 4-network
		 *  null sub-map. */
		readonly dai?: {
			readonly erc20: string | null;
			readonly polygon: string | null;
			readonly base: string | null;
			readonly arbitrum: string | null;
		};
	};
	/** Trade-only assets this instance has DISABLED via the
	 *  `MORPHIT_INDEXER_DISABLED_ASSETS` env var (the default-on rule for new assets).
	 *  Wire format: array of uppercase asset tickers (e.g.
	 *  `['USDT']` or `['USDT', 'ARRR']` — both are real working
	 *  ticker values).  Empty array = this
	 *  instance accepts every asset in the canonical registry.
	 *
	 *  Optional in the response — older indexer builds
	 *  (older) omit the field entirely, in which
	 *  case clients should default to an empty array (assume
	 *  no operator-side asset disabling).  Federation
	 *  visibility lets `/run-a-node` and `/operators` surfaces
	 *  render the instance's asset-policy stance so prospective
	 *  users can self-select. */
	readonly disabled_assets?: readonly string[];
	/** Canonical payment-method keys the operator has disabled on
	 *  this instance (e.g. "barter_goods").  The picker + orderbook
	 *  filter hide these; the indexer refuses orders whose methods
	 *  are ALL disabled.  Absent on older indexers → treat as []. */
	readonly disabled_payment_methods?: readonly string[];
	/** public Matrix room alias for user→operator
	 *  contact (format: `#room:server`).  Optional for back-compat
	 *  with older indexers — older instances omit the field
	 *  entirely; clients should treat absent === null === "operator
	 *  did not configure a Matrix contact surface" and hide the
	 *  link.
	 *
	 *  CRITICAL: this field carries a ROOM alias only (#-prefixed).
	 *  It NEVER carries the operator's private alert MXID
	 *  (@-prefixed) — that lives only in the operator's
	 *  matrix-bot env (MORPHIT_MATRIX_BOT_ALERT_MXID) and is not
	 *  API-exposed.  See OPERATIONS.md §16 routing-alerts-elsewhere
	 *  + Memory's @user:server vs #room:server rule. */
	readonly operator_matrix_room?: string | null;
}

/** The client's mirror carries one chat-link setting per coin with a chain of its
 *  own, like the indexer's — checked against the canonical registry. */
export const CHAT_LINK_URLS_ARE_THE_NATIVE_COINS: SameTickerSet<
	Exclude<keyof NonNullable<InstanceResponse['chat_link_urls']>, 'usdt' | 'usdc' | 'dai'>,
	Lowercase<NativeCoinTicker>
> = true;

// ─── Federation directory (Phase D.5) ──────────────────────────────

/** Status of a federation peer at last probe. */
export type InstanceProbeStatus =
	| 'good' // healthy, recent activity (or new-grace)
	| 'quiet' // healthy but no orderbook activity in 7d
	| 'syncing' // reachable + health 'ok' but chain-lag over threshold (catching up)
	| 'stale' // /v1/health degraded or malformed (a real problem)
	| 'clearnet_blocked' // clearnet unreachable but the operator is alive on-chain — censored, not down
	| 'unreachable' // HTTP fetch failed
	| 'mismatch' // origin reachable but relay_account mismatched
	| 'never'; // queued but probe scheduler hasn't run yet

/** One entry in /v1/instances response. */
export interface InstanceDirectoryEntry {
	readonly origin: string;
	readonly operator_account: string;
	readonly operator_tag: string | null;
	readonly operator_display_name: string | null;
	readonly name: string | null;
	readonly tagline: string | null;
	readonly contact_url: string | null;
	/** v1.16.1 — the peer proved zero clearnet use (every private-transport leg).
	 *  Drives the strong "Zero use of clearnet internet" directory label. */
	readonly clearnet_eliminated: boolean;
	readonly alt_networks: {
		readonly tor: string | null;
		readonly lokinet: string | null;
		/** I2P long-form b32 address (`<base32>.b32.i2p`). */
		readonly i2p_b32: string | null;
		/** I2P human-readable name (`something.i2p`). */
		readonly i2p_name: string | null;
		/** ENS .eth name (`something.eth`). */
		readonly ens: string | null;
		/** Deprecated legacy single field.  Frontends should
		 *  prefer i2p_b32 + i2p_name; this is preserved for
		 *  one release cycle. */
		readonly i2p: string | null;
		readonly nostr: string | null;
	} | null;
	readonly status: InstanceProbeStatus;
	readonly registered_at: string;
	readonly last_probed_at: string | null;
	readonly indexed_block: number | null;
	readonly chain_lag_sec: number | null;
	readonly consecutive_failures: number;
}

/** /v1/instances response — the federation directory. */
export interface InstanceDirectoryResponse {
	readonly version: 1;
	readonly directory_updated_at: string;
	readonly instances: readonly InstanceDirectoryEntry[];
}
