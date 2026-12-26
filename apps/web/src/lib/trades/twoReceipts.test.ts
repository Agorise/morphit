/**
 * v1.24.14. 2026-12-25: a BLURT-for-XMR trade. The buyer's Monero receipt and
 * the seller's own BLURT receipt sat in one thread; the BLURT was on chain in
 * seconds, and ten minutes later its receipt still read "Verifying your
 * transfer on chain…". The trade record held ONE payment per order: every
 * re-read of the thread recorded the Monero receipt over the BLURT one, then
 * the BLURT one again as 'pending', and the check's (already known) answer
 * changed no phase, so nothing ever replaced 'pending'.
 *
 * He had also sent "a little extra", which is not a mistake to warn about.
 *
 * Real tradeVerify → blurtVerify → tradeStatus; only the chain relay is faked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));
const chainTxs = new Map<string, unknown>();
vi.mock('$net/chainRelay', () => ({
	ChainRelayError: class extends Error {},
	chainRelay: async (method: string, params: unknown[]) =>
		method === 'get_transaction' ? (chainTxs.get(params[0] as string) ?? null) : null
}));
vi.mock('$lib/balance/bus', () => ({ triggerBalanceRefresh: () => undefined }));

import { _clearVerifyCache } from '$lib/chat/blurtVerify';
import { triggerBlurtVerification } from './tradeVerify';
import {
	recordAddressShared,
	recordFundsSent,
	getTradeState,
	clearAllTradeStates
} from './tradeStatus';

const P = 'order-abcdefghjkmn';
const BLURT_TX = 'b'.repeat(40);
const XMR_TX = 'a'.repeat(64);
const check = (txid = BLURT_TX) => getTradeState('bob', P)?.blurtChecks?.[txid];

// Sally sells BLURT on Bob's order; this browser is Sally's.
const xmrReceipt = () =>
	recordFundsSent({
		orderOwner: 'bob',
		orderPermlink: P,
		peer: 'bob',
		method: 'xmr',
		txid: XMR_TX,
		amount: 0.025,
		direction: 'incoming'
	});
const blurtReceipt = (amount = 20000) => {
	recordFundsSent({
		orderOwner: 'bob',
		orderPermlink: P,
		peer: 'bob',
		method: 'blurt',
		txid: BLURT_TX,
		amount,
		direction: 'outgoing'
	});
	triggerBlurtVerification({
		recipient: 'bob',
		sender: 'sally',
		amountBlurt: amount,
		echoedMemo: '',
		orderOwner: 'bob',
		orderPermlink: P,
		txid: BLURT_TX,
		direction: 'outgoing'
	});
};
const sent = (amount: string) =>
	chainTxs.set(BLURT_TX, {
		operations: [['transfer', { from: 'sally', to: 'bob', amount, memo: '' }]]
	});

beforeEach(() => {
	clearAllTradeStates();
	_clearVerifyCache();
	chainTxs.clear();
	recordAddressShared({
		orderOwner: 'bob',
		orderPermlink: P,
		peer: 'bob',
		method: 'xmr',
		address: '4xmr',
		expectedAmount: 0.025,
		direction: 'outgoing'
	});
});

describe('two receipts in one thread', () => {
	it('a confirmed BLURT payment stays confirmed when the thread is read again', async () => {
		sent('20000.000 BLURT');
		xmrReceipt();
		blurtReceipt();
		await vi.waitFor(() => expect(check()?.result.kind).toBe('verified'));
		for (let i = 0; i < 3; i++) {
			xmrReceipt();
			expect(check()?.result.kind).toBe('verified');
			blurtReceipt();
			expect(check()?.result.kind).toBe('verified');
			expect(getTradeState('bob', P)?.verifyResult).toMatchObject({ kind: 'verified' });
		}
	});

	it('two BLURT receipts keep their own answers', async () => {
		sent('20000.000 BLURT');
		blurtReceipt();
		await vi.waitFor(() => expect(check()?.result.kind).toBe('verified'));
		recordFundsSent({
			orderOwner: 'bob',
			orderPermlink: P,
			peer: 'bob',
			method: 'blurt',
			txid: 'c'.repeat(40),
			amount: 5,
			direction: 'outgoing'
		});
		expect(check('c'.repeat(40))).toBeUndefined();
		expect(check()?.result.kind).toBe('verified');
	});

	it('sending more than was asked is a payment, not a mismatch; less still is one', async () => {
		recordAddressShared({
			orderOwner: 'bob',
			orderPermlink: P,
			peer: 'bob',
			method: 'blurt',
			address: 'bob',
			expectedAmount: 18000,
			direction: 'incoming'
		});
		sent('20000.000 BLURT');
		blurtReceipt();
		await vi.waitFor(() => expect(check()).toBeDefined());
		expect(check()).toMatchObject({ result: { kind: 'verified' }, amountConfirmed: true });

		clearAllTradeStates();
		_clearVerifyCache();
		recordAddressShared({
			orderOwner: 'bob',
			orderPermlink: P,
			peer: 'bob',
			method: 'blurt',
			address: 'bob',
			expectedAmount: 18000,
			direction: 'outgoing'
		});
		sent('17000.000 BLURT');
		blurtReceipt(17000);
		await vi.waitFor(() => expect(check()).toBeDefined());
		expect(check()?.result).toMatchObject({ kind: 'mismatch', field: 'amount' });
	});
});
