/**
 * Morphit indexer — GET /v1/accounts/:account/partners (v1.24.11, ADR-0055
 * M3 and M4).
 *
 *   → { account, partners: [ { account, rating_given, rating_received,
 *                              last_at } ] }
 *
 * Who `:account` has traded with: a completed, fee-paid order naming the other
 * (not a free first-buy waiver), or an order-bound review either way — the
 * same relation the v1.24.10 trust pass counts (reviewTrust.ts
 * PARTNER_EDGES_SQL), so pairs flagged by Signal A (related_accounts) or B
 * (suspicious_reciprocity) are left out. Each partner carries the latest
 * order-bound rating `:account` gave them and received from them (null:
 * none) and when the two last traded or reviewed. Newest first, at most
 * PARTNERS_MAX.
 *
 * The web app reads it for the chat's first-trade note ("first trade with
 * @peer?", M4) and for the viewer's circle of trust (M3), which the browser
 * works out from the viewer's partners rated 4+ and their own lists. All of it
 * is public chain data, gathered. The URL names an account, so the answer is
 * not stored (VT3-6).
 */

import { Hono } from 'hono';

import type { Database } from '$db/pool';
import { errorBody, isAccountName } from '$api/shared';

/** Partners listed at most (the newest). */
export const PARTNERS_MAX = 500;

export interface TradingPartnerRow {
	readonly account: string;
	readonly rating_given: number | null;
	readonly rating_received: number | null;
	readonly last_at: string | null;
}

export interface AccountPartnersBody {
	readonly account: string;
	readonly partners: readonly TradingPartnerRow[];
}

interface Row {
	partner: string;
	rating_given: number | null;
	rating_received: number | null;
	last_at: Date | null;
}

/** The partners of `account`, newest first. */
export async function partnersOf(db: Database, account: string): Promise<AccountPartnersBody> {
	const r = await db.query<Row>(
		`WITH e AS (
		   SELECT o.completed_counterparty AS partner, COALESCE(o.completed_at, o.created_at) AS at
		     FROM orders o
		    WHERE o.account = $1
		      AND o.status = 'completed'
		      AND o.fee_status IN ('verified', 'verified_by_attestation')
		      AND o.fee_method <> 'waived_first_buy'
		      AND o.completed_counterparty IS NOT NULL
		   UNION ALL
		   SELECT o.account, COALESCE(o.completed_at, o.created_at)
		     FROM orders o
		    WHERE o.completed_counterparty = $1
		      AND o.status = 'completed'
		      AND o.fee_status IN ('verified', 'verified_by_attestation')
		      AND o.fee_method <> 'waived_first_buy'
		   UNION ALL
		   SELECT f.subject, f.created_at FROM feedback f
		    WHERE f.reviewer = $1 AND f.order_permlink IS NOT NULL
		   UNION ALL
		   SELECT f.reviewer, f.created_at FROM feedback f
		    WHERE f.subject = $1 AND f.order_permlink IS NOT NULL
		 ),
		 p AS (
		   SELECT e.partner, MAX(e.at) AS last_at
		     FROM e
		    WHERE e.partner <> $1
		      AND NOT EXISTS (
		        SELECT 1 FROM suspicious_reciprocity sr
		         WHERE sr.account_a = LEAST($1, e.partner)
		           AND sr.account_b = GREATEST($1, e.partner))
		      AND NOT EXISTS (
		        SELECT 1 FROM related_accounts ra
		         WHERE ra.account_a = LEAST($1, e.partner)
		           AND ra.account_b = GREATEST($1, e.partner))
		    GROUP BY e.partner
		 )
		 SELECT p.partner,
		        (SELECT f.rating FROM feedback f
		          WHERE f.reviewer = $1 AND f.subject = p.partner AND f.order_permlink IS NOT NULL
		          ORDER BY f.created_at DESC, f.id DESC LIMIT 1)::int AS rating_given,
		        (SELECT f.rating FROM feedback f
		          WHERE f.reviewer = p.partner AND f.subject = $1 AND f.order_permlink IS NOT NULL
		          ORDER BY f.created_at DESC, f.id DESC LIMIT 1)::int AS rating_received,
		        p.last_at
		   FROM p
		  ORDER BY p.last_at DESC NULLS LAST, p.partner
		  LIMIT ${PARTNERS_MAX}`,
		[account]
	);
	return {
		account,
		partners: r.rows.map((row) => ({
			account: row.partner,
			rating_given: row.rating_given,
			rating_received: row.rating_received,
			last_at: row.last_at === null ? null : new Date(row.last_at).toISOString()
		}))
	};
}

export function accountPartnersRoute(db: Database): Hono {
	const app = new Hono();
	app.get('/:account/partners', async (c) => {
		const account = c.req.param('account');
		if (!isAccountName(account)) {
			return c.json(errorBody('bad_request', 'invalid account name'), 400);
		}
		const body = await partnersOf(db, account);
		// Names an account, so not stored (VT3-6: the security middleware
		// says no-store for every account-named response). The browser keeps
		// its own copy in memory for ten minutes (lib/trust/trustCircle.ts).
		c.header('cache-control', 'no-store');
		return c.json(body);
	});
	return app;
}
