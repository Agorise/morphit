import { describe, expect, it, vi } from 'vitest';
import type { SignedTransaction } from '@beblurt/dblurt';
import { cryptoUtils, PrivateKey, DEFAULT_CHAIN_ID } from '@beblurt/dblurt';
import { BroadcastUnavailableError, ChainRejectedError } from './broadcastTransport';
import { SETTLED_BLOCKS, SETTLE_LIMIT_MS, sendOnce, settle, type SendDeps } from './sendOnce';
import { signedTransactionId } from './sign';

const T0 = Date.parse('2026-12-27T12:00:00Z');
/** The chain's head at T0; one block every 3 s. */
const HEAD0 = 65_536 * 900 + 1;
const tx = {
	ref_block_num: 1,
	ref_block_prefix: 2,
	expiration: '2026-12-27T12:01:00',
	operations: [['transfer', { from: 'a', to: 'b', amount: '1.000 BLURT', memo: '' }]],
	extensions: [],
	signatures: ['00']
} as unknown as SignedTransaction;
const offline = () => Promise.reject(new BroadcastUnavailableError('offline'));

/** A pretend chain with a clock: `sleep` moves it on. */
function world(o: {
	submit: (n: number, ms: number) => Promise<{ block_num: number; trx_id: string }>;
	lookup?: (ms: number) => 'found' | 'not_found' | 'unknown';
	online?: (ms: number) => boolean;
	/** The block that holds it, once the chain has got there. */
	inBlock?: number;
	readable?: (num: number, ms: number) => boolean;
	startMs?: number;
}) {
	let ms = o.startMs ?? 0;
	let n = 0;
	const headAt = () => HEAD0 + Math.floor(ms / 3_000);
	const block = vi.fn(async (num: number) => {
		if (num > headAt() || !(o.readable?.(num, ms) ?? true)) return null;
		return { ids: num === o.inBlock ? ['x', 'id1'] : ['x'], time: T0 + (num - HEAD0) * 3_000 };
	});
	const submit = vi.fn(() => o.submit(++n, ms));
	const deps: SendDeps = {
		submit,
		lookup: async () => {
			const seen = o.lookup?.(ms) ?? 'not_found';
			return seen === 'found' ? { block: 8 } : seen;
		},
		head: async () =>
			(o.online?.(ms) ?? true) ? { number: headAt(), time: T0 + (headAt() - HEAD0) * 3_000 } : null,
		block,
		idOf: () => 'id1',
		now: () => ms,
		sleep: async (d) => void (ms += d)
	};
	return { deps, submit, block, elapsed: () => ms };
}

describe('sendOnce', () => {
	it('in a block at once: sent, nothing is checked', async () => {
		const w = world({ submit: async () => ({ block_num: 7, trx_id: 'id1' }) });
		const checking = vi.fn();
		expect(await sendOnce(tx, checking, w.deps)).toEqual({ kind: 'sent', trxId: 'id1', block: 7 });
		expect(checking).not.toHaveBeenCalled();
		expect(w.submit).toHaveBeenCalledTimes(1);
	});
	it('refused by the chain: the reason, at once', async () => {
		const error = new ChainRejectedError('Account does not have sufficient funds');
		const w = world({ submit: () => Promise.reject(error) });
		expect(await sendOnce(tx, undefined, w.deps)).toEqual({ kind: 'rejected', error });
	});
	it('the answer got lost but the payment landed: sent, not "try again"', async () => {
		const w = world({ submit: offline, lookup: (ms) => (ms >= 6_000 ? 'found' : 'not_found') });
		const checking = vi.fn();
		expect(await sendOnce(tx, checking, w.deps)).toEqual({ kind: 'sent', trxId: 'id1', block: 8 });
		expect(checking).toHaveBeenCalledTimes(1);
	});
	it('never reached the instance: the SAME signed transaction is handed in again', async () => {
		const w = world({
			submit: (n) => (n < 3 ? offline() : Promise.resolve({ block_num: 9, trx_id: 'id1' }))
		});
		expect(await sendOnce(tx, undefined, w.deps)).toEqual({ kind: 'sent', trxId: 'id1', block: 9 });
		expect(w.submit.mock.calls.every((c) => (c as unknown[])[0] === tx)).toBe(true);
	});
	it.each([
		'Duplicate transaction check failed',
		'transaction expiration exception',
		'This transaction is already on the Blurt network and is being confirmed.'
	])('"%s" does not mean it failed: the chain is asked', async (reason) => {
		const w = world({
			submit: () => Promise.reject(new ChainRejectedError(reason)),
			lookup: (ms) => (ms >= 3_000 ? 'found' : 'not_found')
		});
		expect((await sendOnce(tx, undefined, w.deps)).kind).toBe('sent');
	});
	it('a node that gave up waiting for a block (block -1) is not a payment', async () => {
		const w = world({ submit: async () => ({ block_num: -1, trx_id: 'id1' }) });
		expect((await sendOnce(tx, undefined, w.deps)).kind).toBe('not_sent');
	});
	it('says "not sent" only once every block that could hold it was read', async () => {
		const w = world({ submit: offline });
		expect(await sendOnce(tx, undefined, w.deps)).toEqual({ kind: 'not_sent' });
		expect(w.elapsed()).toBeGreaterThanOrEqual(60_000 + SETTLED_BLOCKS * 3_000);
		// Handed in while it is valid (every 3 s for 60 s), not after.
		expect(w.submit.mock.calls.length).toBeLessThanOrEqual(21);
		// From the block it was built on to the first at its expiration, once each.
		expect(w.block.mock.calls.map((c) => c[0])).toEqual(
			Array.from({ length: 21 }, (_, i) => HEAD0 + i)
		);
	});
	it.each([1, 9, 20])(
		'a node without an index says "unknown", but it is in block %i: sent',
		async (after) => {
			const w = world({ submit: offline, lookup: () => 'not_found', inBlock: HEAD0 + after });
			expect(await sendOnce(tx, undefined, w.deps)).toEqual({
				kind: 'sent',
				trxId: 'id1',
				block: HEAD0 + after
			});
		}
	);
	it('a block that cannot be read is not a "no"', async () => {
		const w = world({ submit: offline, readable: (num) => num !== HEAD0 + 9 });
		expect(await sendOnce(tx, undefined, w.deps)).toEqual({ kind: 'unclear' });
		const later = world({
			submit: offline,
			readable: (num, ms) => num !== HEAD0 + 9 || ms > 90_000
		});
		expect(await sendOnce(tx, undefined, later.deps)).toEqual({ kind: 'not_sent' });
	});
	it('asked again days later, when its block number has come round again', async () => {
		const startMs = 70_000 * 3_000;
		const landed = world({ submit: offline, startMs, inBlock: HEAD0 + 5 });
		expect(await settle(tx, landed.deps)).toEqual({ kind: 'sent', trxId: 'id1', block: HEAD0 + 5 });
		const gone = world({ submit: offline, startMs });
		expect(await settle(tx, gone.deps)).toEqual({ kind: 'not_sent' });
		expect(gone.submit).not.toHaveBeenCalled();
	});
	it('a refusal while checking is no proof (the first copy may have spent the money)', async () => {
		const w = world({
			submit: (n) =>
				n === 1 ? offline() : Promise.reject(new ChainRejectedError('insufficient funds')),
			lookup: (ms) => (ms >= 9_000 ? 'found' : 'not_found')
		});
		expect((await sendOnce(tx, undefined, w.deps)).kind).toBe('sent');
	});
	it('... and gives the reason once the chain is known not to have it', async () => {
		const error = new ChainRejectedError('insufficient funds');
		const w = world({ submit: (n) => (n === 1 ? offline() : Promise.reject(error)) });
		expect(await sendOnce(tx, undefined, w.deps)).toEqual({ kind: 'rejected', error });
	});
	it('out of reach the whole time, or never able to look: unclear, never "not sent"', async () => {
		const a = world({ submit: offline, lookup: () => 'unknown', online: () => false });
		expect(await sendOnce(tx, undefined, a.deps)).toEqual({ kind: 'unclear' });
		expect(a.elapsed()).toBeGreaterThanOrEqual(SETTLE_LIMIT_MS);
		const b = world({ submit: offline, lookup: () => 'unknown', readable: () => false });
		expect(await sendOnce(tx, undefined, b.deps)).toEqual({ kind: 'unclear' });
	});
});

describe('signedTransactionId', () => {
	it('is the id of the transaction without its signatures', () => {
		const { signatures: _s, ...unsigned } = tx;
		void _s;
		const signed = cryptoUtils.signTransaction(
			unsigned as never,
			PrivateKey.fromSeed('test'),
			DEFAULT_CHAIN_ID
		) as SignedTransaction;
		expect(signedTransactionId(signed)).toBe(cryptoUtils.generateTrxId(unsigned as never));
		expect(signedTransactionId(signed)).toMatch(/^[0-9a-f]{40}$/);
	});
});
