/**
 * v1.24.11 (ADR-0055 M3 + M4) — GET /v1/accounts/:account/partners on real
 * Postgres: who an account has traded with (a completed fee-paid order either
 * way, or an order-bound review either way), the latest rating each way, newest
 * first; never a free first-buy waiver, never a pair Signal A or B flagged.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
	INTEGRATION_ENABLED,
	setupWithMigrations,
	truncateAll,
	type IntegrationFixture
} from './harness';
import { accountPartnersRoute } from '../../src/api/accountPartners';

describe.skipIf(!INTEGRATION_ENABLED)('GET /v1/accounts/:account/partners', () => {
	let fx: IntegrationFixture;
	let seq = 0;
	beforeAll(async () => {
		fx = await setupWithMigrations();
	});
	afterAll(async () => {
		if (fx) await fx.teardown();
	});
	beforeEach(async () => {
		await truncateAll(fx);
		await fx.db.query(`TRUNCATE related_accounts, suspicious_reciprocity`);
	});

	/** `owner`'s order completed naming `peer`, `daysAgo` days ago. */
	const order = async (owner: string, peer: string, daysAgo: number, feeMethod = 'blurt') => {
		const permlink = `p${++seq}`;
		await fx.db.query(
			`INSERT INTO orders (account, permlink, side, asset, fiat_currency, price_model, payment_methods,
			                     status, created_at, updated_at, fee_status, fee_method, completed_counterparty)
			 VALUES ($1, $2, 'sell', 'BTC', 'USD', '{"kind":"fixed","price":1}'::jsonb, ARRAY['cash'],
			         'completed', NOW() - ($4 || ' days')::interval, NOW(), 'verified', $5, $3)`,
			[owner, permlink, peer, String(daysAgo), feeMethod]
		);
		return permlink;
	};
	const review = (
		reviewer: string,
		subject: string,
		stars: number,
		permlink: string,
		daysAgo: number
	) =>
		fx.db.query(
			`INSERT INTO feedback (reviewer, subject, rating, order_permlink, created_at, source_trx_id)
			 VALUES ($1, $2, $3, $4, NOW() - ($5 || ' days')::interval, md5($1 || $4))`,
			[reviewer, subject, stars, permlink, String(daysAgo)]
		);
	const partners = async (who: string) => {
		const res = await accountPartnersRoute(fx.db).request(`/${who}/partners`);
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		return ((await res.json()) as { partners: Array<Record<string, unknown>> }).partners;
	};

	it('both sides of a trade, with the latest rating each way, newest first', async () => {
		const p1 = await order('alice', 'bob', 10);
		await review('bob', 'alice', 5, p1, 10);
		await review('alice', 'bob', 2, p1, 10);
		const p2 = await order('alice', 'bob', 3);
		await review('alice', 'bob', 4, p2, 3); // the later rating wins
		await order('carol', 'alice', 1); // carol's order, completed naming alice
		const list = await partners('alice');
		expect(list.map((p) => p.account)).toEqual(['carol', 'bob']);
		expect(list[1]).toMatchObject({ account: 'bob', rating_given: 4, rating_received: 5 });
		expect(list[0]).toMatchObject({ account: 'carol', rating_given: null, rating_received: null });
		expect((await partners('carol')).map((p) => p.account)).toEqual(['alice']);
	});

	it('a free first-buy waiver is not a trade; a review on its own still is', async () => {
		await order('alice', 'dave', 2, 'waived_first_buy');
		expect(await partners('alice')).toEqual([]);
		const p = await order('erin', 'frank', 2, 'waived_first_buy');
		await review('frank', 'erin', 5, p, 2);
		expect((await partners('erin')).map((x) => x.account)).toEqual(['frank']);
	});

	it('pairs flagged as related (Signal A) or reciprocal (Signal B) are left out', async () => {
		await order('mallory', 'sock1', 2);
		await order('mallory', 'sock2', 2);
		await order('mallory', 'honest', 2);
		await fx.db.query(
			`INSERT INTO related_accounts (account_a, account_b, reason) VALUES ('mallory', 'sock1', 'test')`
		);
		await fx.db.query(
			`INSERT INTO suspicious_reciprocity (account_a, account_b, mutual_review_count, avg_rating)
			 VALUES ('mallory', 'sock2', 3, 5)`
		);
		expect((await partners('mallory')).map((x) => x.account)).toEqual(['honest']);
		const bad = await accountPartnersRoute(fx.db).request(`/Not%20A%20Name/partners`);
		expect(bad.status).toBe(400);
	});
});
