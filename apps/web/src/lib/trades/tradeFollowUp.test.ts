// @vitest-environment jsdom
/**
 * v1.24.14: on every page, the owner's order finishes by itself and the trades
 * still to rate are known. The REAL rules and runner; the instance's answers,
 * the price and the broadcast are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

let items: Record<string, unknown>[] | null = [];
let order: Record<string, unknown> | null | undefined;
const reads: string[] = [];
vi.mock('$lib/indexer/client', () => ({
	getReviewsDue: vi.fn(async (a: string) => {
		reads.push(a);
		return items === null ? { ok: false, code: 'not_found' } : { ok: true, data: { items } };
	}),
	findOrder: vi.fn(async () => order)
}));
const sent: unknown[][] = [];
let failSend = false;
vi.mock('$lib/blurt/ops/order', () => ({
	broadcastOrderComplete: vi.fn(async (...a: unknown[]) => {
		if (failSend) throw new Error('offline');
		sent.push(a.slice(1));
	})
}));

import {
	FINISH_AGAIN_AFTER_MS,
	FOLLOW_UP_EVERY_MS,
	reviewsDue,
	startTradeFollowUp
} from './tradeFollowUp';
import { clearAllTradeStates } from './tradeStatus';

const DUE = {
	peer: 'alice',
	order_owner: 'bob',
	order_permlink: 'order-1',
	order_status: 'live',
	side: 'buy',
	asset: 'BLURT',
	completed_counterparty: null,
	done_at: '2026-12-25T20:00:00.000Z',
	reviewed: false,
	peer_reviewed: true,
	blurt_in: 500,
	nameable: true
};
const ORDER = {
	account: 'bob',
	permlink: 'order-1',
	status: 'live',
	side: 'buy',
	asset: 'BLURT',
	fiat_currency: 'USD',
	amount_min: 5,
	price_model: { kind: 'fixed', price: 0.0105 },
	payment_methods: ['pay_xmr'],
	completed_counterparty: null
};
let stop: (() => void) | null = null;
const finished: string[] = [];
const run = (over: object = {}) => {
	stop = startTradeFollowUp('bob', {
		live: () => ({}) as never,
		threadOpen: () => false,
		onFinished: (p) => finished.push(p),
		...over
	});
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
	await import('./finishRun');
	vi.useFakeTimers();
	items = [DUE];
	order = ORDER;
	failSend = false;
	reads.length = sent.length = finished.length = 0;
	sessionStorage.clear();
	clearAllTradeStates();
});
afterEach(() => {
	stop?.();
	vi.useRealTimers();
});

describe('after a trade, on every page', () => {
	it('his order is completed naming his partner, once, and he is told', async () => {
		run();
		await vi.waitFor(() => expect(sent).toEqual([['order-1', 'alice']]));
		await pass(0);
		expect(finished).toEqual(['alice']);
		await pass(3 * FOLLOW_UP_EVERY_MS);
		expect(sent).toHaveLength(1);
		expect(reads.length).toBeGreaterThan(2);
	});

	it('v1.24.19: the coin came first and the money is still to come: not completed for him', async () => {
		const { setPersonStorageTier } = await import('$lib/storage/personStorage');
		const { noteMoneyOpen } = await import('./moneyOpen');
		setPersonStorageTier('session');
		noteMoneyOpen('bob', 'alice', 'order-1', true);
		run();
		await pass(3 * FOLLOW_UP_EVERY_MS);
		expect(reads.length).toBeGreaterThan(0);
		expect(sent).toEqual([]);
		// The seller has his money: now it is.
		noteMoneyOpen('bob', 'alice', 'order-1', false);
		await pass(FINISH_AGAIN_AFTER_MS + FOLLOW_UP_EVERY_MS);
		await vi.waitFor(() => expect(sent[0]).toEqual(['order-1', 'alice']));
		setPersonStorageTier(null);
	});

	it('a name the indexers keep dropping is not posted for ever', async () => {
		run();
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		await pass(12 * FINISH_AGAIN_AFTER_MS);
		expect(sent).toHaveLength(3);
	});

	it('a send that failed is tried again the next time', async () => {
		failSend = true;
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		run();
		await pass(100);
		expect(sent).toEqual([]);
		failSend = false;
		await pass(FOLLOW_UP_EVERY_MS);
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		warn.mockRestore();
	});

	it('leaves it to the open chat, to a session that can sign, and to the owner', async () => {
		run({ threadOpen: () => true });
		await pass(FOLLOW_UP_EVERY_MS);
		stop?.();
		run({ live: () => null });
		await pass(FOLLOW_UP_EVERY_MS);
		stop?.();
		items = [{ ...DUE, order_owner: 'alice', peer: 'alice' }];
		run();
		await pass(FOLLOW_UP_EVERY_MS);
		expect(sent).toEqual([]);
	});

	it('the trades to rate are kept for the page, and forgotten on sign-out', async () => {
		run();
		await pass(0);
		expect(get(reviewsDue)).toHaveLength(1);
		stop?.();
		expect(get(reviewsDue)).toEqual([]);
	});

	it('an instance that does not know the question yet: nothing happens', async () => {
		items = null;
		run();
		await pass(FOLLOW_UP_EVERY_MS);
		expect(get(reviewsDue)).toEqual([]);
		expect(sent).toEqual([]);
	});
});
