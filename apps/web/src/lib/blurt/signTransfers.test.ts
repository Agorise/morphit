/** Several transfers in one transaction, and a shop's price that ends (scan to
 *  pay): by the chain's clock, whatever the phone's says. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./broadcastTransport', async (orig) => ({
	...((await orig()) as object),
	fetchDynamicGlobalProperties: async () => ({
		head_block_number: 60_000_000,
		head_block_id: '0393870012345678'.padEnd(40, '0'),
		time: '2026-12-28T01:38:00'
	})
}));
import { prepareUnsignedTransfer, prepareUnsignedTransfers, PriceEndedError } from './sign';

const HEAD = Date.parse('2026-12-28T01:38:00Z');
const LEGS = [
	{ to: 'green-fork', amount: '10100.007 BLURT', memo: '482915037' },
	{ to: 'sally-purse', amount: '2000.000 BLURT', memo: '482915037' }
];
beforeEach(() => {
	// The phone's clock is 10 minutes wrong throughout.
	vi.useFakeTimers({ now: HEAD + 600_000 });
});
afterEach(() => {
	vi.useRealTimers();
});
const expiration = async (endsAt?: number) =>
	(await prepareUnsignedTransfers('customer', LEGS, endsAt)).expiration;

describe('prepareUnsignedTransfers', () => {
	it('puts the bill and the tip in one transaction, in order', async () => {
		expect((await prepareUnsignedTransfers('customer', LEGS)).operations).toEqual(
			LEGS.map((l) => ['transfer', { from: 'customer', ...l }])
		);
	});
	it('refuses a bad leg, a transfer to oneself, and none at all', async () => {
		for (const bad of [
			[],
			[LEGS[0]!, { ...LEGS[1]!, to: 'customer' }],
			[LEGS[0]!, { ...LEGS[1]!, amount: '2000 BLURT' }],
			[LEGS[0]!, { ...LEGS[1]!, to: 'Bad Name' }]
		])
			await expect(prepareUnsignedTransfers('customer', bad)).rejects.toThrow();
	});
	it('no end: valid for 60 s from the newest block', async () => {
		expect(await expiration()).toBe('2026-12-28T01:39:00');
		expect((await prepareUnsignedTransfer('a-b', 'c-d', '1.000 BLURT', '')).expiration).toBe(
			'2026-12-28T01:39:00'
		);
	});
	it('the price ends in 20 s: so does the transaction; later than 60 s changes nothing', async () => {
		expect(await expiration(HEAD + 20_000)).toBe('2026-12-28T01:38:20');
		expect(await expiration(HEAD + 90_000)).toBe('2026-12-28T01:39:00');
	});
	it('over, or too close to reach a block: PriceEndedError', async () => {
		for (const left of [-60_000, 0, 4_999])
			await expect(expiration(HEAD + left)).rejects.toBeInstanceOf(PriceEndedError);
		expect(await expiration(HEAD + 5_000)).toBe('2026-12-28T01:38:05');
	});
});
