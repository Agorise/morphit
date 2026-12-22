/**
 * v1.24.11 — when the order owner's app marks the order complete by itself
 * (autoComplete.ts). 2026-12-21: a finished BLURT-for-XMR trade stayed "Paid"
 * because its owner had not clicked.
 */
import { describe, expect, it } from 'vitest';

import { blurtNeeded, ownerMayAutoComplete, type AutoCompleteInput } from './autoComplete';

const base: AutoCompleteInput = {
	orderLive: true,
	orderIsMine: true,
	ownerReceives: 'blurt',
	twoLeg: true,
	receiptFromMe: true,
	blurtIn: 5000,
	blurtAsked: null,
	blurtOrderMin: 5000,
	legVerdict: null,
	oneLegPaidInFull: false
};

describe('ownerMayAutoComplete', () => {
	it('the 2026-12-21 trade: he paid XMR (his receipt), the BLURT is on the chain → complete', () => {
		expect(ownerMayAutoComplete(base)).toBe(true);
	});
	it('dust and a receipt prove nothing: less than asked, or than the order minimum (less 5%)', () => {
		expect(ownerMayAutoComplete({ ...base, blurtIn: 0.5 })).toBe(false);
		expect(ownerMayAutoComplete({ ...base, blurtIn: 4749 })).toBe(false);
		expect(ownerMayAutoComplete({ ...base, blurtIn: 4750 })).toBe(true);
		expect(ownerMayAutoComplete({ ...base, blurtAsked: 6000, blurtIn: 5999.999 })).toBe(false);
		expect(ownerMayAutoComplete({ ...base, blurtAsked: 6000, blurtIn: 6000 })).toBe(true);
	});
	it('nothing to compare with, or the chain not read: no', () => {
		expect(ownerMayAutoComplete({ ...base, blurtOrderMin: null })).toBe(false);
		expect(ownerMayAutoComplete({ ...base, blurtIn: null })).toBe(false);
	});
	it('two-leg: not before his own part is done (his receipt)', () => {
		expect(ownerMayAutoComplete({ ...base, receiptFromMe: false })).toBe(false);
		// one-leg: his part is fiat, which he paid himself
		expect(ownerMayAutoComplete({ ...base, twoLeg: false, receiptFromMe: false })).toBe(true);
	});
	it('another coin: two-leg needs the payment check to have seen it in full; one-leg his verified ask', () => {
		const coin = { ...base, ownerReceives: 'other_coin' as const };
		expect(ownerMayAutoComplete({ ...coin, legVerdict: 'seen' })).toBe(true);
		for (const v of ['unasked', 'checking', 'mismatch', 'unverifiable', 'old', 'reused'] as const)
			expect(ownerMayAutoComplete({ ...coin, legVerdict: v }), v).toBe(false);
		expect(ownerMayAutoComplete({ ...coin, twoLeg: false, oneLegPaidInFull: true })).toBe(true);
		expect(ownerMayAutoComplete({ ...coin, twoLeg: false, oneLegPaidInFull: false })).toBe(false);
	});
	it('never for fiat, someone else’s order, or an order no longer live', () => {
		expect(ownerMayAutoComplete({ ...base, ownerReceives: 'fiat' })).toBe(false);
		expect(ownerMayAutoComplete({ ...base, orderIsMine: false })).toBe(false);
		expect(ownerMayAutoComplete({ ...base, orderLive: false })).toBe(false);
	});
	it('blurtNeeded: the ask first, else the minimum less 5%', () => {
		expect(blurtNeeded(100, 5000)).toBe(100);
		expect(blurtNeeded(null, 1000)).toBe(950);
		expect(blurtNeeded(null, null)).toBeNull();
	});
});
