/**
 * v1.24.15: the partner who paid for a newcomer's free first order can review it
 * although its owner never came back to complete it (reviewCitation.ts, FIRST
 * PARTNER), for reviews in blocks stamped at or after
 * CONSENSUS_V5_ACTIVATION_TIME.
 *
 * The case that started it (made-up accounts and amounts): bob, new here,
 * bought BLURT from alice with Monero. Both coins arrived. bob closed the page
 * before his app could complete the order, and alice's review was refused for
 * that: only his key can sign the completion.
 *
 * And the bound that makes a free order useless for farming reviews: one free
 * order, one partner. Real dispatcher, handlers and Postgres. Skips without
 * TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { applyBlock } from '../../src/indexer/dispatcher';
import {
	CONSENSUS_V4_ACTIVATION_TIME,
	CONSENSUS_V5_ACTIVATION_TIME
} from '../../src/indexer/consensusActivation';
import { HeadTailer } from '../../src/indexer/headTailer';
import { feedbackStatusRoute } from '../../src/api/feedbackStatus';
import {
	INTEGRATION_ENABLED,
	setupWithMigrations,
	truncateAll,
	type IntegrationFixture
} from './harness';
import { fakeConfig, mockBlurt } from '../testutils/context';
import { block, customJson, transfer, trx, type ChainOp } from '../testutils/fakeChain';

const V5 = new Date(CONSENSUS_V5_ACTIVATION_TIME);
/** `m` minutes after the activation time (negative: before it). */
const at5 = (m: number): Date => new Date(V5.getTime() + m * 60_000);
const P = 'order-t7r4n5f3e2pq';
const REFUSED = 'rejected:order_permlink_not_found_or_unverified';

const order = (signer: string, permlink = P): ChainOp =>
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
		lang: 'en'
	});
const complete = (signer: string, counterparty?: string): ChainOp =>
	customJson(signer, 'morphit_order_complete_v1', {
		permlink: P,
		...(counterparty === undefined ? {} : { counterparty })
	});
const cancel = (signer: string): ChainOp =>
	customJson(signer, 'morphit_order_cancel_v1', { permlink: P });
const review = (signer: string, subject: string, rating = 5): ChainOp =>
	customJson(signer, 'morphit_feedback_v1', { subject, rating, order_permlink: P });

describe.skipIf(!INTEGRATION_ENABLED)('a review by the first partner who paid (v1.24.15)', () => {
	let fx: IntegrationFixture;
	let other: IntegrationFixture;
	beforeAll(async () => {
		fx = await setupWithMigrations();
		other = await setupWithMigrations();
	}, 120_000);
	afterAll(async () => {
		await fx?.teardown();
		await other?.teardown();
	});
	let num = 0;
	let seq = 0;
	beforeEach(async () => {
		await truncateAll(fx);
		await truncateAll(other);
		num = 80000000;
	});

	async function apply(n: number, b: unknown, into: IntegrationFixture): Promise<void> {
		const c = await into.pool.connect();
		try {
			await c.query(`SET search_path TO "${into.schema}"`);
			await c.query('BEGIN');
			await applyBlock(
				c,
				n,
				b as never,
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
	const applied: { n: number; b: unknown }[] = [];
	/** One block at `time`, one transaction per op. Its reviews' verdicts. */
	async function chain(time: Date, ...ops: ChainOp[]): Promise<string[]> {
		const n = ++num;
		const b = block(
			n,
			time,
			ops.map((o) => trx([o]))
		);
		applied.push({ n, b });
		await apply(n, b, fx);
		const r = await fx.db.query<{ s: string }>(
			`SELECT status || ':' || COALESCE(reject_reason, '') AS s FROM ops
			  WHERE block_num = $1 AND op_id = 'morphit_feedback_v1' ORDER BY trx_in_block`,
			[n]
		);
		return r.rows.map((x) => x.s);
	}
	const say = async (from: string, to: string, time: Date, tag: string | null = P) => {
		seq++;
		for (const into of [fx, other])
			await into.db.query(
				`INSERT INTO chat_messages (sender, recipient, ciphertext, header, created_at, source_trx_id, order_permlink)
				 VALUES ($1, $2, 'eA==', '{}'::jsonb, $3, $4, $5)`,
				[from, to, time, `fp-${seq}`, tag]
			);
	};
	/** A conversation that clears the handler's own bar, about the order. */
	const talk = async (a: string, b: string, start: Date, tag: string | null = P) => {
		for (const [m, from, to] of [
			[0, a, b],
			[2, b, a],
			[9, a, b],
			[17, b, a]
		] as const)
			await say(from, to, new Date(start.getTime() + m * 60_000), tag);
	};
	const fast = (reviewer: string, subject: string, time: Date): Promise<boolean> =>
		(
			new HeadTailer({} as never, fx.db, {} as never) as unknown as {
				fastFeedbackAllowed(
					fb: { reviewer: string; subject: string; rating: number; orderPermlink: string },
					createdAt: Date
				): Promise<boolean>;
			}
		).fastFeedbackAllowed({ reviewer, subject, rating: 5, orderPermlink: P }, time);
	const status = async (now: Date, reviewer = 'alice', subject = 'bob') =>
		(await (
			await feedbackStatusRoute(fx.db, () => now).request(
				`/status?reviewer=${reviewer}&subject=${subject}&order_permlink=${P}`
			)
		).json()) as Record<string, unknown>;

	/** bob's order, their conversation, alice's BLURT, from `start` on. */
	async function trade(start: number, amount = '500.000 BLURT'): Promise<void> {
		await chain(at5(start), order('bob'));
		await talk('alice', 'bob', at5(start + 1));
		await chain(at5(start + 20), transfer('alice', 'bob', amount));
	}

	it('the case: bob never came back. Refused before the time, told when it will count, and counted from it', async () => {
		await trade(-3000);
		expect(await chain(at5(-2900), review('alice', 'bob'))).toEqual([REFUSED]);
		const told = await status(at5(-2800));
		expect(told).toMatchObject({ state: 'refused', resend_from: V5.toISOString(), rating: 5 });
		expect(told).not.toHaveProperty('waiting_for_transfer');
		// A second before the time: still the old rule, on both paths.
		const last = new Date(V5.getTime() - 1000);
		expect(await fast('alice', 'bob', last)).toBe(false);
		expect(await chain(last, review('alice', 'bob'))).toEqual([REFUSED]);
		// From the time on.
		expect(await status(at5(5))).toMatchObject({ resend_from: at5(5).toISOString() });
		expect(await fast('alice', 'bob', V5)).toBe(true);
		expect(await chain(V5, review('alice', 'bob'))).toEqual(['applied:']);
		expect(await chain(at5(1), review('bob', 'alice'))).toEqual(['applied:']);
		const fb = await fx.db.query<{ s: string }>(
			`SELECT reviewer || '>' || subject || ':' || order_account AS s FROM feedback ORDER BY 1`
		);
		expect(fb.rows.map((r) => r.s)).toEqual(['alice>bob:bob', 'bob>alice:bob']);
		// No welcome bonus for a free order, and bob's order is still his to close.
		expect((await fx.db.query(`SELECT 1 FROM relay_pending_transfers`)).rowCount).toBe(0);
		expect((await fx.db.query(`SELECT 1 FROM orders WHERE status = 'live'`)).rowCount).toBe(1);
	});

	it('bob comes back before the time: his completion makes it count at once, as before', async () => {
		await trade(-3000);
		expect(await chain(at5(-2900), review('alice', 'bob'))).toEqual([REFUSED]);
		await chain(at5(-2800), complete('bob', 'alice'));
		expect(await status(at5(-2700))).toMatchObject({ resend_from: at5(-2700).toISOString() });
		expect(await chain(at5(-2700), review('alice', 'bob'))).toEqual(['applied:']);
	});

	it('whatever became of the order: completed naming nobody, or cancelled to dodge a bad review', async () => {
		for (const end of [complete('bob'), cancel('bob')]) {
			await truncateAll(fx);
			await trade(10);
			await chain(at5(40), end);
			expect(await chain(at5(50), review('alice', 'bob', 1))).toEqual(['applied:']);
		}
	});

	it('nothing counts without the BLURT: none, too little, or sent before the order', async () => {
		await chain(at5(1), order('bob'));
		await talk('alice', 'bob', at5(2));
		expect(await chain(at5(30), review('alice', 'bob'))).toEqual([REFUSED]);
		// …and she is told what is missing.
		expect(await status(at5(31))).toMatchObject({
			waiting_for_transfer: { from: 'alice', to: 'bob' }
		});
		await chain(at5(40), transfer('alice', 'bob', '49.999 BLURT'));
		expect(await chain(at5(41), review('alice', 'bob'))).toEqual([REFUSED]);
		await chain(at5(42), transfer('alice', 'bob', '50.000 BLURT'));
		expect(await chain(at5(43), review('alice', 'bob'))).toEqual(['applied:']);
	});

	it('BLURT from someone bob never wrote to about the order makes no partner of them', async () => {
		await chain(at5(1), order('bob'));
		// A real conversation, but about something else; only she names the order.
		await talk('mallory', 'bob', at5(2), null);
		await say('mallory', 'bob', at5(20));
		await chain(at5(25), transfer('mallory', 'bob', '500.000 BLURT'));
		expect(await fast('mallory', 'bob', at5(30))).toBe(false);
		expect(await chain(at5(30), review('mallory', 'bob', 1))).toEqual([REFUSED]);
		const s = await status(at5(31), 'mallory');
		expect(s).not.toHaveProperty('resend_from');
		expect(s).not.toHaveProperty('waiting_for_transfer');
		// He answers about it: now they dealt with each other.
		await say('bob', 'mallory', at5(40));
		expect(await chain(at5(41), review('mallory', 'bob', 1))).toEqual(['applied:']);
	});

	it('a message bob writes only after the review proves nothing for that review', async () => {
		await chain(at5(1), order('bob'));
		await talk('alice', 'bob', at5(2), null);
		await chain(at5(25), transfer('alice', 'bob', '500.000 BLURT'));
		await say('bob', 'alice', at5(60));
		expect(await chain(at5(30), review('alice', 'bob'))).toEqual([REFUSED]);
	});

	describe('one free order, one partner', () => {
		it('only the first who paid, in block order and inside one block', async () => {
			await trade(1);
			await talk('carol', 'bob', at5(30));
			await chain(at5(50), transfer('carol', 'bob', '900.000 BLURT'));
			expect(await fast('carol', 'bob', at5(60))).toBe(false);
			expect(await chain(at5(60), review('carol', 'bob'))).toEqual([REFUSED]);
			expect(await chain(at5(61), review('bob', 'carol'))).toEqual([REFUSED]);
			const s = await status(at5(62), 'carol');
			expect(s).not.toHaveProperty('waiting_for_transfer');
			expect(await chain(at5(63), review('alice', 'bob'))).toEqual(['applied:']);

			await truncateAll(fx);
			await chain(at5(1), order('bob'));
			await talk('alice', 'bob', at5(2));
			await talk('carol', 'bob', at5(2));
			await chain(
				at5(30),
				transfer('carol', 'bob', '60.000 BLURT'),
				transfer('alice', 'bob', '60.000 BLURT')
			);
			expect(await chain(at5(31), review('alice', 'bob'), review('carol', 'bob'))).toEqual([
				REFUSED,
				'applied:'
			]);
		});

		it('small change from someone else first does not take the place', async () => {
			await chain(at5(1), order('bob'));
			await talk('alice', 'bob', at5(2));
			await chain(at5(20), transfer('morphit-relay', 'bob', '4.000 BLURT'));
			await chain(at5(21), transfer('alice', 'bob', '500.000 BLURT'));
			expect(await chain(at5(30), review('alice', 'bob'))).toEqual(['applied:']);
		});

		it('bob named someone else: the first payer does not count any more', async () => {
			await trade(1);
			await talk('carol', 'bob', at5(30));
			await chain(at5(50), complete('bob', 'carol'));
			expect(await chain(at5(60), review('alice', 'bob'))).toEqual([REFUSED]);
		});

		it('a partner named after the first payer was reviewed does not count as a second one', async () => {
			await trade(1);
			expect(await chain(at5(25), review('alice', 'bob'))).toEqual(['applied:']);
			await talk('carol', 'bob', at5(30));
			await chain(at5(50), transfer('carol', 'bob', '900.000 BLURT'));
			await chain(at5(51), complete('bob', 'carol'));
			expect(await chain(at5(60), review('carol', 'bob'))).toEqual([REFUSED]);
			expect(await chain(at5(61), review('bob', 'carol'))).toEqual([REFUSED]);
		});

		it('naming the first payer afterwards changes nothing for the pair', async () => {
			await trade(1);
			expect(await chain(at5(25), review('alice', 'bob'))).toEqual(['applied:']);
			await chain(at5(30), complete('bob', 'alice'));
			expect(await chain(at5(31), review('bob', 'alice'))).toEqual(['applied:']);
		});
	});

	it('before the time, a partner named second was judged by the old rule; replaying gives every node the same reviews', async () => {
		applied.length = 0;
		await trade(-60);
		await chain(at5(-30), review('alice', 'bob')); // refused then
		await chain(at5(1), review('alice', 'bob'));
		await talk('carol', 'bob', at5(5));
		await chain(at5(30), transfer('carol', 'bob', '70.000 BLURT'));
		await chain(at5(31), complete('bob', 'carol'));
		await chain(at5(32), review('carol', 'bob'));
		const rows = async (from: IntegrationFixture) =>
			(
				await from.db.query<{ s: string }>(
					`SELECT block_num || ':' || signer || ':' || status AS s FROM ops
					  WHERE op_id = 'morphit_feedback_v1' ORDER BY block_num, trx_in_block`
				)
			).rows.map((r) => r.s.replace(/^\d+:/, ''));
		// A node replaying the same blocks later, with every message already in
		// its table (stamped by the chain, so "later" says nothing).
		for (const { n, b } of applied) await apply(n, b, other);
		expect(await rows(fx)).toEqual(['alice:rejected', 'alice:applied', 'carol:rejected']);
		expect(await rows(other)).toEqual(await rows(fx));
	});

	it('with the v1.24.12 proof: a short chat and the BLURT are enough', async () => {
		expect(V5.getTime()).toBeGreaterThan(Date.parse(CONSENSUS_V4_ACTIVATION_TIME));
		await chain(at5(1), order('bob'));
		await say('alice', 'bob', at5(2));
		await say('bob', 'alice', at5(3));
		await chain(at5(5), transfer('alice', 'bob', '500.000 BLURT'));
		expect(await chain(at5(6), review('alice', 'bob'))).toEqual(['applied:']);
	});
});
