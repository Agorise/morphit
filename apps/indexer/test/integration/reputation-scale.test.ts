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
 *
 * v1.24.11: the page is timed against a yardstick, not a fixed number of
 * milliseconds. The yardstick is the work every page did before the fix
 * (NUMERIC POWER twice per review over the whole table), timed on the same
 * machine in the same run, alternating with the page. A fixed 600 ms failed on
 * a busy CI runner that ran the healthy page in 643 ms (it runs this whole file
 * at about 2.3x the time of a quiet machine, and has kept slowing); a slower
 * machine slows both sides alike, so only a page that is slow for its own
 * reasons fails. The page must stay under the yardstick: about a third of it
 * on a quiet machine.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { INTEGRATION_ENABLED, setupWithMigrations, type IntegrationFixture } from './harness';
import { orderbookRoute } from '../../src/api/orderbook';
import { reputationReceiptRoute } from '../../src/api/reputationReceipt';
import { rewalkAllPairs } from '../../src/indexer/reputation/repeatTrades';
import { workOutPairTrust, recomputeReviewTrust } from '../../src/indexer/reputation/reviewTrust';
import { reputationDecayWeightSql } from '../../src/indexer/reputation/decay';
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

	// The work every orderbook page did before v1.23.5: the decay-weighted
	// average over the whole feedback table with NUMERIC POWER, twice per review.
	const yardstick = async (): Promise<number> => {
		const w = reputationDecayWeightSql('created_at');
		const t = performance.now();
		await fx.db.query(`SELECT SUM(rating * ${w}) / NULLIF(SUM(${w}), 0) FROM feedback`);
		return performance.now() - t;
	};

	// Three pages and three yardsticks, alternating (a burst of load on the
	// machine falls on both), after one warm-up of each; medians compared.
	const pageBeatsYardstick = async (): Promise<void> => {
		await page();
		await yardstick();
		const pages: number[] = [];
		const yards: number[] = [];
		for (let i = 0; i < 3; i++) {
			pages.push((await page()).ms);
			yards.push(await yardstick());
		}
		pages.sort((a, b) => a - b);
		yards.sort((a, b) => a - b);
		const said = `page median ${pages[1]!.toFixed(0)} ms, yardstick median ${yards[1]!.toFixed(0)} ms`;
		console.log(said);
		expect(pages[1], said).toBeLessThan(yards[1]!);
	};

	it('an orderbook page takes well under what the old per-review POWER cost', async () => {
		await pageBeatsYardstick();
	}, 120_000);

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
		await pageBeatsYardstick();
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

	it('one review’s own trust factors, among 50,000 reviews', async () => {
		const pair = (
			await fx.db.query<{ reviewer: string; subject: string }>(
				`SELECT reviewer, subject FROM feedback WHERE order_permlink IS NOT NULL LIMIT 1`
			)
		).rows[0]!;
		// The quickest of three: a shared runner may stand still during one.
		let ms = Infinity;
		for (let i = 0; i < 3; i++) {
			const t = performance.now();
			await workOutPairTrust(fx.db, pair.reviewer, pair.subject, new Date());
			ms = Math.min(ms, performance.now() - t);
		}
		console.log(`one pair ${ms.toFixed(0)} ms`);
		expect(ms).toBeLessThan(1_000);
	});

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
		await pageBeatsYardstick();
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
