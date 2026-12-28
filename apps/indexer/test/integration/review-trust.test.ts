/**
 * v1.24.10 (ADR-0055 M1 + M2) — a ring of fake accounts, on real Postgres.
 *
 * The attack the Monero Talk hosts asked about: six accounts that each trade
 * with the other five and review each other five stars. No pair stands out, so
 * the pairwise detectors (Signals A–E) let it through and each ring member
 * scored about 4.1. Now:
 *
 *  - M1: every review inside the ring counts for a tenth (no ring member
 *    trades with anyone outside the circle), and "Traded with N different
 *    people" is 0 for them; an honest trader whose buyers trade in the wider
 *    market keeps full weight and a real count.
 *  - M2: a review from a brand-new account counts half; a score rises at most
 *    1 point above what it was 30 days ago.
 *  - The orderbook card, the order page and the receipt show the same score.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { INTEGRATION_ENABLED, setupWithMigrations, type IntegrationFixture } from './harness';
import { orderbookRoute } from '../../src/api/orderbook';
import { reputationReceiptRoute } from '../../src/api/reputationReceipt';
import { recomputeReviewTrust, workOutPairTrust } from '../../src/indexer/reputation/reviewTrust';
import type { Poller } from '../../src/indexer/poller';

const poller = { getStatus: () => ({ indexedBlock: 1 }) } as unknown as Poller;
const RING = ['ringa', 'ringb', 'ringc', 'ringd', 'ringe', 'ringf'];

describe.skipIf(!INTEGRATION_ENABLED)('review trust (ADR-0055 M1 + M2)', () => {
	let fx: IntegrationFixture;
	let seq = 0;

	const account = (name: string, ageDays: number) =>
		fx.db.query(
			`INSERT INTO accounts (name, creator, created_block_num, created_block_time, created_trx_id)
			 VALUES ($1, 'morphit-relay', 1, NOW() - ($2 || ' days')::interval, 'x')
			 ON CONFLICT (name) DO NOTHING`,
			[name, String(ageDays)]
		);
	/** A completed, fee-paid trade: `owner`'s order, completed naming `peer`,
	 *  reviewed `stars` by `peer` (and back by the owner when `both`). */
	const trade = async (owner: string, peer: string, stars: number, daysAgo = 1, both = true) => {
		seq++;
		const permlink = `t${seq}`;
		await fx.db.query(
			`INSERT INTO orders (account, permlink, side, asset, fiat_currency, price_model, payment_methods,
			                     status, created_at, updated_at, fee_status, completed_counterparty)
			 VALUES ($1, $2, 'sell', 'BTC', 'USD', '{"kind":"fixed","price":1}'::jsonb, ARRAY['cash'],
			         'completed', NOW() - ($4 || ' days')::interval, NOW(), 'verified', $3)`,
			[owner, permlink, peer, String(daysAgo)]
		);
		await fx.db.query(
			`INSERT INTO feedback (reviewer, subject, rating, order_permlink, created_at, source_trx_id)
			 VALUES ($1, $2, $3, $4, NOW() - ($5 || ' days')::interval, md5($4 || 'a'))`,
			[peer, owner, stars, permlink, String(daysAgo)]
		);
		if (both) {
			await fx.db.query(
				`INSERT INTO feedback (reviewer, subject, rating, order_permlink, created_at, source_trx_id)
				 VALUES ($1, $2, 5, $3, NOW() - ($4 || ' days')::interval, md5($3 || 'b'))`,
				[owner, peer, permlink, String(daysAgo)]
			);
		}
	};
	const liveOrder = (owner: string) =>
		fx.db.query(
			`INSERT INTO orders (account, permlink, side, asset, fiat_currency, price_model, payment_methods,
			                     status, created_at, updated_at, fee_status)
			 VALUES ($1, 'live-' || $1, 'sell', 'BTC', 'USD', '{"kind":"fixed","price":1}'::jsonb,
			         ARRAY['cash'], 'live', NOW(), NOW(), 'verified')`,
			[owner]
		);
	const receipt = async (who: string) =>
		(await (await reputationReceiptRoute(fx.db).request(`/${who}/reputation-receipt`)).json()) as {
			summary: {
				reputation_score: number | null;
				independent_partners: number;
				partners: number;
				reputation_rise_capped: boolean;
				count_weighted: number;
			};
			rows: { reviewer: string; ring_factor: number; maturity_factor: number; weight: number }[];
		};
	const card = async (who: string) => {
		const res = await orderbookRoute(fx.db, poller, 'morphit').request('/');
		const body = (await res.json()) as {
			items: { account: string; reputation_score: number | null }[];
		};
		return body.items.find((i) => i.account === who)?.reputation_score ?? null;
	};

	beforeAll(async () => {
		fx = await setupWithMigrations();
		// The ring: old accounts (M2 does not apply), every pair trades once.
		for (const r of RING) await account(r, 400);
		for (let i = 0; i < RING.length; i++)
			for (let j = i + 1; j < RING.length; j++) await trade(RING[i]!, RING[j]!, 5, 40);
		// An honest seller (an old account, not in `accounts`), whose four
		// buyers each also trade with three other people.
		for (let b = 1; b <= 4; b++) {
			await trade('honest', `buyer${b}`, 5, 40);
			for (let c = 1; c <= 3; c++) await trade(`buyer${b}`, `other${b}x${c}`, 5, 40, false);
		}
		// A brand-new account reviews the honest seller (M2).
		await account('newbie', 0);
		await trade('honest', 'newbie', 5, 0);
		// A brand-new seller with a burst of perfect reviews from established,
		// well-connected buyers this month (the rise cap).
		for (let b = 1; b <= 4; b++) await trade('burst', `buyer${b}`, 5, 2);
		for (const who of ['ringa', 'honest', 'burst']) await liveOrder(who);
		await fx.db.query('ANALYZE');
	}, 120_000);

	afterAll(async () => {
		await fx?.teardown();
	});

	it('before the pass: the ring member looks like a veteran', async () => {
		const r = await receipt('ringa');
		expect(r.summary.reputation_score!).toBeGreaterThan(3.9);
	});

	it('the pass discounts the ring, not the honest trader', async () => {
		const res = await recomputeReviewTrust(fx.db);
		expect(res.reviews).toBeGreaterThan(0);

		const ring = await receipt('ringa');
		expect(ring.rows.length).toBe(5);
		for (const row of ring.rows) expect(row.ring_factor).toBe(0.1);
		expect(ring.summary.independent_partners).toBe(0);
		expect(ring.summary.partners).toBe(5);
		expect(ring.summary.reputation_score!).toBeLessThan(3.3);

		const honest = await receipt('honest');
		const buyers = honest.rows.filter((r) => r.reviewer.startsWith('buyer'));
		expect(buyers.length).toBe(4);
		for (const row of buyers) {
			expect(row.ring_factor).toBe(1);
			expect(row.maturity_factor).toBe(1);
		}
		const newbie = honest.rows.find((r) => r.reviewer === 'newbie')!;
		expect(newbie.maturity_factor).toBe(0.5);
		expect(honest.summary.independent_partners).toBe(4);
		expect(honest.summary.reputation_score!).toBeGreaterThan(ring.summary.reputation_score!);
	});

	it('a burst of perfect reviews this month is held to 4.00', async () => {
		const r = await receipt('burst');
		expect(r.summary.reputation_rise_capped).toBe(true);
		expect(r.summary.reputation_score).toBe(4);
	});

	it('the orderbook card shows the receipt’s score', async () => {
		for (const who of ['ringa', 'honest', 'burst']) {
			expect(await card(who), who).toBeCloseTo((await receipt(who)).summary.reputation_score!, 2);
		}
	});

	it('a second pass changes nothing', async () => {
		expect((await recomputeReviewTrust(fx.db)).reviews).toBe(0);
	});

	it('one pair worked out alone gets exactly what the whole pass gives it', async () => {
		const all = () =>
			fx.db.query<{ id: string; reviewer: string; subject: string }>(
				`SELECT id::text AS id, reviewer, subject, outside_partners, ring_factor FROM feedback ORDER BY id`
			);
		const want = (await all()).rows;
		await fx.db.query(`UPDATE feedback SET outside_partners = NULL, ring_factor = NULL`);
		for (const f of want) await workOutPairTrust(fx.db, f.reviewer, f.subject, new Date());
		expect((await all()).rows).toEqual(want);
	});
});
