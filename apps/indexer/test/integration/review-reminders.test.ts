/**
 * v1.24.14: a finished trade nobody has rated is remembered, and whoever turned
 * notifications on is reminded (reviewsDue.ts, reviewReminders.ts).
 *
 * The case that started it (made-up accounts): bob, new here, bought BLURT from
 * alice with Monero. Both coins arrived; the order stayed open because bob had
 * closed the page, alice's review was refused for that, and nothing reminded
 * either of them.
 *
 * Real dispatcher, handlers and Postgres. Skips without TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { applyBlock } from '../../src/indexer/dispatcher';
import { CONSENSUS_V4_ACTIVATION_TIME } from '../../src/indexer/consensusActivation';
import {
	REMIND_AFTER_MS,
	REMIND_AGAIN_AFTER_MS,
	REMIND_SPACING_MS,
	runReviewReminders
} from '../../src/indexer/reviewReminders';
import { reviewsDueRoute } from '../../src/api/reviewsDue';
import {
	INTEGRATION_ENABLED,
	setupWithMigrations,
	truncateAll,
	type IntegrationFixture
} from './harness';
import { fakeConfig, mockBlurt } from '../testutils/context';
import { block, customJson, transfer, trx, type ChainOp } from '../testutils/fakeChain';

const V4 = new Date(CONSENSUS_V4_ACTIVATION_TIME).getTime();
const at = (m: number): Date => new Date(V4 + m * 60_000);
const plus = (d: Date, ms: number): Date => new Date(d.getTime() + ms);
const P = 'order-t7r4n5f3e2pq';
const order = (signer: string, permlink = P, over: object = {}): ChainOp =>
	customJson(signer, 'morphit_order_v1', {
		permlink,
		side: 'buy',
		asset: 'BLURT',
		fiat_currency: 'USD',
		amount_min: 1,
		amount_max: 5,
		price_model: { kind: 'spread', percent: 10 },
		location_region: null,
		payment_methods: ['pay_xmr'],
		terms: null,
		expires_at: '2027-03-01T00:00:00.000Z',
		fee_method: 'waived_first_buy',
		operator_tag: 'morphit-relay',
		lang: 'en',
		...over
	});
const review = (from: string, to: string, permlink = P): ChainOp =>
	customJson(from, 'morphit_feedback_v1', { subject: to, rating: 5, order_permlink: permlink });

describe.skipIf(!INTEGRATION_ENABLED)('finished trades waiting for a review (v1.24.14)', () => {
	let fx: IntegrationFixture;
	beforeAll(async () => {
		fx = await setupWithMigrations();
	}, 120_000);
	afterAll(async () => {
		await fx?.teardown();
	});
	let num = 0;
	let seq = 0;
	beforeEach(async () => {
		await truncateAll(fx);
		for (const t of [
			'push_subscriptions',
			'push_pending',
			'offline_notify_channels',
			'offline_notify_review_pending',
			'review_reminders',
			'blocks'
		])
			await fx.db.query(`DELETE FROM ${t}`);
		num = 80000000;
	});
	async function chain(time: Date, ...ops: ChainOp[]): Promise<void> {
		const c = await fx.pool.connect();
		const n = ++num;
		try {
			await c.query(`SET search_path TO "${fx.schema}"`);
			await c.query('BEGIN');
			await applyBlock(
				c,
				n,
				block(
					n,
					time,
					ops.map((o) => trx([o]))
				) as never,
				mockBlurt({}),
				fakeConfig({ instanceOperatorTag: 'morphit-relay' }),
				{},
				{},
				((a: number) => a) as never
			);
			await c.query('COMMIT');
		} catch (err) {
			await c.query('ROLLBACK');
			throw err;
		} finally {
			c.release();
		}
	}
	const say = (from: string, to: string, time: Date, tag: string | null = P) =>
		fx.db.query(
			`INSERT INTO chat_messages (sender, recipient, ciphertext, header, created_at, source_trx_id, order_permlink)
			 VALUES ($1, $2, 'eA==', '{}'::jsonb, $3, $4, $5)`,
			[from, to, time, `rr-${++seq}`, tag]
		);
	async function due(account: string, now: Date): Promise<Record<string, unknown>[]> {
		const res = await reviewsDueRoute(fx.db, () => now).request(`/${account}/reviews-due`);
		expect(res.status).toBe(200);
		return ((await res.json()) as { items: Record<string, unknown>[] }).items;
	}
	const subscribe = (account: string, locale = 'en') =>
		fx.db.query(
			`INSERT INTO push_subscriptions (account, endpoint, p256dh, auth, privacy_mode, locale)
			 VALUES ($1, 'https://push.example/' || $1, 'k', 'a', 'standard', $2)`,
			[account, locale]
		);
	const offline = (account: string) =>
		fx.db.query(
			`INSERT INTO offline_notify_channels (account, channel, address_sealed, verified_at, locale, link_net)
			 VALUES ($1, 'matrix', 'x', now(), 'en', 'clearnet')`,
			[account]
		);
	const pushes = async (account: string) =>
		(
			await fx.db.query<{ category: string; title: string; body: string; click_path: string }>(
				`SELECT category, title, body, click_path FROM push_pending WHERE account = $1 ORDER BY id`,
				[account]
			)
		).rows;
	const notes = async () =>
		(
			await fx.db.query<{ s: string }>(
				`SELECT account || '>' || peer || ':' || order_permlink AS s FROM offline_notify_review_pending ORDER BY 1`
			)
		).rows.map((r) => r.s);

	/** Order, a chat both ways about it, and alice's BLURT at minute 20. */
	const DONE = at(20);
	async function theTrade(amount = '500.000 BLURT'): Promise<void> {
		await chain(at(1), order('bob'));
		await say('alice', 'bob', at(2));
		await say('bob', 'alice', at(4));
		await say('alice', 'bob', at(18));
		await say('bob', 'alice', at(19));
		await chain(DONE, transfer('alice', 'bob', amount));
	}

	it('the BLURT arrived: both sides have a trade to rate, and the owner may name his partner', async () => {
		await theTrade();
		const [b] = await due('bob', at(25));
		expect(b).toMatchObject({
			peer: 'alice',
			order_owner: 'bob',
			order_permlink: P,
			order_status: 'live',
			asset: 'BLURT',
			reviewed: false,
			peer_reviewed: false,
			blurt_in: 500,
			nameable: true,
			done_at: DONE.toISOString()
		});
		const [a] = await due('alice', at(25));
		expect(a).toMatchObject({ peer: 'bob', reviewed: false, blurt_in: null, nameable: false });
	});

	it('a review sent counts as rated even when the indexers refused it: nobody is asked twice', async () => {
		await theTrade();
		await chain(at(22), review('alice', 'bob'));
		const v = await fx.db.query<{ status: string }>(
			`SELECT status FROM ops WHERE op_id = 'morphit_feedback_v1'`
		);
		expect(v.rows[0]?.status).toBe('rejected');
		expect((await due('alice', at(25)))[0]).toMatchObject({ reviewed: true });
		expect((await due('bob', at(25)))[0]).toMatchObject({ reviewed: false, peer_reviewed: true });
	});

	it('no trade: only talking about an order, a small transfer, or a transfer between people who did not talk about it', async () => {
		await theTrade('10.000 BLURT');
		expect(await due('bob', at(25))).toEqual([]);
		await chain(at(30), order('carol', 'order-carol00001'));
		await chain(at(31), transfer('alice', 'carol', '500.000 BLURT'));
		await say('alice', 'carol', at(32), null);
		await say('carol', 'alice', at(33), null);
		expect(await due('carol', at(40))).toEqual([]);
		// …or one side alone did.
		await say('alice', 'carol', at(34), 'order-carol00001');
		expect(await due('carol', at(40))).toEqual([]);
		await say('carol', 'alice', at(35), 'order-carol00001');
		expect(await due('carol', at(40))).toHaveLength(1);
	});

	it("a stranger's review does not make a trade of someone who never wrote to him", async () => {
		await chain(at(1), order('bob'));
		await say('mallory', 'bob', at(2));
		await chain(at(3), review('mallory', 'bob'));
		expect(await due('bob', at(25))).toEqual([]);
	});

	it('two orders of one buyer: the transfer settles the one they were writing about', async () => {
		await theTrade();
		await fx.db.query(
			`INSERT INTO orders SELECT (jsonb_populate_record(o, jsonb_build_object(
			   'permlink', 'order-second0001', 'created_at', $1::timestamptz, 'source_trx_id', 'second'))).*
			   FROM orders o WHERE permlink = $2`,
			[at(40), P]
		);
		await say('alice', 'bob', at(41), 'order-second0001');
		await say('bob', 'alice', at(42), 'order-second0001');
		await chain(at(50), transfer('alice', 'bob', '700.000 BLURT'));
		const items = await due('bob', at(55));
		expect(items.map((i) => [i.order_permlink, i.blurt_in])).toEqual([
			['order-second0001', 700],
			[P, 500]
		]);
	});

	it('blocked either way: never brought up', async () => {
		await theTrade();
		await fx.db.query(
			`INSERT INTO blocks (blocker, blocked, state, since_block_num, since_trx_id,
			                     last_action_block_num, created_at, updated_at)
			 VALUES ('alice', 'bob', 'blocked', 1, 'b0', 1, now(), now())`
		);
		expect(await due('bob', at(25))).toEqual([]);
		expect(await due('alice', at(25))).toEqual([]);
	});

	it('reminds once a quarter of an hour later and once more the next day, then never again', async () => {
		await subscribe('bob');
		await offline('alice');
		await theTrade();
		expect(await runReviewReminders(fx.db, plus(DONE, REMIND_AFTER_MS - 1000))).toBe(0);
		const first = plus(DONE, REMIND_AFTER_MS);
		expect(await runReviewReminders(fx.db, first)).toBe(2);
		expect(await pushes('bob')).toEqual([
			{
				category: 'feedback',
				title: 'How did your trade go?',
				body: 'Your BLURT trade with @alice is done. Tap to rate @alice.',
				click_path: `/en/chat/alice?order=${P}&rate=1`
			}
		]);
		expect(await pushes('alice')).toEqual([]);
		expect(await notes()).toEqual([`alice>bob:${P}`]);
		expect(await runReviewReminders(fx.db, plus(first, 60_000))).toBe(0);
		// The relay sends (takes) the note; the next day both once more.
		await fx.db.query(`DELETE FROM offline_notify_review_pending`);
		const second = plus(first, REMIND_AGAIN_AFTER_MS);
		expect(await runReviewReminders(fx.db, second)).toBe(2);
		expect(await pushes('bob')).toHaveLength(2);
		expect(await notes()).toHaveLength(1);
		expect(await runReviewReminders(fx.db, plus(second, REMIND_AGAIN_AFTER_MS))).toBe(0);
		expect(await runReviewReminders(fx.db, plus(second, 3 * REMIND_AGAIN_AFTER_MS))).toBe(0);
	});

	it('not once rated, and nobody who turned nothing on', async () => {
		await theTrade();
		expect(await runReviewReminders(fx.db, at(60))).toBe(0);
		expect((await fx.db.query(`SELECT 1 FROM review_reminders`)).rowCount).toBe(0);
		await subscribe('alice', 'de');
		await subscribe('bob', 'de');
		await chain(at(30), review('alice', 'bob'));
		expect(await runReviewReminders(fx.db, at(60))).toBe(1);
		expect(await pushes('alice')).toEqual([]);
		expect((await pushes('bob'))[0]?.body).toBe(
			'Dein BLURT-Trade mit @alice ist fertig. Tippe, um @alice zu bewerten.'
		);
	});

	it('several trades to rate: one at a time, the newest first', async () => {
		await subscribe('bob');
		await theTrade();
		await fx.db.query(
			`INSERT INTO orders SELECT (jsonb_populate_record(o, jsonb_build_object(
			   'permlink', 'order-second0001', 'source_trx_id', 'second', 'status', 'completed',
			   'completed_counterparty', 'carol', 'completed_at', $1::timestamptz))).*
			   FROM orders o WHERE permlink = $2`,
			[at(30), P]
		);
		const about = async () => (await pushes('bob')).map((p) => p.body.match(/@(\w+)/)![1]);
		expect(await runReviewReminders(fx.db, at(60))).toBe(1);
		expect(await about()).toEqual(['carol']);
		expect(await runReviewReminders(fx.db, plus(at(60), REMIND_SPACING_MS - 60_000))).toBe(0);
		expect(await runReviewReminders(fx.db, plus(at(60), REMIND_SPACING_MS))).toBe(1);
		expect(await about()).toEqual(['carol', 'alice']);
	});

	it('v1.24.19: rated by the one who has not sent the BLURT: not done for the buyer', async () => {
		await subscribe('bob');
		await chain(at(1), order('bob'));
		await say('alice', 'bob', at(2));
		await say('bob', 'alice', at(4));
		await say('alice', 'bob', at(18));
		await say('bob', 'alice', at(19));
		await chain(DONE, review('alice', 'bob'));
		const missing = async (who: string) => (await due(who, at(60)))[0]!.awaiting_blurt;
		expect([await missing('bob'), await missing('alice')]).toEqual([true, true]);
		expect(await runReviewReminders(fx.db, at(60))).toBe(0);
		expect(await pushes('bob')).toEqual([]);
		// The BLURT comes: now it is.
		await chain(at(61), transfer('alice', 'bob', '500.000 BLURT'));
		expect([await missing('bob'), await missing('alice')]).toEqual([false, false]);
		expect(await runReviewReminders(fx.db, at(80))).toBe(1);
		expect(await pushes('bob')).toHaveLength(1);
	});

	it('v1.24.19: …nor by the seller completing his own order; the buyer’s own completion is', async () => {
		const done = (owner: string, who: string) =>
			fx.db.query(
				`UPDATE orders SET status = 'completed', completed_counterparty = $2, completed_at = $3,
				        counterparty_named_at = $3 WHERE account = $1`,
				[owner, who, DONE]
			);
		for (const [owner, other, side, missing] of [
			['alice', 'bob', 'sell', true],
			['bob', 'alice', 'buy', false]
		] as const) {
			await chain(at(1), order(owner, P, { side, fee_method: 'blurt' }));
			await fx.db.query(`UPDATE orders SET status = 'live' WHERE account = $1`, [owner]);
			await done(owner, other);
			expect((await due(owner, at(60)))[0]).toMatchObject({ awaiting_blurt: missing });
			await fx.db.query(`DELETE FROM orders WHERE account = $1`, [owner]);
		}
	});

	it('v1.24.19: …or the buyer says so himself (paid from another account): done for both', async () => {
		await chain(at(1), order('bob'));
		await say('alice', 'bob', at(2));
		await say('bob', 'alice', at(4));
		await subscribe('alice');
		await chain(DONE, review('bob', 'alice'));
		expect((await due('alice', at(60)))[0]).toMatchObject({ awaiting_blurt: false });
		expect(await runReviewReminders(fx.db, at(60))).toBe(1);
	});

	it('an old trade is left in peace', async () => {
		await subscribe('bob');
		await theTrade();
		expect(await runReviewReminders(fx.db, plus(DONE, 8 * 24 * 60 * 60_000))).toBe(0);
	});
});
