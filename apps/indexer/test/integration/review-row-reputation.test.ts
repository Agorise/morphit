/**
 * v1.24.12 — a profile's review lists show each reviewer's (or reviewed
 * person's) reputation line with the SAME numbers as that person's order card
 * and chat header: the composite score, the reviews behind it and the
 * completed trades. Before, the review rows carried the raw average and no
 * trade count, so one trader read two different scores on two screens.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';

import { feedbackByAccountRoute } from '../../src/api/feedback';
import { ordersByAccountRoute } from '../../src/api/orders';
import { reputationReceiptRoute } from '../../src/api/reputationReceipt';
import {
	INTEGRATION_ENABLED,
	setupWithMigrations,
	truncateAll,
	type IntegrationFixture
} from './harness';

interface Rep {
	count: number;
	weighted_rating: number | null;
	reputation_score?: number | null;
	trade_count?: number;
	is_new_trader?: boolean;
}

async function order(
	fx: IntegrationFixture,
	account: string,
	permlink: string,
	status: 'live' | 'completed',
	counterparty: string | null = null
): Promise<void> {
	await fx.db.query(
		`INSERT INTO orders (
			account, permlink, side, asset, fiat_currency, price_model,
			payment_methods, status, fee_status, completed_counterparty, created_at, updated_at
		) VALUES ($1, $2, 'sell', 'BLURT', 'MXN', '{}'::jsonb, '{}', $3, 'verified', $4,
		          NOW() - INTERVAL '40 days', NOW() - INTERVAL '40 days')`,
		[account, permlink, status, counterparty]
	);
}

async function review(
	fx: IntegrationFixture,
	reviewer: string,
	subject: string,
	rating: number,
	permlink: string,
	daysAgo: number
): Promise<void> {
	await fx.db.query(
		`INSERT INTO feedback (reviewer, subject, rating, order_permlink, created_at, source_trx_id)
		 VALUES ($1, $2, $3, $4, NOW() - ($5 || ' days')::interval, $6)`,
		[reviewer, subject, rating, permlink, String(daysAgo), `trx-${reviewer}-${subject}-${permlink}`]
	);
}

function app(fx: IntegrationFixture): Hono {
	const a = new Hono();
	a.route('/v1/accounts', feedbackByAccountRoute(fx.db));
	a.route('/v1/accounts', reputationReceiptRoute(fx.db));
	a.route('/v1/orders', ordersByAccountRoute(fx.db, 'morphit'));
	return a;
}

async function get<T>(fx: IntegrationFixture, path: string): Promise<T> {
	const res = await app(fx).request(path);
	expect(res.status).toBe(200);
	return (await res.json()) as T;
}

describe.skipIf(!INTEGRATION_ENABLED)('review rows show the order card numbers (v1.24.12)', () => {
	let fx: IntegrationFixture;
	beforeAll(async () => {
		fx = await setupWithMigrations();
	});
	afterAll(async () => {
		await fx?.teardown();
	});
	beforeEach(async () => {
		await truncateAll(fx);
		// seller: three completed trades, three reviews (5, 4, 5), and a live
		// order whose card shows her reputation line.
		for (const [i, buyer, rating, days] of [
			[1, 'buyer-one', 5, 30],
			[2, 'buyer-two', 4, 20],
			[3, 'buyer-three', 5, 10]
		] as const) {
			await order(fx, 'seller', `done-${i}`, 'completed', buyer);
			await review(fx, buyer, 'seller', rating, `done-${i}`, days);
		}
		await order(fx, 'seller', 'live-1', 'live');
		// seller reviews buyer-one for the first trade.
		await review(fx, 'seller', 'buyer-one', 5, 'done-1', 29);
	});

	it("a reviewer's line on a received review equals their order card", async () => {
		const received = await get<{ items: { reviewer: string; reviewer_reputation: Rep }[] }>(
			fx,
			'/v1/accounts/buyer-one/feedback'
		);
		const rep = received.items.find((i) => i.reviewer === 'seller')!.reviewer_reputation;
		const card = (
			await get<{
				items: {
					permlink: string;
					reputation_score: number | null;
					trade_count: number;
					feedback_count: number;
				}[];
			}>(fx, '/v1/orders/seller')
		).items.find((o) => o.permlink === 'live-1')!;

		expect(card.trade_count).toBe(3);
		expect(rep.trade_count).toBe(card.trade_count);
		expect(rep.count).toBe(card.feedback_count);
		expect(card.reputation_score).not.toBeNull();
		expect(rep.reputation_score).toBe(card.reputation_score);
		expect(rep.is_new_trader).toBe(true); // 3 trades: still under 4
		// The composite is not the raw average: the reason this changed.
		expect(rep.reputation_score).not.toBe(rep.weighted_rating);
	});

	it("a reviewed person's line on a given review equals the chat header's receipt", async () => {
		const given = await get<{ items: { subject: string; subject_reputation: Rep }[] }>(
			fx,
			'/v1/accounts/buyer-two/feedback-given'
		);
		const rep = given.items.find((i) => i.subject === 'seller')!.subject_reputation;
		const receipt = await get<{
			summary: { reputation_score: number | null; trade_count: number; count_included: number };
		}>(fx, '/v1/accounts/seller/reputation-receipt');

		expect(rep.reputation_score).toBe(receipt.summary.reputation_score);
		expect(rep.trade_count).toBe(receipt.summary.trade_count);
		expect(rep.count).toBe(receipt.summary.count_included);
	});

	it('a newer trader: one review, one trade, the 🌱', async () => {
		const given = await get<{ items: { subject: string; subject_reputation: Rep }[] }>(
			fx,
			'/v1/accounts/seller/feedback-given'
		);
		const rep = given.items.find((i) => i.subject === 'buyer-one')!.subject_reputation;
		// buyer-one: one review from seller, one completed trade (as the buyer).
		expect(rep.count).toBe(1);
		expect(rep.trade_count).toBe(1);
		expect(rep.is_new_trader).toBe(true);
	});
});
