/** v1.24.14: when the owner's app may finish his order on any page. */
import { describe, expect, it } from 'vitest';
import type { ReviewDue } from '@morphit/indexer-client';
import { finishByDue, finishByOwnCheck } from './finishOrders';
import type { TradeState } from './tradeStatusPure';

const due = (over: Partial<ReviewDue> = {}): ReviewDue => ({
	peer: 'alice',
	order_owner: 'bob',
	order_permlink: 'order-1',
	order_status: 'live',
	side: 'buy',
	asset: 'BLURT',
	completed_counterparty: null,
	done_at: '2026-12-25T20:00:00.000Z',
	reviewed: false,
	peer_reviewed: false,
	blurt_in: 500,
	nameable: true,
	...over
});
const order = (over: object = {}) =>
	({
		status: 'live',
		side: 'buy',
		asset: 'BLURT',
		payment_methods: ['pay_xmr'],
		completed_counterparty: null,
		...over
	}) as never;
const state = (over: object = {}) =>
	({
		orderOwner: 'bob',
		orderPermlink: 'order-1',
		peer: 'alice',
		method: 'xmr',
		phase: 'paid_verified',
		...over
	}) as TradeState;

describe('finishByDue', () => {
	it('the case: his BLURT arrived and his partner rated him → finished', () => {
		expect(finishByDue(due({ peer_reviewed: true }), order(), null, 490)).toBe(true);
	});
	it('coin for coin: not before he did his own part', () => {
		expect(finishByDue(due(), order(), null, 490)).toBe(false);
		expect(finishByDue(due(), order(), state({ receiptFromMe: true }), 490)).toBe(true);
		// Paid in fiat: nothing of his is on a chain (as in the chat).
		expect(finishByDue(due(), order({ payment_methods: ['paypal'] }), null, 490)).toBe(true);
	});
	it('too little BLURT, or an order whose size cannot be said: his to decide', () => {
		const d = (n: number | null) => due({ peer_reviewed: true, blurt_in: n });
		expect(finishByDue(d(460), order(), null, 490)).toBe(false);
		expect(finishByDue(d(466), order(), null, 490)).toBe(true); // 5% for a moving price
		expect(finishByDue(d(null), order(), null, 490)).toBe(false);
		expect(finishByDue(d(500), order(), null, null)).toBe(false);
		expect(finishByDue(d(500), order(), state({ phase: 'paid_mismatch' }), 490)).toBe(false);
	});
	it('he rated his partner himself: the trade is done, whatever the coin', () => {
		const rated = due({ reviewed: true, blurt_in: null });
		expect(finishByDue(rated, order({ asset: 'XMR', side: 'sell' }), null, null)).toBe(true);
		expect(finishByDue(rated, order({ status: 'completed' }), null, null)).toBe(true);
	});
	it('never: a partner who cannot be named yet, one named already, a cancelled or expired order', () => {
		const d = due({ reviewed: true });
		expect(finishByDue({ ...d, nameable: false }, order(), null, 1)).toBe(false);
		expect(finishByDue(d, order({ completed_counterparty: 'carol' }), null, 1)).toBe(false);
		expect(finishByDue(d, order({ status: 'cancelled' }), null, 1)).toBe(false);
		expect(finishByDue(d, order({ status: 'expired' }), null, 1)).toBe(false);
	});
	it('a sell order is never finished on what the buyer received', () => {
		expect(finishByDue(due({ peer_reviewed: true }), order({ side: 'sell' }), null, 1)).toBe(false);
	});
});

describe('finishByOwnCheck', () => {
	const paid = { amountConfirmed: true, engagedPeer: 'alice' };
	it('a payment in full, checked by this browser, from the partner he trades with', () => {
		const xmr = order({ asset: 'XMR', payment_methods: ['paypal'] });
		expect(finishByOwnCheck(xmr, state(paid))).toBe('alice');
		expect(finishByOwnCheck(xmr, state({ ...paid, amountConfirmed: false }))).toBeNull();
		expect(finishByOwnCheck(xmr, state({ ...paid, engagedPeer: 'carol' }))).toBeNull();
		expect(finishByOwnCheck(order({ status: 'completed' }), state(paid))).toBeNull();
	});
	it('coin for coin: only once his own coin is on its way', () => {
		expect(finishByOwnCheck(order(), state(paid))).toBeNull();
		expect(finishByOwnCheck(order(), state({ ...paid, receiptFromMe: true }))).toBe('alice');
	});
});
