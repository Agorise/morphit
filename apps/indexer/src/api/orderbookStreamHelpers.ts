/**
 * Morphit indexer — orderbook-stream pure helpers.
 *
 * Extracted out of orderbookStream.ts so they're testable in
 * environments where the Hono runtime isn't installed (the
 * tsx smoke runner).  The Hono SSE wiring stays in
 * orderbookStream.ts; this file is platform-independent
 * pure functions.
 *
 * The zod query schema also lives in orderbookStream.ts (not
 * here) because the smoke runner doesn't have zod installed
 * and the schema is only used by the HTTP route layer.  This
 * module exposes a plain TS interface for the same shape.
 *
 * Mirror of the instancesStream / instancesStreamHelpers split.
 */

import { cryptoFacingSideWhere, escapeLike } from '$api/shared';
import { locallyShownSql } from '$api/localHiding';
import { reputationScoreOfRow, reputationScoreSql } from '$api/reputationJoin';
import type { AssetTicker } from '@morphit/asset-registry';
import { isOrderLang } from '@morphit/operator-config';
import { sanitizeStoredProfileMetadata } from '$indexer/handlers/profile';

/** Filter shape accepted by the orderbook-stream WHERE-clause
 *  builder.  Mirrors the zod schema in orderbookStream.ts but
 *  is a plain TS interface so the smoke runner doesn't need
 *  zod installed. */
export interface OrderbookStreamQuery {
	/** v1.7.0 — watch ONE order. The order detail page subscribes with both, so it
	 *  gets a one-row snapshot and only that order's events, instead of every
	 *  order the trader has live.
	 *
	 *  Not a privacy widening: everything reachable through this filter is already
	 *  public via REST `/v1/orderbook` and the page the user is looking at. It's a
	 *  narrowing — the same rows, fewer of them. All the existing predicates (live,
	 *  fee-verified, unexpired, operator block list) still apply, because they're
	 *  built before these and this shares that one chokepoint. */
	account?: string;
	permlink?: string;
	asset?: AssetTicker;
	/** The traded asset's network (multi-network assets only store one). */
	asset_network?: string;
	side?: 'buy' | 'sell';
	fiat_currency?: string;
	location_region?: string;
	payment_methods?: string;
	/** Comma-separated order language codes: only orders tagged with one of them
	 *  (untagged orders do not match a language filter). */
	langs?: string;
	/** Needs the caller to join reputationJoin's tradeCountJoin as `tc`. */
	min_trades?: number;
	/** Display order (REST and the stream's snapshot); not a filter. */
	sort?: 'recent' | 'rating' | 'trades';
}

/** ORDER BY for an orderbook sort. Tiebreakers are always updated_at DESC,
 *  account ASC, permlink ASC (what makes cursor seeks deterministic). The
 *  rating sort goes by the trust score the cards show (from the feedback
 *  aggregate `f`), then the number of reviews; trades by the trade count
 *  (`tc`). The REST cursor seek must compare the same expressions. */
export function orderbookOrderBy(sort: 'recent' | 'rating' | 'trades' = 'recent'): string {
	if (sort === 'rating') {
		return `${reputationScoreSql('f')} DESC NULLS LAST, COALESCE(f.c, 0) DESC, o.updated_at DESC, o.account ASC, o.permlink ASC`;
	}
	if (sort === 'trades') {
		return 'COALESCE(tc.c, 0) DESC, o.updated_at DESC, o.account ASC, o.permlink ASC';
	}
	return 'o.updated_at DESC, o.account ASC, o.permlink ASC';
}

export interface OrderbookStreamRow {
	account: string;
	permlink: string;
	side: 'buy' | 'sell';
	asset: AssetTicker;
	/** Null for single-network assets. */
	asset_network: string | null;
	fiat_currency: string;
	amount_min: string | null;
	amount_max: string | null;
	price_model: unknown;
	location_region: string | null;
	payment_methods: string[];
	/** accepted crypto set for a BARTER order; null for crypto assets. */
	accepted_assets: string[] | null;
	specific_barter_title: string | null;
	terms: string | null;
	lang: string | null;
	fee_method: 'blurt' | 'waived_first_buy' | 'btc' | 'xmr' | null;
	feedback_count: number;
	/** v1.23.5 — the counted reviews' weight (a repeat trade's review weighs
	 *  half): the composite score's count. */
	feedback_weight: number;
	/** REAL completed trades (both sides credited), sock-puppet
	 *  filtered. A DIFFERENT number from feedback_count: a trade nobody
	 *  reviewed counts here and not there. The order card reads this; an
	 *  endpoint that omits it silently renders "no trades". */
	trade_count: number;
	weighted_rating: string | null;
	/** MAX(created_at) of included feedback — recency factor for the
	 *  composite reputation score. NULL when no included feedback. */
	last_feedback_at: Date | null;
	/** v1.24.10: the rise cap's inputs (reputationScoreOfRow). */
	feedback_weight_prev?: number;
	weighted_rating_prev?: string | null;
	last_feedback_at_prev?: Date | null;
	is_new_trader: boolean;
	engagement_24h: number;
	/** accounts.first_trade_complete_at — earliest completed trade (from
	 *  2026-11-01 blocks: on the account's own paid listing, see
	 *  handlers/feedback.ts); NULL when none. Drives "N trades since
	 *  {month}" on order cards. */
	first_trade_complete_at: Date | null;
	/** Primary posting public key for the display-only card identity
	 *  anchor. NULL when not captured yet. */
	posting_pubkey: string | null;
	display_name: string | null;
	profile_json_metadata: unknown;
	created_at: Date;
	updated_at: Date;
	expires_at: Date | null;
}

/** Convert a DB row to the wire shape the frontend expects — THE orderbook
 *  card mapper: the REST page (orderbook.ts) and the stream both use it, so a
 *  streamed snapshot, which replaces the REST rows on the page, carries every
 *  field they did (it used to drop asset_network, lang and the inline
 *  identity, so cards lost their name and avatar a moment after load).
 *  Numerics arrive from pg as strings (NUMERIC type guards
 *  precision); we coerce to JS number here because the wire
 *  format is JSON.  Loss of precision past ~15 digits is
 *  acceptable for the user-facing amount range; the source
 *  of truth (chain) preserves full precision. */
export function rowToWire(r: OrderbookStreamRow): Record<string, unknown> {
	return {
		account: r.account,
		permlink: r.permlink,
		// the SSE twin of the REST fix. buildWhereClauses
		// guarantees o.status = 'live', so this is always 'live', BUT the mapping
		// omitted it — so every streamed order arrived with status=undefined. The
		// frontend guard isOrderLive(o) = (o.status === 'live' && !expired) then
		// filtered EVERY snapshot/upsert row out of visibleItems, so the live
		// orderbook rendered empty even though the rows were present in `items`.
		// REST rows carried status='live' and showed; the status-less snapshot
		// replaced them and they vanished — the real "flash then vanish".
		status: 'live' as const,
		side: r.side,
		asset: r.asset,
		asset_network: r.asset_network ?? null,
		fiat_currency: r.fiat_currency,
		amount_min: r.amount_min === null ? null : Number(r.amount_min),
		amount_max: r.amount_max === null ? null : Number(r.amount_max),
		price_model: r.price_model,
		location_region: r.location_region,
		payment_methods: r.payment_methods,
		accepted_assets: r.accepted_assets ?? null,
		specific_barter_title: r.specific_barter_title ?? null,
		terms: r.terms,
		lang: r.lang ?? null,
		fee_method: r.fee_method,
		feedback_count: r.feedback_count,
		trade_count: r.trade_count,
		weighted_rating: r.weighted_rating === null ? null : Number(r.weighted_rating),
		reputation_score: reputationScoreOfRow(r),
		is_new_trader: r.is_new_trader,
		engagement_24h: r.engagement_24h,
		first_trade_at:
			r.first_trade_complete_at === null ? null : r.first_trade_complete_at.toISOString(),
		posting_pubkey: r.posting_pubkey ?? null,
		display_name: r.display_name ?? null,
		// Stored before the profile rules tightened? Served without failing fields.
		profile_json_metadata:
			r.profile_json_metadata == null
				? null
				: sanitizeStoredProfileMetadata(r.profile_json_metadata),
		created_at: r.created_at.toISOString(),
		updated_at: r.updated_at.toISOString(),
		expires_at: r.expires_at === null ? null : r.expires_at.toISOString()
	};
}

/** THE orderbook WHERE-clause builder: the REST page
 *  (orderbook.ts), the live stream and the RSS/Atom/JSON feeds
 *  (rssOrderbookHandlers.ts) all call it, so the same filters
 *  select the same orders everywhere. Produces a list of clauses
 *  to be AND-joined plus the parameter list to bind. startIndex
 *  is for callers that have already bound earlier params (e.g.,
 *  the per-row lookup binds account+permlink as $1,$2 then
 *  passes startIndex=2). Invalid payment_methods / langs tokens
 *  are dropped here; the REST route rejects them first. */
export function buildWhereClauses(
	q: OrderbookStreamQuery,
	startIndex = 0,
	operatorAccount = ''
): { where: string[]; params: unknown[] } {
	const where: string[] = [
		`o.status = 'live'`,
		// v1.24.18: its owner is trading on it (handlers/orderInTrade.ts).
		`NOT o.in_trade`,
		`o.fee_status IN ('verified', 'verified_by_attestation')`,
		// BATCH19A-orderbook-1 (2026-05-02 audit): exclude
		// past-expires_at orders.  See orderbook.ts and audit
		// BATCH19A-orderbook-1 for full
		// rationale.  Note: SSE clients re-evaluate this
		// predicate on every snapshot and on every per-row
		// lookup, so an order silently fades when its
		// expires_at passes — no event is emitted, but the
		// next snapshot won't include it.
		`(o.expires_at IS NULL OR o.expires_at > NOW())`
	];
	const params: unknown[] = [];
	const p = (v: unknown): string => {
		params.push(v);
		return `$${startIndex + params.length}`;
	};

	// beta5 — instance-local block: never surface (snapshot, live emit,
	// or fallback poll) a listing from an account this operator blocked.
	// buildWhereClauses is the single chokepoint for all three SSE
	// paths, so the live stream can't leak a blocked account's new order.
	// The `operatorAccount` param is config.operatorAccountName — the
	// per-instance operator that operatorBlock.ts keys blocks under (NOT
	// officialAccountName, the federation-wide release-signer
	// renamed this param from the misleading `officialAccount`). Skipped
	// only when no account is supplied (direct unit calls).
	if (operatorAccount !== '') {
		where.push(
			`NOT EXISTS (SELECT 1 FROM operator_blocks ob WHERE ob.operator = ${p(operatorAccount)} AND ob.blocked = o.account AND ob.state = 'blocked')`
		);
	}
	// What this instance switched off (assets, payment methods) is hidden
	// here, on every path this builder serves (api/localHiding.ts).
	const shown = locallyShownSql('o');
	if (shown !== null) where.push(shown);

	// v1.7.0 — exact-match, parameterised like every other predicate here.
	if (q.account) where.push(`o.account = ${p(q.account)}`);
	if (q.permlink) where.push(`o.permlink = ${p(q.permlink)}`);
	if (q.asset) {
		// v1.8.15 — parity with the REST orderbook.ts asset filter: surface
		// every order INVOLVING the crypto (traded asset OR pays in it via the
		// canonical pay_<ticker> key OR barter-accepts it), so selecting
		// "Tether" also finds a "pays with Tether" order.  BARTER degrades to
		// the plain o.asset match; accepted_assets is NULL-safe.
		const assetParam = p(q.asset);
		const payKey = p(`pay_${q.asset.toLowerCase()}`);
		where.push(
			`(o.asset = ${assetParam} ` +
				`OR EXISTS (SELECT 1 FROM unnest(o.payment_methods) pm WHERE lower(pm) = ${payKey}) ` +
				`OR ${assetParam} = ANY(o.accepted_assets))`
		);
	}
	if (q.asset_network) where.push(`o.asset_network = ${p(q.asset_network)}`);
	// Crypto-facing side filter — BARTER's o.side is the goods direction and
	// flips (see cryptoFacingSideWhere). Must match the snapshot query, or a
	// live-streamed barter order would filter differently..
	if (q.side) where.push(cryptoFacingSideWhere(q.side, p));
	if (q.fiat_currency) {
		const fiats = q.fiat_currency.split(',').map((s) => s.toUpperCase());
		where.push(`o.fiat_currency = ANY(${p(fiats)}::text[])`);
	}
	if (q.location_region) {
		const normalizedRegion = q.location_region.normalize('NFC');
		// v1.8.15 — case-insensitive SUBSTRING (contains) match (was prefix
		// region%), so "zrh" finds "Zürich Zurich ZRH Schweiz Switzerland".
		where.push(
			`o.location_region ILIKE ${p('%' + escapeLike(normalizedRegion) + '%')} ESCAPE '\\'`
		);
	}
	if (q.payment_methods) {
		const methods = q.payment_methods
			.split(',')
			.map((s) => s.trim())
			.filter((s) => s.length > 0 && s.length <= 32)
			.map((s) => s.normalize('NFC').toLowerCase());
		if (methods.length > 0) {
			where.push(
				`EXISTS (SELECT 1 FROM unnest(o.payment_methods) pm WHERE lower(pm) = ANY(${p(methods)}::text[]))`
			);
		}
	}
	if (q.langs) {
		// Only orders written in a chosen language. Untagged orders (lang IS
		// NULL, posted before v1.15.0) do not match a language filter: with them
		// always shown, filtering by one language still listed every older order
		// (morphit.io, v1.21.0). No valid language chosen → no language filter.
		const langs = q.langs
			.split(',')
			.map((s) => s.trim())
			.filter((s) => isOrderLang(s));
		if (langs.length > 0) where.push(`o.lang = ANY(${p(langs)}::text[])`);
	}
	if (typeof q.min_trades === 'number' && q.min_trades > 0) {
		// REAL completed trades (tc.c), not the feedback count: one filter
		// value must select the same traders on every surface.
		where.push(`COALESCE(tc.c, 0) >= ${p(q.min_trades)}`);
	}
	return { where, params };
}

/** SSE frame formatter.  Same shape as the instances stream. */
export function sseEvent(name: string, data: unknown): string {
	return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

// ─── F-6 audit fix: per-orderId fetch serializer ─────────────────

/** State of an in-flight fetch for a particular orderId.
 *  undefined = idle (no work in flight). */
export type FetchState = 'in-flight' | 'in-flight-dirty';

/** Construct a per-orderId serializer.  Guarantees at-most-one
 *  concurrent fetch per orderId; concurrent emits for the same
 *  orderId coalesce into "fetch again on completion."
 *
 *  Returns:
 *    - schedule(orderId): call when an emit arrives.  Idempotent
 *      against in-flight state.
 *    - state: a Map exposed for inspection by tests.  In production
 *      callers should not modify it.
 *
 *  Exposed as a pure helper for testability — the actual fetch
 *  body lives in the SSE handler closure, but the state-machine
 *  decisions don't depend on the fetch body and can be tested
 *  independently. */
export function makeFetchSerializer(
	doFetch: (orderId: string) => Promise<void>,
	isCancelled: () => boolean = () => false
): {
	schedule: (orderId: string) => void;
	state: Map<string, FetchState>;
} {
	const state = new Map<string, FetchState>();
	const schedule = (orderId: string): void => {
		if (isCancelled()) return;
		const current = state.get(orderId);
		if (current === 'in-flight') {
			state.set(orderId, 'in-flight-dirty');
			return;
		}
		if (current === 'in-flight-dirty') {
			return;
		}
		state.set(orderId, 'in-flight');
		void (async () => {
			while (!isCancelled()) {
				try {
					await doFetch(orderId);
				} catch {
					// Caller's doFetch is responsible for its own
					// error handling / logging.  We swallow here to
					// keep the loop alive.
				}
				const s = state.get(orderId);
				if (s === 'in-flight-dirty') {
					state.set(orderId, 'in-flight');
					continue;
				}
				state.delete(orderId);
				return;
			}
			// Cancelled during loop — cleanup left for caller's
			// closure GC; clearing here is cosmetic.
			state.delete(orderId);
		})();
	};
	return { schedule, state };
}
