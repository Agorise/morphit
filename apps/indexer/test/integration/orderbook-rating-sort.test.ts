/**
 * "Highest rated users first" sorts by the score the order cards show, on real
 * Postgres. It sorted by the plain average: with every trader at 5.00, a 3.58
 * stood below a 3.36 and a 3.19 (owner's screenshot, 2026-12-27).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { INTEGRATION_ENABLED, setupWithMigrations, type IntegrationFixture } from './harness';
import { encodeCursor } from '../../src/api/shared';
import { orderbookRoute } from '../../src/api/orderbook';
import {
	feedbackAggregateJoin,
	PREVIOUS_SELECT_COLUMNS_SQL,
	reputationScoreOfRow,
	reputationScoreSql
} from '../../src/api/reputationJoin';
import type { Poller } from '../../src/indexer/poller';

const poller = { getStatus: () => ({ indexedBlock: 1 }) } as unknown as Poller;
interface Item {
	account: string;
	permlink: string;
	weighted_rating: number | null;
	reputation_score: number | null;
	feedback_count: number;
}

describe.skipIf(!INTEGRATION_ENABLED)('orderbook: highest rated first', () => {
	let fx: IntegrationFixture;

	beforeAll(async () => {
		fx = await setupWithMigrations();
		// 60 traders with one or two orders each, 0 to 11 reviews of every age
		// and weight; a fifth of them all 5 stars, as on the live site.
		await fx.db.query(`
			INSERT INTO orders (account, permlink, side, asset, fiat_currency, price_model, payment_methods,
			                    status, created_at, updated_at, fee_status)
			SELECT 'trader' || (g % 60), 'o' || g, 'sell', 'BTC', 'USD', '{"kind":"fixed","price":1}'::jsonb,
			       ARRAY['cash'], 'live', NOW(), NOW() - (g || ' minutes')::interval, 'verified'
			  FROM generate_series(0, 89) g`);
		await fx.db.query(`
			INSERT INTO feedback (reviewer, subject, rating, order_permlink, created_at, source_trx_id,
			                      review_weight, ring_factor, maturity_factor)
			SELECT 'rev' || t || 'x' || n, 'trader' || t,
			       CASE WHEN t % 5 = 0 THEN 5 ELSE 1 + ((t * 7 + n * 3) % 5) END, 'o' || t,
			       NOW() - (((t * 37 + n * n * 11) % 900) || ' days')::interval - INTERVAL '1 hour',
			       md5(t || '-' || n),
			       CASE WHEN n % 3 = 0 THEN 0.5 ELSE 1 END,
			       CASE WHEN n % 4 = 0 THEN 0.1 ELSE 1 END,
			       CASE WHEN n % 5 = 0 THEN 0.25 ELSE 1 END
			  FROM generate_series(0, 59) t, generate_series(1, 11) n
			 WHERE n <= t % 12`);
		// A newcomer praised twelve times this week: held down by the rise cap
		// (at most 4.00 now), which the sort must apply too.
		await fx.db.query(`
			INSERT INTO feedback (reviewer, subject, rating, order_permlink, created_at, source_trx_id, review_weight)
			SELECT 'fan' || n, 'trader48', 5, 'o48', NOW() - (n || ' hours')::interval, 'fan' || n, 1
			  FROM generate_series(1, 12) n`);
	});
	afterAll(async () => {
		await fx?.teardown();
	});

	const page = async (query: string) => {
		const res = await orderbookRoute(fx.db, poller, 'op').request(`/?sort=rating${query}`);
		expect(res.status).toBe(200);
		return (await res.json()) as { items: Item[]; next_cursor: string | null };
	};
	const rank = (i: Item) => i.reputation_score ?? -1;

	it('the database works out the same score as the one on the cards, for every trader', async () => {
		const r = await fx.db.query<
			Parameters<typeof reputationScoreOfRow>[0] & { sql: number | null }
		>(
			`SELECT COALESCE(f.cw, 0)::float8 AS feedback_weight, f.r::text AS weighted_rating,
			        f.last_feedback_at, ${PREVIOUS_SELECT_COLUMNS_SQL}, ${reputationScoreSql('f')} AS sql
			   FROM orders o ${feedbackAggregateJoin('o')}`
		);
		const scores = new Set<number>();
		for (const row of r.rows) {
			const shown = reputationScoreOfRow(row);
			if (shown === null) expect(row.sql).toBeNull();
			else {
				expect(row.sql).toBeCloseTo(shown, 2);
				scores.add(shown);
			}
		}
		expect(scores.size).toBeGreaterThan(15);
		expect(scores).toContain(4);
	});

	it('never lists a lower score above a higher one; without a score comes last', async () => {
		const { items } = await page('&limit=100');
		expect(items).toHaveLength(90);
		for (let i = 1; i < items.length; i++)
			expect(rank(items[i]!), `row ${i}`).toBeLessThanOrEqual(rank(items[i - 1]!));
		// The plain average would have given another order.
		expect(
			items.some((x, i) => i > 0 && (x.weighted_rating ?? 0) > (items[i - 1]!.weighted_rating ?? 0))
		).toBe(true);
	});

	it.each([1, 7, 40])('pages of %d: every order once, in the same order', async (limit) => {
		const whole = (await page('&limit=100')).items.map((i) => i.permlink);
		const seen: string[] = [];
		let cursor: string | null = null;
		do {
			const p: { items: Item[]; next_cursor: string | null } = await page(
				`&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
			);
			seen.push(...p.items.map((i) => i.permlink));
			cursor = p.next_cursor;
		} while (cursor !== null && seen.length < 200);
		expect(seen).toEqual(whole);
	});

	it('a "load more" from before the change starts over instead of failing', async () => {
		const old = encodeCursor({
			u: new Date().toISOString(),
			a: 'trader5',
			p: 'o5',
			s: 'rating',
			c: 5,
			r: 5
		});
		const first = await page('&limit=10');
		expect((await page(`&limit=10&cursor=${encodeURIComponent(old)}`)).items).toEqual(first.items);
	});
});
