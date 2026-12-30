/**
 * morphit_order_in_trade_v1 (v1.24.18), on real Postgres: the owner's order
 * leaves every public list while he trades on it, comes back when he says so
 * without moving to the top, and stays a live order for everything else. And a
 * node that met the op before it knew it shows the same after its upgrade.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { INTEGRATION_ENABLED, setupWithMigrations, type IntegrationFixture } from './harness';
import handler from '../../src/indexer/handlers/orderInTrade';
import completeHandler from '../../src/indexer/handlers/orderComplete';
import { runMigrations } from '../../src/db/migrations';
import { orderbookRoute } from '../../src/api/orderbook';
import { orderByPermlinkRoute, ordersByAccountRoute } from '../../src/api/orders';
import { featuredBidsRoute } from '../../src/api/featuredBids';
import { statsRoute } from '../../src/api/stats';
import { eligibleFeaturedBidsSql } from '../../src/api/featuredVisibility';
import { makeCtx } from '../testutils/context';

const OPERATOR = 'operator';

describe.skipIf(!INTEGRATION_ENABLED)('an order in a trade', () => {
	let fx: IntegrationFixture;

	beforeAll(async () => {
		fx = await setupWithMigrations();
	}, 60_000);
	afterAll(async () => {
		await fx?.teardown();
	});
	beforeEach(async () => {
		await fx.db.query('DELETE FROM featured_slot_bids');
		await fx.db.query('DELETE FROM orders');
		await fx.db.query(`
			INSERT INTO orders (account, permlink, side, asset, fiat_currency, price_model, payment_methods,
			                    status, created_at, updated_at, fee_status)
			VALUES ('seller', 'sell-1', 'sell', 'XMR', 'USD', '{"kind":"fixed","price":1}'::jsonb, ARRAY['pay_btc'],
			        'live', NOW() - interval '2 days', NOW() - interval '2 days', 'verified'),
			       ('other', 'sell-2', 'sell', 'XMR', 'USD', '{"kind":"fixed","price":1}'::jsonb, ARRAY['pay_btc'],
			        'live', NOW() - interval '1 day', NOW() - interval '1 day', 'verified')`);
	});

	const op = (signer: string, payload: Record<string, unknown>, blockTime = new Date()) =>
		handler(makeCtx({ signer, payload, blockTime }), fx.db as never);
	const json = async (r: Response | Promise<Response>) =>
		(await (await r).json()) as Record<string, unknown>;
	const book = async (): Promise<string[]> => {
		const r = await json(
			orderbookRoute(fx.db, { getStatus: () => ({ indexedBlock: 1 }) } as never, OPERATOR).request(
				'/'
			)
		);
		return (r.items as { permlink: string }[]).map((o) => o.permlink);
	};
	const mine = async () =>
		(await json(orderByPermlinkRoute(fx.db, OPERATOR).request('/seller/sell-1'))).item as Record<
			string,
			unknown
		>;

	it('leaves the book and comes back in its old place; the owner still sees it', async () => {
		expect(await book()).toEqual(['sell-2', 'sell-1']);
		expect(await mine()).toMatchObject({ status: 'live', in_trade: false });
		expect(await mine()).not.toHaveProperty('in_trade_at');

		const t = new Date('2026-12-29T20:00:00Z');
		expect(await op('seller', { permlink: 'sell-1', in_trade: true }, t)).toEqual({ ok: true });
		expect(await book()).toEqual(['sell-2']);
		expect(await mine()).toMatchObject({
			status: 'live',
			in_trade: true,
			in_trade_at: t.toISOString()
		});
		const list = await json(ordersByAccountRoute(fx.db, OPERATOR).request('/seller'));
		expect((list.items as { in_trade: boolean }[]).map((o) => o.in_trade)).toEqual([true]);

		expect(await op('seller', { permlink: 'sell-1', in_trade: false })).toEqual({ ok: true });
		expect(await book()).toEqual(['sell-2', 'sell-1']);
		expect(await mine()).toMatchObject({ in_trade: false });
	});

	it('nobody else can take it off, and a malformed one does nothing', async () => {
		expect(await op('buyer', { permlink: 'sell-1', in_trade: true })).toEqual({
			ok: false,
			reason: 'target_not_found'
		});
		for (const in_trade of ['true', 1, null, undefined]) {
			expect(await op('seller', { permlink: 'sell-1', in_trade })).toEqual({
				ok: false,
				reason: 'in_trade_invalid'
			});
		}
		expect(await book()).toEqual(['sell-2', 'sell-1']);
	});

	it('is still completed as before, and nothing brings a completed order back', async () => {
		await op('seller', { permlink: 'sell-1', in_trade: true });
		const done = await completeHandler(
			makeCtx({ signer: 'seller', payload: { permlink: 'sell-1' } }),
			fx.db as never
		);
		expect(done).toEqual({ ok: true });
		expect(await op('seller', { permlink: 'sell-1', in_trade: false })).toEqual({
			ok: false,
			reason: 'target_already_completed'
		});
		expect(await book()).toEqual(['sell-2']);
	});

	it('is not counted as an active order and holds no featured place', async () => {
		await fx.db.query(`
			INSERT INTO featured_slot_bids (bidder, order_permlink, hours_requested, blurt_paid, blurt_per_hour,
			                                effective_at, expires_at, trx_id, block_num, block_time_at)
			VALUES ('seller', 'sell-1', 1, 1, 1, NOW() - interval '1 minute', NOW() + interval '1 hour', 't', 1, NOW())`);
		const featured = async () =>
			(await fx.db.query(eligibleFeaturedBidsSql('$1'), [OPERATOR])).rows.length;
		const active = async () =>
			(
				(await json(statsRoute(fx.db, { disabledAssets: [] } as never).request('/'))).orders as {
					active: number;
				}
			).active;
		const mineBid = async () =>
			(
				(await json(featuredBidsRoute(fx.db, OPERATOR).request('/?account=seller')))
					.bids as unknown[]
			)[0];
		expect([await featured(), await active()]).toEqual([1, 2]);
		expect(await mineBid()).toMatchObject({ is_visible: true, order_in_trade: false });
		await op('seller', { permlink: 'sell-1', in_trade: true });
		expect([await featured(), await active()]).toEqual([0, 1]);
		expect(await mineBid()).toMatchObject({ is_visible: false, order_in_trade: true });
	});

	it('a node that met the ops before its upgrade agrees with the others after it', async () => {
		// As the older version left it: no columns, the ops refused as unknown.
		await fx.db.query('ALTER TABLE orders DROP COLUMN in_trade, DROP COLUMN in_trade_at');
		await fx.db.query('DELETE FROM schema_migrations WHERE version = 82');
		const log = (
			block: number,
			signer: string,
			permlink: string,
			inTrade: unknown,
			reason: string
		) =>
			fx.db.query(
				`INSERT INTO ops (block_num, trx_in_block, op_in_trx, block_time, trx_id, signer, op_id, payload, status, reject_reason)
				 VALUES ($1, 0, 0, NOW(), $2, $3, 'morphit_order_in_trade_v1', $4, 'rejected', $5)`,
				[block, `t${block}`, signer, JSON.stringify({ permlink, in_trade: inTrade }), reason]
			);
		// The last one of each order counts (sell-2: taken off, then put back). Someone
		// else's, an odd one and one refused for another reason do not.
		await log(1, 'seller', 'sell-1', false, 'handler_not_implemented');
		await log(2, 'seller', 'sell-1', true, 'handler_not_implemented');
		await log(7, 'other', 'sell-2', true, 'handler_not_implemented');
		await log(8, 'other', 'sell-2', false, 'handler_not_implemented');
		await log(4, 'buyer', 'sell-2', true, 'handler_not_implemented');
		await log(9, 'other', 'sell-2', 'yes', 'handler_not_implemented');
		await log(10, 'other', 'sell-2', true, 'invalid_text');
		expect((await runMigrations(fx.db)).applied).toEqual([82]);
		expect(await book()).toEqual(['sell-2']);
		await fx.db.query('DELETE FROM ops');
	});
});
