// @vitest-environment jsdom
/** v1.24.19: the coin went first, the money is still to come. */
import { beforeEach, describe, expect, it } from 'vitest';
import { setPersonStorageTier } from '$lib/storage/personStorage';
import { tradeToRate } from '$lib/feedback/rateLater';
import { MONEY_OPEN_MS, moneyIsOpen, noteMoneyOpen } from './moneyOpen';

beforeEach(() => {
	localStorage.clear();
	setPersonStorageTier('local');
});

describe('moneyOpen', () => {
	it('kept per person, partner and order; gone when the money came, and after two weeks', () => {
		noteMoneyOpen('me', 'bob', 'o1', true, 1000);
		expect(moneyIsOpen('me', 'bob', 'o1', 2000)).toBe(true);
		for (const k of [
			['me', 'bob', 'o2'],
			['me', 'eve', 'o1'],
			['you', 'bob', 'o1']
		] as const)
			expect(moneyIsOpen(k[0], k[1], k[2], 2000)).toBe(false);
		expect(moneyIsOpen('me', 'bob', 'o1', 1001 + MONEY_OPEN_MS)).toBe(false);
		noteMoneyOpen('me', 'bob', 'o1', false, 3000);
		expect(moneyIsOpen('me', 'bob', 'o1', 3001)).toBe(false);
	});
	it('nobody is asked to rate such a trade on other pages', () => {
		const due = [
			{ peer: 'bob', order_owner: 'bob', order_permlink: 'o1', reviewed: false } as never
		];
		const ask = () => tradeToRate('me', due, () => false);
		expect(ask()).not.toBeNull();
		noteMoneyOpen('me', 'bob', 'o1', true);
		expect(ask()).toBeNull();
		noteMoneyOpen('me', 'bob', 'o1', false);
		expect(ask()).not.toBeNull();
	});
});
