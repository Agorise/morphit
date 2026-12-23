/**
 * v1.24.12: a BLURT transfer between the two parties of an order is proof of
 * their trade, beside the two-way conversation (tradeTransfers.ts, chatGates.ts
 * hasProvenCounterparty), for ops in blocks stamped at or after
 * CONSENSUS_V4_ACTIVATION_TIME.
 *
 * The case that started it (made-up accounts, blocks and amounts): bob's first
 * order (a fee-waived buy of 1–5 USD of BLURT). alice sold him the BLURT after a
 * short chat about the order (three messages from her, one from him, a few
 * minutes in all). bob completed the order naming alice, and both reviewed each
 * other. The name was dropped and the reviews refused: their chat was not a
 * two-way conversation (two each way over fifteen minutes). Her 500 BLURT had
 * reached him on chain all the same.
 *
 * Real dispatcher (applyBlock, so the transfers are recorded by the block
 * walk), real handlers, real Postgres. Also: what is recorded (and not), the
 * fast notification path admits what the durable handler admits, the review
 * status offers the resend, and the partner list names the partner.
 *
 * Skips without TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { applyBlock } from '../../src/indexer/dispatcher';
import { CONSENSUS_V4_ACTIVATION_TIME } from '../../src/indexer/consensusActivation';
import { HeadTailer } from '../../src/indexer/headTailer';
import { feedbackStatusRoute } from '../../src/api/feedbackStatus';
import { orderCounterpartiesRoute } from '../../src/api/orderCounterparties';
import {
	INTEGRATION_ENABLED,
	setupWithMigrations,
	truncateAll,
	type IntegrationFixture
} from './harness';
import { fakeConfig, mockBlurt } from '../testutils/context';
import {
	block,
	customJson,
	transfer,
	trx,
	type ChainOp,
	type FakeBlock
} from '../testutils/fakeChain';

const V4 = new Date(CONSENSUS_V4_ACTIVATION_TIME);
/** `m` minutes after the activation time (negative: before it). */
const at4 = (m: number): Date => new Date(V4.getTime() + m * 60_000);
const PERMLINK = 'order-t7r4n5f3e2pq';
const WAIVER_ORDER = {
	permlink: PERMLINK,
	side: 'buy',
	asset: 'BLURT',
	fiat_currency: 'USD',
	amount_min: 1,
	amount_max: 5,
	price_model: { kind: 'spread', percent: 10 },
	location_region: null,
	payment_methods: ['pay_xmr', 'pay_btc'],
	terms: null,
	expires_at: '2027-03-01T00:00:00.000Z',
	fee_method: 'waived_first_buy',
	operator_tag: 'morphit-relay',
	lang: 'en'
};

const order = (signer: string): ChainOp => customJson(signer, 'morphit_order_v1', WAIVER_ORDER);
const complete = (signer: string, counterparty: string): ChainOp =>
	customJson(signer, 'morphit_order_complete_v1', { permlink: PERMLINK, counterparty });
const review = (signer: string, subject: string): ChainOp =>
	customJson(signer, 'morphit_feedback_v1', { subject, rating: 5, order_permlink: PERMLINK });

describe.skipIf(!INTEGRATION_ENABLED)('a BLURT transfer proves a trade (v1.24.12)', () => {
	let fx: IntegrationFixture;

	beforeAll(async () => {
		fx = await setupWithMigrations();
	}, 120_000);
	afterAll(async () => {
		await fx?.teardown();
	});
	beforeEach(async () => {
		await truncateAll(fx);
	});

	async function apply(num: number, b: FakeBlock): Promise<void> {
		const c = await fx.pool.connect();
		try {
			await c.query(`SET search_path TO "${fx.schema}"`);
			await c.query('BEGIN');
			await applyBlock(
				c,
				num,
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
	const atBlock = (num: number, time: Date, txs: ChainOp[][]): Promise<void> =>
		apply(num, block(num, time, txs.map(trx)));

	async function verdict(num: number, opId: string): Promise<string> {
		const r = await fx.db.query<{ s: string }>(
			`SELECT status || ':' || COALESCE(reject_reason, '') AS s
			   FROM ops WHERE block_num = $1 AND op_id = $2`,
			[num, opId]
		);
		return r.rows.map((x) => x.s).join(',');
	}

	/** A message on chain, tagged with the order unless `tag` is null. */
	let seq = 0;
	async function say(
		from: string,
		to: string,
		time: Date,
		tag: string | null = PERMLINK
	): Promise<void> {
		await fx.db.query(
			`INSERT INTO chat_messages (sender, recipient, ciphertext, header, created_at, source_trx_id, order_permlink)
			 VALUES ($1, $2, 'eA==', '{}'::jsonb, $3, $4, $5)`,
			[from, to, time, `chat-${++seq}`, tag]
		);
	}
	/** The short chat of the case: three from alice, one from bob, 4 minutes. */
	async function shortChat(start: Date, tag: string | null = PERMLINK): Promise<void> {
		await say('alice', 'bob', start, tag);
		await say('alice', 'bob', new Date(start.getTime() + 60_000), tag);
		await say('bob', 'alice', new Date(start.getTime() + 120_000), tag);
		await say('alice', 'bob', new Date(start.getTime() + 240_000), tag);
	}

	async function partner(): Promise<string | null> {
		const r = await fx.db.query<{ p: string | null }>(
			`SELECT completed_counterparty AS p FROM orders WHERE account = 'bob' AND permlink = $1`,
			[PERMLINK]
		);
		return r.rows[0]?.p ?? null;
	}
	async function recorded(): Promise<string[]> {
		const r = await fx.db.query<{ s: string }>(
			`SELECT block_num || ':' || sender || '>' || recipient || ':' || amount_blurt AS s
			   FROM trade_transfers ORDER BY block_num, trx_in_block, op_in_trx`
		);
		return r.rows.map((x) => x.s);
	}
	async function reviews(): Promise<string[]> {
		const r = await fx.db.query<{ s: string }>(
			`SELECT reviewer || '>' || subject || ':chat=' || has_verified_chat || ':transfer=' || proven_by_transfer AS s
			   FROM feedback ORDER BY reviewer`
		);
		return r.rows.map((x) => x.s);
	}
	const fast = (reviewer: string, subject: string, time: Date): Promise<boolean> =>
		(
			new HeadTailer({} as never, fx.db, {} as never) as unknown as {
				fastFeedbackAllowed(
					fb: { reviewer: string; subject: string; rating: number; orderPermlink: string },
					createdAt: Date
				): Promise<boolean>;
			}
		).fastFeedbackAllowed({ reviewer, subject, rating: 5, orderPermlink: PERMLINK }, time);
	const status = async (
		reviewer: string,
		subject: string,
		now: Date
	): Promise<Record<string, unknown>> => {
		const res = await feedbackStatusRoute(fx.db, () => now).request(
			`/status?reviewer=${reviewer}&subject=${subject}&order_permlink=${PERMLINK}`
		);
		expect(res.status).toBe(200);
		return (await res.json()) as Record<string, unknown>;
	};

	/** The case from `start` minutes after the activation time: order, short
	 *  chat, alice's transfer (`amount`), completion naming alice. */
	async function theCase(
		start: number,
		amount = '500.000 BLURT',
		from = 'alice',
		to = 'bob'
	): Promise<void> {
		await atBlock(80000001, at4(start), [[order('bob')]]);
		await shortChat(at4(start + 2));
		await atBlock(80000002, at4(start + 8), [[transfer(from, to, amount)]]);
		await atBlock(80000003, at4(start + 10), [[complete('bob', 'alice')]]);
	}

	it('the case: the partner is named and both reviews are indexed, as proven by the transfer', async () => {
		await theCase(1);
		expect(await recorded()).toEqual(['80000002:alice>bob:500.000']);
		expect(await verdict(80000003, 'morphit_order_complete_v1')).toBe('applied:');
		expect(await partner()).toBe('alice');

		expect(await fast('alice', 'bob', at4(12))).toBe(true);
		await atBlock(80000004, at4(12), [[review('alice', 'bob')]]);
		await atBlock(80000005, at4(13), [[review('bob', 'alice')]]);
		expect(await verdict(80000004, 'morphit_feedback_v1')).toBe('applied:');
		expect(await verdict(80000005, 'morphit_feedback_v1')).toBe('applied:');
		// Neither claims a conversation it did not have.
		expect(await reviews()).toEqual([
			'alice>bob:chat=false:transfer=true',
			'bob>alice:chat=false:transfer=true'
		]);
	});

	it('before the activation time: exactly the old verdicts (name dropped, review refused), and nothing recorded', async () => {
		await theCase(-60);
		expect(await recorded()).toEqual([]);
		expect(await partner()).toBeNull();
		expect(await fast('alice', 'bob', at4(-45))).toBe(false);
		await atBlock(80000004, at4(-45), [[review('alice', 'bob')]]);
		expect(await verdict(80000004, 'morphit_feedback_v1')).toBe(
			'rejected:order_permlink_not_found_or_unverified'
		);
	});

	it('a transfer from before the activation time does not prove a completion after it', async () => {
		await atBlock(80000001, at4(-30), [[order('bob')]]);
		await shortChat(at4(-28));
		await atBlock(80000002, at4(-20), [[transfer('alice', 'bob', '500.000 BLURT')]]);
		await atBlock(80000003, at4(5), [[complete('bob', 'alice')]]);
		expect(await recorded()).toEqual([]);
		expect(await partner()).toBeNull();
	});

	it('no message about the order between them: the transfer alone proves nothing', async () => {
		await atBlock(80000001, at4(1), [[order('bob')]]);
		await shortChat(at4(3), null);
		await atBlock(80000002, at4(9), [[transfer('alice', 'bob', '500.000 BLURT')]]);
		await atBlock(80000003, at4(11), [[complete('bob', 'alice')]]);
		expect(await recorded()).toEqual(['80000002:alice>bob:500.000']);
		expect(await partner()).toBeNull();
	});

	it('below the minimum (49.999 BLURT) is not recorded and proves nothing', async () => {
		await theCase(1, '49.999 BLURT');
		expect(await recorded()).toEqual([]);
		expect(await partner()).toBeNull();
	});

	it('BLURT to someone else proves nothing between these two', async () => {
		await atBlock(80000000, at4(0), [[order('carol')]]);
		await theCase(1, '500.000 BLURT', 'alice', 'carol');
		expect(await recorded()).toEqual(['80000002:alice>carol:500.000']);
		expect(await partner()).toBeNull();
	});

	it('the other way (the owner sends the BLURT, as on a sell order) proves it too', async () => {
		await theCase(1, '500.000 BLURT', 'bob', 'alice');
		expect(await partner()).toBe('alice');
	});

	it('a transfer before the order was posted (both after the activation time) proves nothing', async () => {
		await atBlock(79999990, at4(1), [[order('dave')]]);
		await atBlock(79999999, at4(2), [[transfer('alice', 'bob', '500.000 BLURT')]]);
		await atBlock(80000001, at4(5), [[order('bob')]]);
		await shortChat(at4(6));
		await atBlock(80000003, at4(15), [[complete('bob', 'alice')]]);
		expect(await partner()).toBeNull();
	});

	it('a transfer neither of whose accounts holds an order is not recorded', async () => {
		await atBlock(80000002, at4(1), [[transfer('alice', 'bob', '500.000 BLURT')]]);
		expect(await recorded()).toEqual([]);
	});

	it('an order and a transfer to its owner in the same block: recorded (the post-pass), once', async () => {
		await atBlock(80000001, at4(1), [[order('bob')], [transfer('alice', 'bob', '500.000 BLURT')]]);
		expect(await recorded()).toEqual(['80000001:alice>bob:500.000']);
		// Applying the block again records nothing twice.
		await expect(
			atBlock(80000001, at4(1), [[order('bob')], [transfer('alice', 'bob', '500.000 BLURT')]])
		).resolves.toBeUndefined();
		expect(await recorded()).toEqual(['80000001:alice>bob:500.000']);
	});

	it('the review status offers the resend once the transfer is recorded', async () => {
		await atBlock(80000001, at4(1), [[order('bob')]]);
		await shortChat(at4(3));
		await atBlock(80000003, at4(10), [[complete('bob', 'alice')]]);
		await atBlock(80000004, at4(11), [[review('alice', 'bob')]]);
		expect(await verdict(80000004, 'morphit_feedback_v1')).toBe(
			'rejected:order_permlink_not_found_or_unverified'
		);
		// No transfer yet, no partner named: nothing to offer.
		expect(await status('alice', 'bob', at4(12))).not.toHaveProperty('resend_from');
	});

	it('on a paid order: refused for its conversation, then offered again once the BLURT moved, then indexed', async () => {
		// The order as a paid one (its fee verified): a review may cite it when
		// the two talked about it (reviewCitation.ts), so the conversation gate
		// is what refuses the short chat.
		await atBlock(80000001, at4(1), [[order('bob')]]);
		await fx.db.query(
			`UPDATE orders SET fee_method = 'xmr', fee_status = 'verified' WHERE account = 'bob' AND permlink = $1`,
			[PERMLINK]
		);
		await shortChat(at4(3));
		await atBlock(80000004, at4(9), [[review('alice', 'bob')]]);
		expect(await verdict(80000004, 'morphit_feedback_v1')).toBe(
			'rejected:no_verified_counterparty'
		);
		expect(await status('alice', 'bob', at4(10))).not.toHaveProperty('resend_from');

		await atBlock(80000005, at4(12), [[transfer('alice', 'bob', '500.000 BLURT')]]);
		expect(await status('alice', 'bob', at4(13))).toMatchObject({
			state: 'refused',
			reason: 'no_verified_counterparty',
			resend_from: at4(13).toISOString()
		});
		await atBlock(80000006, at4(14), [[review('alice', 'bob')]]);
		expect(await verdict(80000006, 'morphit_feedback_v1')).toBe('applied:');
		expect(await reviews()).toEqual(['alice>bob:chat=false:transfer=true']);
	});

	it('the partner list marks a transfer-proven partner as one that can be named', async () => {
		await atBlock(80000001, at4(1), [[order('bob')]]);
		await shortChat(at4(3));
		const before = await orderCounterpartiesRoute(fx.db).request(
			`/bob/counterparty_lists?permlinks=${PERMLINK}`
		);
		const b = (await before.json()) as {
			lists: Record<string, { peer: string; reviewable: boolean }[]>;
		};
		expect(b.lists[PERMLINK]).toEqual([{ peer: 'alice', reviewable: false }]);
		await atBlock(80000002, at4(8), [[transfer('alice', 'bob', '500.000 BLURT')]]);
		const after = await orderCounterpartiesRoute(fx.db).request(
			`/bob/counterparty_lists?permlinks=${PERMLINK}`
		);
		const a = (await after.json()) as {
			lists: Record<string, { peer: string; reviewable: boolean }[]>;
		};
		expect(a.lists[PERMLINK]).toEqual([{ peer: 'alice', reviewable: true }]);
	});
});
