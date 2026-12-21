/**
 * the low-balance dust refill.
 *
 *  - an account whose only orders never paid their listing fee
 *    ('missing') was refilled like a paying user, every cooldown.
 *  - the "atomic" WHERE NOT EXISTS check-and-insert is not atomic
 *    under READ COMMITTED; two scanners on one database (two indexer
 *    processes) both queued a refill for the same account (DB-9). The v66
 *    partial unique index plus ON CONFLICT makes the second a no-op.
 *
 * Real scanner, real Postgres; only the chain balance read is stubbed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LowBalanceScanner, topUpEligibility } from '../../src/indexer/lowBalanceScanner';
import {
	INTEGRATION_ENABLED,
	setupWithMigrations,
	truncateAll,
	type IntegrationFixture
} from './harness';
import { mockBlurt } from '../testutils/context';

const config = {
	intervalMs: 0,
	thresholdBlurt: 1,
	activityWindowDays: 30,
	refillCooldownDays: 7,
	refillAmountBlurt: 0.5,
	maxBatch: 50
};

describe.skipIf(!INTEGRATION_ENABLED)('low-balance dust refill', () => {
	let fx: IntegrationFixture;
	beforeAll(async () => {
		fx = await setupWithMigrations();
	});
	afterAll(async () => {
		await fx?.teardown();
	});
	beforeEach(async () => {
		await truncateAll(fx);
		for (const [who, fee] of [
			['payer', 'verified'],
			['freeloader', 'missing']
		]) {
			await fx.db.query(
				`INSERT INTO accounts (name, creator, created_block_num, created_block_time, created_trx_id)
				 VALUES ($1, 'morphit-relay', 1, NOW(), 'x')`,
				[who]
			);
			await fx.db.query(
				`INSERT INTO orders (account, permlink, side, asset, fiat_currency, price_model, payment_methods,
				                     status, created_at, updated_at, fee_status, fee_method, operator_tag)
				 VALUES ($1, 'o1', 'sell', 'BTC', 'USD', '{}'::jsonb, ARRAY['cash'], 'live', NOW(), NOW(), $2, 'blurt', 'mine')`,
				[who, fee]
			);
		}
	});

	const scanner = () =>
		new LowBalanceScanner(
			fx.db,
			mockBlurt({
				getAccounts: (async (names: readonly string[]) =>
					new Map(names.map((n) => [n, { balance: '0.010 BLURT' }]))) as never
			}),
			'morphit-relay',
			config as never,
			'mine'
		);

	it('only an account that paid a listing fee is refilled', async () => {
		await scanner().scanOnce();
		const rows = await fx.db.query<{ recipient: string }>(
			`SELECT recipient FROM relay_pending_transfers WHERE reason = 'dust_refill' ORDER BY 1`
		);
		expect(rows.rows.map((r) => r.recipient)).toEqual(['payer']);
	});

	// v1.24.10: a new member who only answers other people's orders posts no
	// order of their own, so the fee-paid-order rule never refilled them —
	// they chatted their signup BLURT away and were stuck. An account THIS
	// instance's relay created (the site already paid ~104 BLURT for it) that
	// chatted in the activity window now qualifies too. Another creator's
	// account, or one whose chat is older than the window, still does not.
	it('a member this relay signed up who only chats is refilled; others are not', async () => {
		await fx.db.query(`DELETE FROM orders`);
		const rows: [string, string, string][] = [
			['chatter', 'morphit-relay', '1 hour'],
			['outsider', 'someone-else', '1 hour'],
			['oldchatter', 'morphit-relay', '60 days']
		];
		for (const [who, creator, ago] of rows) {
			await fx.db.query(
				`INSERT INTO accounts (name, creator, created_block_num, created_block_time, created_trx_id)
				 VALUES ($1, $2, 1, NOW(), 'x')`,
				[who, creator]
			);
			await fx.db.query(
				`INSERT INTO chat_messages (sender, recipient, ciphertext, header, created_at, source_trx_id)
				 VALUES ($1, 'payer', 'c', '{}'::jsonb, NOW() - $2::interval, $3)`,
				[who, ago, `trx-${who}`]
			);
		}
		await scanner().scanOnce();
		const got = await fx.db.query<{ recipient: string }>(
			`SELECT recipient FROM relay_pending_transfers WHERE reason = 'dust_refill' ORDER BY 1`
		);
		expect(got.rows.map((r) => r.recipient)).toEqual(['chatter']);
	});

	// GET /v1/account/:account/topup answers with the scanner's own rule, so
	// the chat promises a top-up only to someone the scanner would refill.
	it('topUpEligibility agrees with the scanner, and honours the cooldown', async () => {
		const opts = {
			relayAccount: 'morphit-relay',
			instanceOperatorTag: 'mine',
			activityWindowDays: 30,
			refillCooldownDays: 7
		};
		expect(await topUpEligibility(fx.db, opts, 'payer')).toEqual({
			eligible: true,
			cooldown_until: null
		});
		expect((await topUpEligibility(fx.db, opts, 'freeloader')).eligible).toBe(false);
		expect((await topUpEligibility(fx.db, opts, 'nobody')).eligible).toBe(false);
		expect(
			(await topUpEligibility(fx.db, { ...opts, instanceOperatorTag: undefined }, 'payer')).eligible
		).toBe(false);
		await scanner().scanOnce();
		const after = await topUpEligibility(fx.db, opts, 'payer');
		expect(after.eligible).toBe(false);
		expect(after.cooldown_until).not.toBeNull();
	});

	it('two scanners running at once queue one refill, not two', async () => {
		for (let round = 0; round < 5; round++) {
			await fx.db.query(`DELETE FROM relay_pending_transfers`);
			await Promise.all([scanner().scanOnce(), scanner().scanOnce(), scanner().scanOnce()]);
			const n = await fx.db.query<{ n: number }>(
				`SELECT COUNT(*)::int AS n FROM relay_pending_transfers WHERE recipient = 'payer'`
			);
			expect(n.rows[0]!.n).toBe(1);
		}
	});
});
