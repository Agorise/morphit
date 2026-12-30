// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	RECEIPT_FRESH_MS,
	applyRecentInTrade,
	isOnTheBook,
	recordInTrade,
	takesOffTheBook,
	withRecentInTrade
} from './inTrade';

const NOW = Date.parse('2026-12-29T20:00:00Z');
const live = { status: 'live' as const, expires_at: null, in_trade: false };
const iso = (ms: number) => new Date(ms).toISOString();

describe('takesOffTheBook (v1.24.18)', () => {
	it('as the owner posts his receipt', () => {
		expect(takesOffTheBook(live, NOW, NOW)).toBe(true);
		expect(takesOffTheBook(live, null, NOW)).toBe(false);
	});

	it('not an order that is off the book already, over, or past its date', () => {
		expect(takesOffTheBook({ ...live, in_trade: true }, NOW, NOW)).toBe(false);
		for (const status of ['completed', 'cancelled', 'expired'] as const)
			expect(takesOffTheBook({ ...live, status }, NOW, NOW)).toBe(false);
		expect(takesOffTheBook({ ...live, expires_at: iso(NOW - 1) }, NOW, NOW)).toBe(false);
	});

	it('not again after he put it back, until he posts a newer receipt', () => {
		const back = { ...live, in_trade_at: iso(NOW) };
		expect(takesOffTheBook(back, NOW - 60_000, NOW + 1000)).toBe(false);
		expect(takesOffTheBook(back, NOW + 60_000, NOW + 60_000)).toBe(true);
	});

	it('not for a receipt of long ago, nor on an indexer that does not know the mark', () => {
		expect(takesOffTheBook(live, NOW - RECEIPT_FRESH_MS - 1, NOW)).toBe(false);
		expect(takesOffTheBook({ status: 'live', expires_at: null }, NOW, NOW)).toBe(false);
	});
});

describe('isOnTheBook', () => {
	it('live and not in a trade', () => {
		expect(isOnTheBook(live, NOW)).toBe(true);
		expect(isOnTheBook({ status: 'live', expires_at: null }, NOW)).toBe(true);
		expect(isOnTheBook({ ...live, in_trade: true }, NOW)).toBe(false);
		expect(isOnTheBook({ ...live, expires_at: iso(NOW - 1) }, NOW)).toBe(false);
	});
});

describe('what he just did, before the indexer says so', () => {
	beforeEach(() => {
		sessionStorage.clear();
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	});
	afterEach(() => vi.useRealTimers());

	it('holds for that order, the last one wins, and ends by itself', () => {
		const orders = [
			{ ...live, permlink: 'a' },
			{ ...live, permlink: 'b' }
		];
		recordInTrade('a', true);
		expect(applyRecentInTrade(orders).map((o) => o.in_trade)).toEqual([true, false]);
		recordInTrade('a', false);
		const back = withRecentInTrade({ ...orders[0]!, in_trade: true });
		expect(back).toMatchObject({ in_trade: false, in_trade_at: iso(NOW) });
		// …and the receipt from before does not take it off again.
		expect(takesOffTheBook(back, NOW - 1000, NOW)).toBe(false);
		vi.setSystemTime(NOW + 4 * 60_000);
		expect(withRecentInTrade({ ...orders[0]!, in_trade: true }).in_trade).toBe(true);
	});
});
