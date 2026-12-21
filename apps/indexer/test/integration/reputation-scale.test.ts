/**
 * The orderbook stays fast with 50,000 reviews, and the rating it shows is the
 * one the verifiable receipt re-derives in JavaScript, on real Postgres.
 *
 * Every orderbook page aggregated the whole feedback table with NUMERIC POWER
 * for the time decay — about 20 µs a call, twice per review — so 50,000
 * reviews cost over a second per request before anything else ran.
 *
 * v1.23.5: each review's weight is stored (repeat trades). Both states are
 * timed: right after the upgrade, nothing worked out yet (the latest-review
 * rule, as in v1.23.4), and after the walk the indexer runs at start.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { INTEGRATION_ENABLED, setupWithMigrations, type IntegrationFixture } from './harness';
import { orderbookRoute } from '../../src/api/orderbook';
import { reputationReceiptRoute } from '../../src/api/reputationReceipt';
import { rewalkAllPairs } from '../../src/indexer/reputation/repeatTrades';
import { recomputeReviewTrust } from '../../src/indexer/reputation/reviewTrust';
import type { Poller } from '../../src/indexer/poller';

const poller = { getStatus: () => ({ indexedBlock: 1 }) } as unknown as Poller;

describe.skipIf(!INTEGRATION_ENABLED)('reputation at 50,000 reviews', () => {
	let fx: IntegrationFixture;

	beforeAll(async () => {
		fx = await setupWithMigrations();
		await fx.db.query(`
			INSERT INTO orders (account, permlink, side, asset, fiat_currency, price_model, payment_methods,
			                    status, created_at, updated_at, fee_status)
			SELECT 'acct' || (g % 2000), 'live' || g, 'sell', 'BTC', 'USD', '{"kind":"fixed","price":1}'::jsonb,
			       ARRAY['cash'], 'live', NOW() - (g || ' minutes')::interval, NOW() - (g || ' minutes')::interval,
			       'verified'
			  FROM generate_series(1, 3000) g`);
		await fx.db.query(`
			INSERT INTO orders (account, permlink, side, asset, fiat_currency, price_model, payment_methods,
			                    status, created_at, updated_at, fee_status, completed_counterparty)
			SELECT 'acct' || (g % 5000), 'done' || g, 'sell', 'BTC', 'USD', '{"kind":"fixed","price":1}'::jsonb,
			       ARRAY['cash'], 'completed', NOW(), NOW(), 'verified', 'acct' || ((g * 7) % 5000)
			  FROM generate_series(1, 20000) g`);
		await fx.db.query(`
			INSERT INTO feedback (reviewer, subject, rating, order_permlink, created_at, source_trx_id)
			SELECT 'acct' || ((g * 13) % 5000), 'acct' || (g % 5000), 1 + (g % 5), 'done' || g,
			       NOW() - ((g % 700) || ' days')::interval, md5(g::text)
			  FROM generate_series(1, 50000) g`);
		await fx.db.query(`
			INSERT INTO suspicious_reciprocity (account_a, account_b, mutual_review_count, avg_rating)
			SELECT LEAST('acct' || g, 'acct' || (g + 1000)), GREATEST('acct' || g, 'acct' || (g + 1000)), 3, 5
			  FROM generate_series(1, 300) g`);
		await fx.db.query('ANALYZE');
	}, 120_000);

	afterAll(async () => {
		await fx?.teardown();
	});

	const page = async (): Promise<{
		ms: number;
		items: { account: string; weighted_rating: string | null }[];
	}> => {
		const t = performance.now();
		const res = await orderbookRoute(fx.db, poller, 'morphit').request('/?sort=rating');
		const body = (await res.json()) as {
			items: { account: string; weighted_rating: string | null }[];
		};
		return { ms: performance.now() - t, items: body.items };
	};

	it('an orderbook page takes well under a second', async () => {
		await page();
		const times: number[] = [];
		for (let i = 0; i < 3; i++) times.push((await page()).ms);
		times.sort((a, b) => a - b);
		expect(times[1], `median ${times[1]!.toFixed(0)} ms`).toBeLessThan(600);
	}, 60_000);

	it('the rating shown is the one the receipt re-derives in JavaScript', async () => {
		const { items } = await page();
		const cards = items.filter((i) => i.weighted_rating !== null).slice(0, 5);
		expect(cards.length).toBeGreaterThan(0);
		for (const card of cards) {
			const res = await reputationReceiptRoute(fx.db).request(
				`/${card.account}/reputation-receipt`
			);
			const receipt = (await res.json()) as { summary: { weighted_rating: number | null } };
			expect(Number(card.weighted_rating), card.account).toBeCloseTo(
				receipt.summary.weighted_rating!,
				2
			);
		}
	}, 60_000);
	it('the start-up walk over 50,000 reviews, then the same page and the same agreement', async () => {
		const t0 = performance.now();
		expect(await rewalkAllPairs(fx.db)).toBeGreaterThan(0);
		const walk = performance.now() - t0;
		console.log(`walk ${walk.toFixed(0)} ms`);
		expect(walk).toBeLessThan(30_000);
		await fx.db.query('ANALYZE feedback');
		await page();
		const times: number[] = [];
		for (let i = 0; i < 3; i++) times.push((await page()).ms);
		times.sort((a, b) => a - b);
		expect(times[1], `median ${times[1]!.toFixed(0)} ms`).toBeLessThan(600);
		const { items } = await page();
		const cards = items.filter((i) => i.weighted_rating !== null).slice(0, 5);
		expect(cards.length).toBeGreaterThan(0);
		for (const card of cards) {
			const res = await reputationReceiptRoute(fx.db).request(
				`/${card.account}/reputation-receipt`
			);
			const receipt = (await res.json()) as { summary: { weighted_rating: number | null } };
			expect(Number(card.weighted_rating), card.account).toBeCloseTo(
				receipt.summary.weighted_rating!,
				2
			);
		}
	}, 120_000);

	// v1.24.10 (ADR-0055 M1 + M2): the trust pass over the same 50,000 reviews
	// and 20,000 trades, then the same page speed and the same agreement —
	// now on the composite score too (the rise cap included).
	it('the review-trust pass, then the same page and the same score agreement', async () => {
		const t0 = performance.now();
		const r = await recomputeReviewTrust(fx.db);
		const pass = performance.now() - t0;
		console.log(`trust pass ${pass.toFixed(0)} ms, ${r.reviews} reviews, ${r.traders} traders`);
		expect(r.reviews).toBeGreaterThan(0);
		expect(pass).toBeLessThan(60_000);
		await fx.db.query('ANALYZE feedback');
		await page();
		const times: number[] = [];
		for (let i = 0; i < 3; i++) times.push((await page()).ms);
		times.sort((a, b) => a - b);
		expect(times[1], `median ${times[1]!.toFixed(0)} ms`).toBeLessThan(600);
		const res0 = await orderbookRoute(fx.db, poller, 'morphit').request('/?sort=rating');
		const body = (await res0.json()) as {
			items: { account: string; weighted_rating: string | null; reputation_score: number | null }[];
		};
		const cards = body.items.filter((i) => i.weighted_rating !== null).slice(0, 5);
		expect(cards.length).toBeGreaterThan(0);
		for (const card of cards) {
			const res = await reputationReceiptRoute(fx.db).request(
				`/${card.account}/reputation-receipt`
			);
			const receipt = (await res.json()) as {
				summary: { weighted_rating: number | null; reputation_score: number | null };
			};
			expect(Number(card.weighted_rating), card.account).toBeCloseTo(
				receipt.summary.weighted_rating!,
				2
			);
			expect(card.reputation_score, card.account).toBeCloseTo(receipt.summary.reputation_score!, 2);
		}
	}, 180_000);
});
