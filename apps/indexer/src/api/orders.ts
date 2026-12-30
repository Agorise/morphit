/**
 * Morphit indexer — /v1/orders/:account endpoints.
 *
 *   GET /v1/orders/:account             all of an account's orders, any
 *                                       status, paginated (cursor on
 *                                       updated_at DESC, permlink ASC).
 *   GET /v1/orders/:account/sybil_tier  how many of them count toward the
 *                                       Sybil fee tier now (or ?at=).
 *   GET /v1/orders/:account/:permlink   one order (orderByPermlinkRoute).
 *
 * A page that needs one order, or the fee tier, asks for exactly that: reading
 * the newest page of the list and searching it reported a live order as "not
 * found" and under-quoted the fee for an account with more orders than a page.
 * `sybil_tier` cannot collide with a permlink (no underscore in permlinks).
 */

import { Hono } from 'hono';
import { z } from 'zod';

import type { Database } from '$db/pool';
import type { AssetTicker } from '@morphit/asset-registry';
import { decodeCursor, encodeCursor, errorBody, isCursorTime, isAccountName } from '$api/shared';
import { andLocallyShown } from '$api/localHiding';
import {
	tradeCountJoin,
	feedbackAggregateJoin,
	PREVIOUS_SELECT_COLUMNS_SQL,
	reputationScoreOfRow
} from '$api/reputationJoin';
import { validateOrderPermlink } from '$indexer/permlink';
import { countForSybilTier } from '$api/sybilTier';

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 50;

const querySchema = z.object({
	limit: z.coerce.number().int().min(1).max(MAX_LIMIT).optional(),
	cursor: z.string().min(1).max(512).optional()
});

interface Cursor {
	readonly u: string; // updated_at ISO
	readonly p: string; // permlink
}

function narrowCursor(v: unknown): Cursor | null {
	if (typeof v !== 'object' || v === null) return null;
	const o = v as Record<string, unknown>;
	if (typeof o.u !== 'string' || typeof o.p !== 'string') return null;
	if (!isCursorTime(o.u)) return null;
	return { u: o.u, p: o.p };
}

interface OrderRow {
	account: string;
	permlink: string;
	side: 'buy' | 'sell';
	asset: AssetTicker;
	/** the traded asset's network — multi-network assets (USDT/USDC/DAI)
	 *  only; null for every other asset. */
	asset_network: string | null;
	fiat_currency: string;
	amount_min: string | null;
	amount_max: string | null;
	price_model: unknown;
	location_region: string | null;
	payment_methods: string[];
	/** accepted crypto set for a BARTER order; null for crypto assets. */
	accepted_assets: string[] | null;
	/** v1.9.0 — a BARTER order's inline goods label; null for crypto orders. */
	specific_barter_title: string | null;
	terms: string | null;
	/** v1.15.0 — the language the order is written in; null when untagged. */
	lang: string | null;
	status: 'live' | 'cancelled' | 'expired' | 'completed';
	fee_status:
		| 'unverified'
		| 'verified'
		| 'missing'
		| 'underpaid'
		// ADR-0011 sub-phase 4b: external-chain fee methods (BTC,
		// XMR) land as pending_external and are promoted to
		// verified_by_attestation once ≥2 attestors with ≥1
		// non-poster meet the Finding I eligibility gate.
		| 'pending_external'
		| 'verified_by_attestation'
		// Order-placement audit Finding O19: the external_tx_id
		// claimed by this order was already used by a prior
		// order.  Recorded for audit; excluded from the orderbook.
		| 'reused'
		// v1.20.0 (MK-H2): posted with its own BTC fee address, which
		// has not (yet) received the fee.  Excluded from the orderbook.
		| 'awaiting_payment'
		// v1.20.0 (M-X1): an XMR order carrying only an OutProof, which no
		// explorer can check. Never re-checked; excluded from the orderbook.
		| 'proof_unsupported';
	/** ADR-0011 — how this order's listing fee was paid. */
	fee_method: 'blurt' | 'waived_first_buy' | 'btc' | 'xmr';
	/** v1.5.5: the OTHER party of this completed trade, as named by the owner
	 *  in morphit_order_complete_v1. NULL unless completed (and unnamed/
	 *  unproven completions stay NULL). */
	completed_counterparty: string | null;
	/** v1.5.5: the owner's COMPLETED-TRADE count (both sides credited,
	 *  sock-puppet-pair filtered). v1.8.15 — this endpoint
	 *  now ALSO carries the rating aggregate + reciprocity flag so the order
	 *  DETAIL page's "POSTED BY" card can render the ⭐ reputation pill and the
	 *  "No mutual-review flags" pill without a second round-trip, matching the
	 *  orderbook cards. (The old "owner's own view, deliberately no rating"
	 *  contract predated the public detail page reusing this endpoint.) */
	trade_count: number;
	/** v1.8.15 — RATINGS backing the star average (DIFFERENT from trade_count:
	 *  a completed trade nobody reviewed counts as a trade, not a rating). */
	feedback_count: number;
	/** v1.23.5 — the counted reviews' weight (a repeat trade's review weighs
	 *  half): the composite score's count. */
	feedback_weight: number;
	/** v1.8.15 — time-decayed weighted average rating as a numeric string, or
	 *  NULL when feedback_count is zero. */
	weighted_rating: string | null;
	/** v1.8.15 — MAX(created_at) of included feedback; drives the composite
	 *  score's recency factor. NULL when there is no included feedback. */
	last_feedback_at: Date | null;
	/** v1.24.10: the rise cap's inputs (reputationScoreOfRow). */
	feedback_weight_prev?: number;
	weighted_rating_prev?: string | null;
	last_feedback_at_prev?: Date | null;
	/** v1.8.15 — true iff this account appears in a suspicious_reciprocity
	 *  pair (Signal B). Drives the profile-style trust pill on the card. */
	reciprocity_flagged: boolean;
	/** v1.5.5: now `trade_count < 4` — reviews are optional, completions are
	 *  the real experience signal (was: feedback count < 4). */
	is_new_trader: boolean;
	created_at: Date;
	updated_at: Date;
	/** v1.21.17: when a completed order was completed (block time). NULL on
	 *  any other order. */
	completed_at: Date | null;
	/** v1.24.18: off the public orderbook while its owner trades on it, and when
	 *  that last changed (handlers/orderInTrade.ts). */
	in_trade: boolean;
	in_trade_at: Date | null;
	/** updated_at to the microsecond, for the cursor (see orderbook.ts). */
	updated_at_cursor: string;
	expires_at: Date | null;
	/** v1.20.0 (MK-H2) — this order's own BTC fee address (NULL unless it
	 *  was posted after the treasury xpub pin), its receive index, the
	 *  amount asked, and what the explorers last saw arrive. */
	btc_fee_index: number | null;
	btc_fee_address: string | null;
	btc_fee_xpub: string | null;
	btc_fee_sats: string | null;
	btc_fee_received_sats: string | null;
	btc_fee_unconfirmed_sats: string | null;
}

function rowToWire(r: OrderRow) {
	return {
		account: r.account,
		permlink: r.permlink,
		side: r.side,
		asset: r.asset,
		// The network and language the owner picked: a re-list and an edit
		// pre-fill them from here (they were left out, so a USDT/USDC/DAI
		// re-list or edit came up with an empty network picker).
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
		status: r.status,
		fee_status: r.fee_status,
		fee_method: r.fee_method,
		completed_counterparty: r.completed_counterparty,
		trade_count: r.trade_count,
		// v1.8.15 — rating aggregate + composite score, computed
		// with the SAME helper the orderbook uses so the detail-page card and
		// an orderbook card show the identical ⭐ number for the same account.
		feedback_count: r.feedback_count,
		weighted_rating: r.weighted_rating === null ? null : Number(r.weighted_rating),
		reputation_score: reputationScoreOfRow(r),
		reciprocity_flagged: r.reciprocity_flagged,
		is_new_trader: r.is_new_trader,
		created_at: r.created_at.toISOString(),
		updated_at: r.updated_at.toISOString(),
		expires_at: r.expires_at === null ? null : r.expires_at.toISOString(),
		// v1.21.17: only on a completed order — when its trade was completed.
		...(r.completed_at ? { completed_at: r.completed_at.toISOString() } : {}),
		// v1.24.18: off the public orderbook while its owner trades on it.
		in_trade: r.in_trade,
		...(r.in_trade_at ? { in_trade_at: r.in_trade_at.toISOString() } : {}),
		// v1.20.0 (MK-H2) — present only for per-order-address BTC fees. The
		// browser derives the address itself from the chain-pinned xpub and
		// this index, and refuses to show it unless the two match.
		...(r.btc_fee_address !== null && r.btc_fee_index !== null
			? {
					btc_fee: {
						index: r.btc_fee_index,
						address: r.btc_fee_address,
						sats: Number(r.btc_fee_sats),
						received_sats: r.btc_fee_received_sats === null ? 0 : Number(r.btc_fee_received_sats),
						unconfirmed_sats:
							r.btc_fee_unconfirmed_sats === null ? 0 : Number(r.btc_fee_unconfirmed_sats),
						// (V3-10) the treasury key the order was numbered under
						...(r.btc_fee_xpub !== null ? { xpub: r.btc_fee_xpub } : {})
					}
				}
			: {})
	};
}

/** The order-card SELECT … FROM … JOINs every endpoint here shares. */
const ORDER_SELECT = `SELECT o.account, o.permlink, o.side, o.asset, o.asset_network, o.fiat_currency,
			        o.amount_min::text, o.amount_max::text, o.price_model,
			        o.location_region, o.payment_methods, o.accepted_assets,
			        o.specific_barter_title, o.terms, o.lang,
			        o.status, o.fee_status, o.fee_method,
			        o.completed_counterparty,
			        -- v1.5.5: the 🌱 new-trader chip now keys off COMPLETED
			        -- TRADES, not reviews. A trader who has actually completed
			        -- trades shouldn't still read as new just because nobody left
			        -- stars — reviews are optional, trades are the real signal.
			        COALESCE(tc.c, 0) AS trade_count,
			        (COALESCE(tc.c, 0) < 4) AS is_new_trader,
			        -- v1.8.15 — rating aggregate (same CTE the orderbook
			        -- + feedback summary use) so the detail page's POSTED BY card
			        -- shows the ⭐ reputation pill, plus the suspicious-reciprocity
			        -- flag for the "No mutual-review flags" trust pill.
			        COALESCE(f.c, 0)::int AS feedback_count,
			        COALESCE(f.cw, 0)::float8 AS feedback_weight,
			        CASE WHEN f.r IS NOT NULL THEN f.r::text ELSE NULL END AS weighted_rating,
			        f.last_feedback_at,
			        ${PREVIOUS_SELECT_COLUMNS_SQL},
			        EXISTS (
			          SELECT 1 FROM suspicious_reciprocity sr
			           WHERE sr.account_a = o.account OR sr.account_b = o.account
			        ) AS reciprocity_flagged,
			        o.created_at, o.updated_at, o.completed_at, o.in_trade, o.in_trade_at, o.expires_at,
			        to_char(o.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_cursor,
			        o.btc_fee_index, o.btc_fee_address, o.btc_fee_xpub, o.btc_fee_sats::text,
			        o.btc_fee_received_sats::text, o.btc_fee_unconfirmed_sats::text
			 FROM orders o
			 ${feedbackAggregateJoin('o')}
${tradeCountJoin('o')}`;

/** Instance-local hiding: an account blocked on THIS instance has its
 *  listings hidden here too, and so has an order of an asset or payment
 *  methods this instance switched off (api/localHiding.ts). */
const notBlocked = (opParam: string): string =>
	`NOT EXISTS (SELECT 1 FROM operator_blocks ob WHERE ob.operator = ${opParam} AND ob.blocked = o.account AND ob.state = 'blocked')${andLocallyShown('o')}`;

/** GET /v1/accounts/:account/trades — the account's completed trades, BOTH
 *  sides (v1.21.17): orders it posted that were completed, and orders of
 *  others completed naming it as the counterparty. A profile's "Trade
 *  history" read only the first kind, so the seller who filled a buyer's
 *  order had no history of it at all. Newest trade first (completed_at: the
 *  completion's block time; updated_at also moves on a fee re-check, an
 *  attestation or the partner named later). Under /v1/accounts, not
 *  /v1/orders/:account/…, where it would hide an order whose permlink is
 *  literally "trades". An account blocked on this instance has none here, as
 *  on every other read; other blocked owners' orders are left out. At most
 *  100, no paging. */
const tradesQuerySchema = z
	.object({
		limit: z.coerce.number().int().min(1).max(MAX_LIMIT).optional()
	})
	// No paging: a `cursor` would be silently ignored, so it is refused.
	.strict();

export function accountTradesRoute(db: Database, operatorAccount: string): Hono {
	const app = new Hono();
	app.get('/:account/trades', async (c) => {
		const account = c.req.param('account');
		if (!isAccountName(account)) {
			return c.json(errorBody('bad_request', 'invalid account name'), 400);
		}
		const parsed = tradesQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams));
		if (!parsed.success) {
			return c.json(
				errorBody('bad_request', parsed.error.issues.map((i) => i.message).join('; ')),
				400
			);
		}
		const limit = parsed.data.limit ?? DEFAULT_LIMIT;
		const result = await db.query<OrderRow>(
			`${ORDER_SELECT}
			 WHERE o.status = 'completed'
			   AND (o.account = $1 OR o.completed_counterparty = $1)
			   AND ${notBlocked('$3')}
			   AND NOT EXISTS (SELECT 1 FROM operator_blocks ob
			                    WHERE ob.operator = $3 AND ob.blocked = $1 AND ob.state = 'blocked')
			 ORDER BY o.completed_at DESC NULLS LAST, o.permlink ASC
			 LIMIT $2`,
			[account, limit, operatorAccount]
		);
		return c.json({ items: result.rows.map(rowToWire) });
	});
	return app;
}

export function ordersByAccountRoute(db: Database, operatorAccount: string): Hono {
	const app = new Hono();

	app.get('/:account/sybil_tier', async (c) => {
		const account = c.req.param('account');
		if (!isAccountName(account)) {
			return c.json(errorBody('bad_request', 'invalid account name'), 400);
		}
		const atRaw = c.req.query('at');
		const at = atRaw === undefined ? new Date() : new Date(atRaw);
		if (Number.isNaN(at.getTime())) {
			return c.json(errorBody('bad_request', 'invalid at'), 400);
		}
		const count = await countForSybilTier(db, account, at);
		c.header('cache-control', 'no-store');
		return c.json({ account, at: at.toISOString(), count });
	});

	app.get('/:account', async (c) => {
		const account = c.req.param('account');
		if (!isAccountName(account)) {
			return c.json(errorBody('bad_request', 'invalid account name'), 400);
		}

		const parsed = querySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams));
		if (!parsed.success) {
			return c.json(
				errorBody('bad_request', parsed.error.issues.map((i) => i.message).join('; ')),
				400
			);
		}
		const q = parsed.data;
		const limit = q.limit ?? DEFAULT_LIMIT;

		const params: unknown[] = [account];
		let cursorClause = '';
		if (q.cursor) {
			const cur = narrowCursor(decodeCursor(q.cursor));
			if (!cur) {
				return c.json(errorBody('bad_request', 'invalid cursor'), 400);
			}
			params.push(cur.u, cur.p);
			// Same mixed-direction predicate pattern as orderbook: we
			// can't use a tuple comparison because updated_at is DESC
			// and permlink is ASC.
			cursorClause = ` AND (o.updated_at < $2::timestamptz OR (o.updated_at = $2::timestamptz AND o.permlink > $3))`;
		}
		params.push(limit + 1);
		const limitParam = `$${params.length}`;
		// beta5 — instance-local block: if the requested account is
		// blocked on THIS instance, its listings are hidden here too.
		params.push(operatorAccount);
		const opParam = `$${params.length}`;

		const sql = `${ORDER_SELECT}
			 WHERE o.account = $1${cursorClause}
			   AND ${notBlocked(opParam)}
			 ORDER BY o.updated_at DESC, o.permlink ASC
			 LIMIT ${limitParam}`;

		const result = await db.query<OrderRow>(sql, params);
		const rows = result.rows;
		let nextCursor: string | null = null;
		if (rows.length > limit) {
			rows.pop();
			const last = rows[rows.length - 1]!;
			nextCursor = encodeCursor({
				u: last.updated_at_cursor,
				p: last.permlink
			});
		}

		return c.json({
			items: rows.map(rowToWire),
			next_cursor: nextCursor
		});
	});

	return app;
}

/** GET /v1/orders/:account/:permlink — one order, in the same shape as an item
 *  of /v1/orders/:account; 404 when this instance has no such order (or hides
 *  its owner). Mounted after every other two-segment /v1/orders route. */
export function orderByPermlinkRoute(db: Database, operatorAccount: string): Hono {
	const app = new Hono();

	app.get('/:account/:permlink', async (c) => {
		const account = c.req.param('account');
		const permlink = c.req.param('permlink');
		if (!isAccountName(account)) {
			return c.json(errorBody('bad_request', 'invalid account name'), 400);
		}
		if (validateOrderPermlink(permlink) !== null) {
			return c.json(errorBody('bad_request', 'invalid permlink'), 400);
		}
		const result = await db.query<OrderRow>(
			`${ORDER_SELECT}
			 WHERE o.account = $1 AND o.permlink = $2
			   AND ${notBlocked('$3')}`,
			[account, permlink, operatorAccount]
		);
		const row = result.rows[0];
		if (row === undefined) return c.json(errorBody('not_found', 'order not found'), 404);
		return c.json({ item: rowToWire(row) });
	});

	return app;
}
