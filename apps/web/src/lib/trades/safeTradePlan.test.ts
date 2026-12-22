/**
 * v1.24.11 (ADR-0055 M4) — a plan for your first trade with someone.
 */
import { describe, expect, it } from 'vitest';

import { planSafeTrade, standsUp, type SafeTradeInput } from './safeTradePlan';

const base: SafeTradeInput = {
	firstTrade: true,
	myTrades: 10,
	myScore: 4.8,
	peerTrades: 0,
	peerScore: null,
	orderUsd: 20
};

describe('planSafeTrade', () => {
	it('only for a first trade between the two (and only once that is known)', () => {
		expect(planSafeTrade({ ...base, firstTrade: false })).toBeNull();
		expect(planSafeTrade({ ...base, firstTrade: null })).toBeNull();
		expect(planSafeTrade(base)).not.toBeNull();
	});
	it('the shorter record usually sends first; close records: agree it', () => {
		expect(planSafeTrade(base)!.firstSender).toBe('peer');
		expect(
			planSafeTrade({ ...base, myTrades: 0, peerTrades: 10, peerScore: 4.5 })!.firstSender
		).toBe('me');
		expect(planSafeTrade({ ...base, myTrades: 3, peerTrades: 1 })!.firstSender).toBeNull();
		expect(planSafeTrade({ ...base, myTrades: 4, peerTrades: 1 })!.firstSender).toBe('peer');
	});
	it('a record whose score does not stand up counts as none', () => {
		expect(
			planSafeTrade({ ...base, myTrades: 0, peerTrades: 50, peerScore: 2.1 })!.firstSender
		).toBeNull();
		expect(standsUp(null)).toBe(true);
		expect(standsUp(3.5)).toBe(true);
		expect(standsUp(3.49)).toBe(false);
	});
	it('a new trader is said; a trade worth $100 or more: split it', () => {
		expect(planSafeTrade(base)!.peerNew).toBe(true);
		expect(planSafeTrade({ ...base, peerTrades: 3 })!.peerNew).toBe(false);
		expect(planSafeTrade(base)!.split).toBe(false);
		expect(planSafeTrade({ ...base, orderUsd: 100 })!.split).toBe(true);
		expect(planSafeTrade({ ...base, orderUsd: null })!.split).toBe(false);
	});
});
