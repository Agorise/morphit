/**
 * Morphit indexer — GET /v1/accounts/:account/reviews-due
 *
 * The account's trades of the last two weeks that the chain shows are done
 * (indexer/reviewsDue.ts), newest first, with whether each side has sent a
 * review of the other. The web app shows "rate @peer" for those still waiting,
 * and marks the owner's own order complete when its BLURT has arrived.
 *
 * `nameable`: the order's owner may name this partner now (the handlers' own
 * bar, chatGates.ts hasProvenCounterparty).
 *
 * Authentication: none. Everything here is worked out from public chain data
 * (orders, reviews, transfers, who wrote to whom); nothing is stored.
 */
import { Hono } from 'hono';

import type { Database } from '$db/pool';
import { errorBody, isAccountName } from '$api/shared';
import { hasProvenCounterparty } from '$indexer/chatGates';
import { finishedTrades, REVIEW_DUE_WINDOW_MS } from '$indexer/reviewsDue';

const MAX_ITEMS = 20;

export function reviewsDueRoute(
	db: Pick<Database, 'query'>,
	now: () => Date = () => new Date()
): Hono {
	const app = new Hono();
	app.get('/:account/reviews-due', async (c) => {
		const account = c.req.param('account');
		if (!isAccountName(account)) return c.json(errorBody('bad_request', 'invalid account'), 400);
		const at = now();
		const rows = await finishedTrades(db as never, {
			account,
			since: new Date(at.getTime() - REVIEW_DUE_WINDOW_MS),
			limit: MAX_ITEMS
		});
		const items = [];
		for (const r of rows) {
			items.push({
				peer: r.peer,
				order_owner: r.order_owner,
				order_permlink: r.order_permlink,
				order_status: r.order_status,
				side: r.side,
				asset: r.asset,
				completed_counterparty: r.completed_counterparty,
				done_at: r.done_at.toISOString(),
				reviewed: r.reviewed,
				peer_reviewed: r.peer_reviewed,
				blurt_in: r.blurt_in === null ? null : Number(r.blurt_in),
				awaiting_blurt: r.awaiting_blurt,
				nameable:
					r.order_owner === account &&
					r.completed_counterparty === null &&
					(await hasProvenCounterparty(db as never, {
						a: account,
						b: r.peer,
						asOf: at,
						orderPermlink: r.order_permlink
					}))
			});
		}
		c.header('cache-control', 'no-store');
		return c.json({ items });
	});
	return app;
}
