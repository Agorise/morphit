import { describe, expect, it } from 'vitest';
import {
	iSharedAddress,
	isCryptoForCrypto,
	openPaymentLeg,
	twoLegButtons,
	twoLegPlan,
	type SharedAddressFact,
	type ThreadFact
} from './cryptoLegs';
import type { ChatAssetTicker } from './payload';

/** An order buying BLURT, paying XMR or BTC. */
const BLURT_FOR_XMR_BTC = {
	side: 'buy',
	status: 'live',
	asset: 'BLURT',
	payment_methods: ['pay_xmr', 'pay_btc']
};
const ORDER = 'order-bob1';
const addr = (mine: boolean, method: 'xmr' | 'btc' | 'blurt'): ThreadFact => ({
	kind: 'address',
	mine,
	method,
	orderPermlink: ORDER
});
const paid = (mine: boolean, method: 'xmr' | 'btc' | 'blurt'): ThreadFact => ({
	kind: 'funds_sent',
	mine,
	method,
	orderPermlink: ORDER,
	txid: 'a'.repeat(64)
});

describe('twoLegPlan', () => {
	it('a BLURT buy paid in XMR or BTC: the seller (not the owner) sends BLURT and is paid first', () => {
		expect(twoLegPlan(BLURT_FOR_XMR_BTC, false)).toEqual({
			paymentCoins: ['xmr', 'btc'],
			paymentAddressCoins: ['xmr', 'btc'],
			asset: 'blurt',
			iSendAsset: true
		});
		expect(twoLegPlan(BLURT_FOR_XMR_BTC, true)?.iSendAsset).toBe(false);
	});
	it('buying XMR with BLURT: the XMR seller asks for BLURT (his account and the amount)', () => {
		const p = twoLegPlan({ side: 'buy', asset: 'XMR', payment_methods: ['pay_blurt'] }, false);
		expect(p?.paymentCoins).toEqual(['blurt']);
		expect(p?.paymentAddressCoins).toEqual(['blurt']);
	});
	it('not this flow: any non-crypto method, barter, no methods, a finished order, no order', () => {
		expect(
			twoLegPlan({ side: 'buy', asset: 'BLURT', payment_methods: ['pay_xmr', 'paypal'] }, false)
		).toBeNull();
		expect(
			twoLegPlan({ side: 'sell', asset: 'BARTER', payment_methods: ['pay_xmr'] }, false)
		).toBeNull();
		expect(twoLegPlan({ side: 'buy', asset: 'BLURT', payment_methods: [] }, false)).toBeNull();
		expect(twoLegPlan({ ...BLURT_FOR_XMR_BTC, status: 'completed' }, false)).toBeNull();
		expect(twoLegPlan(null, false)).toBeNull();
	});
	it('a method naming the asset itself is not a payment coin', () => {
		expect(
			twoLegPlan({ side: 'buy', asset: 'BLURT', payment_methods: ['pay_blurt'] }, false)
		).toBeNull();
	});
});

describe('twoLegButtons — the BLURT seller (pays BLURT, is paid XMR/BTC first)', () => {
	const plan = twoLegPlan(BLURT_FOR_XMR_BTC, false)!;
	it('first: share an XMR/BTC address; no "Send BLURT" yet', () => {
		expect(twoLegButtons(plan, [], ORDER, null)).toEqual({
			sharePaymentAddress: true,
			sendAsset: false,
			sendAssetUnchecked: false,
			confirmInWallet: false,
			vouched: false,
			payBlurt: false,
			shareAssetAddress: false,
			shareAgain: null,
			// v1.23.2: no "Waiting for @x to pay you in …" line (owner's call).
			hint: null
		});
	});
	it('v1.23.4: once he has shared his XMR/BTC address, the button goes at once (owner)', () => {
		const b = twoLegButtons(plan, [addr(true, 'btc')], ORDER, null);
		expect(b.sharePaymentAddress).toBe(false);
		// …a different or corrected one is a small link away (review).
		expect(b.shareAgain).toBe('payment');
		expect(b.sendAsset).toBe(false);
		expect(b.hint).toBeNull();
		// The buyer's address, or one about another order, is not his.
		expect(twoLegButtons(plan, [addr(false, 'btc')], ORDER, null).sharePaymentAddress).toBe(true);
		const other = { ...addr(true, 'btc'), orderPermlink: 'order-other' } as ThreadFact;
		expect(twoLegButtons(plan, [other], ORDER, null).sharePaymentAddress).toBe(true);
	});
	it('v1.24.19: the buyer wrote after the address, but recorded no payment: did it arrive?', () => {
		const said = (facts: ThreadFact[], yes = false, wrote = true) =>
			twoLegButtons(plan, facts, ORDER, null, yes, wrote);
		const shared = [addr(true, 'xmr')];
		expect(said(shared)).toMatchObject({
			hint: 'ask_arrived',
			confirmInWallet: true,
			sendAsset: false,
			vouched: false,
			shareAgain: 'payment'
		});
		expect(said(shared, true)).toMatchObject({
			hint: null,
			confirmInWallet: false,
			sendAsset: true,
			sendAssetUnchecked: true,
			vouched: true,
			shareAgain: null
		});
		// Not before he wrote, nor without an address, nor about another order's.
		expect(said(shared, false, false)).toMatchObject({ hint: null, confirmInWallet: false });
		expect(said([], true)).toMatchObject({ confirmInWallet: false, sendAsset: false });
		const other = { ...addr(true, 'xmr'), orderPermlink: 'order-other' } as ThreadFact;
		expect(said([other], true).sendAsset).toBe(false);
		// Sent: nothing more to ask.
		expect(said([...shared, paid(true, 'blurt')], true)).toMatchObject({
			hint: null,
			sendAsset: false,
			confirmInWallet: false
		});
		// A BLURT payment is the chain's to show, not his word.
		const xmr = twoLegPlan({ side: 'buy', asset: 'XMR', payment_methods: ['pay_blurt'] }, false)!;
		const b = twoLegButtons(xmr, [addr(true, 'blurt')], ORDER, null, true, true);
		expect(b).toMatchObject({ hint: null, confirmInWallet: false, sendAsset: false });
	});
	it('address shared, payment recorded, check running: still no "Send BLURT"', () => {
		const b = twoLegButtons(plan, [addr(true, 'xmr'), paid(false, 'xmr')], ORDER, 'checking');
		expect(b.sendAsset).toBe(false);
		expect(b.sharePaymentAddress).toBe(false);
		expect(b.hint).toBe('checking_payment');
	});
	it('the payment is seen (even at 0 confirmations): "Send BLURT"', () => {
		const b = twoLegButtons(plan, [addr(true, 'xmr'), paid(false, 'xmr')], ORDER, 'seen');
		expect(b.sendAsset).toBe(true);
		expect(b.sendAssetUnchecked).toBe(false);
		expect(b.hint).toBeNull();
	});
	it('not confirmed here: no "Send BLURT" until HE says he sees it in his wallet', () => {
		const b = twoLegButtons(plan, [paid(false, 'btc')], ORDER, 'unverifiable');
		expect(b.sendAsset).toBe(false);
		expect(b.confirmInWallet).toBe(true);
		expect(b.hint).toBe('check_wallet');
		const after = twoLegButtons(plan, [paid(false, 'btc')], ORDER, 'unverifiable', true);
		expect(after.sendAsset).toBe(true);
		expect(after.sendAssetUnchecked).toBe(true);
		expect(after.confirmInWallet).toBe(false);
		expect(after.hint).toBeNull();
	});
	it('his word does not stand in for a payment still checking, unshared, older than his address or reused', () => {
		for (const v of ['checking', 'no_address', 'old', 'reused'] as const) {
			const b = twoLegButtons(plan, [paid(false, 'xmr')], ORDER, v, true);
			expect(b.sendAsset).toBe(false);
			expect(twoLegButtons(plan, [paid(false, 'xmr')], ORDER, v).confirmInWallet).toBe(false);
		}
	});
	it('a payment not matching the ask (paid in parts, to an earlier address): his wallet may settle it', () => {
		const b = twoLegButtons(plan, [paid(false, 'xmr')], ORDER, 'mismatch');
		expect(b.sendAsset).toBe(false);
		expect(b.confirmInWallet).toBe(true);
		expect(b.hint).toBe('payment_short');
		expect(twoLegButtons(plan, [paid(false, 'xmr')], ORDER, 'mismatch', true).sendAsset).toBe(true);
	});
	it('older than his address: told so', () => {
		expect(twoLegButtons(plan, [paid(false, 'xmr')], ORDER, 'old').hint).toBe('payment_old');
	});
	it('paid in a coin with no address shared: told so, and he may share one', () => {
		const b = twoLegButtons(plan, [paid(false, 'xmr')], ORDER, 'no_address');
		expect(b.hint).toBe('payment_no_address');
		expect(b.sharePaymentAddress).toBe(true);
		expect(b.confirmInWallet).toBe(false);
	});
	it('arrived with no amount asked: "The amount is right" first, then "Send BLURT"', () => {
		const b = twoLegButtons(plan, [paid(false, 'xmr')], ORDER, 'unasked');
		expect(b.sendAsset).toBe(false);
		expect(b.confirmInWallet).toBe(true);
		expect(b.hint).toBe('check_amount');
		const after = twoLegButtons(plan, [paid(false, 'xmr')], ORDER, 'unasked', true);
		expect(after.sendAsset).toBe(true);
		expect(after.hint).toBeNull();
	});
	it('a txid already cited for another order: told so, nothing to send, no wallet button', () => {
		const b = twoLegButtons(plan, [paid(false, 'xmr')], ORDER, 'reused', true);
		expect(b.sendAsset).toBe(false);
		expect(b.confirmInWallet).toBe(false);
		expect(b.hint).toBe('payment_reused');
	});
	it('once the asset is sent, no wallet button either', () => {
		const b = twoLegButtons(plan, [paid(false, 'xmr'), paid(true, 'blurt')], ORDER, 'unverifiable');
		expect(b.confirmInWallet).toBe(false);
		expect(b.sendAssetUnchecked).toBe(false);
	});
	it('short or to another address: no "Send BLURT", and he is told', () => {
		const b = twoLegButtons(plan, [paid(false, 'xmr')], ORDER, 'mismatch');
		expect(b.sendAsset).toBe(false);
		expect(b.hint).toBe('payment_short');
	});
	it('his own receipt does not count as the buyer’s payment', () => {
		expect(twoLegButtons(plan, [paid(true, 'xmr')], ORDER, 'seen').sendAsset).toBe(false);
	});
	it('v1.23.4: no "share a different address" before sharing, nor once paid', () => {
		expect(twoLegButtons(plan, [], ORDER, null).shareAgain).toBeNull();
		for (const v of ['seen', 'checking', 'mismatch'] as const) {
			expect(
				twoLegButtons(plan, [addr(true, 'btc'), paid(false, 'btc')], ORDER, v).shareAgain,
				v
			).toBeNull();
		}
	});
	it('a payment about another order does not count', () => {
		const other: ThreadFact = { ...paid(false, 'xmr'), orderPermlink: 'order-other' } as ThreadFact;
		expect(twoLegButtons(plan, [other], ORDER, 'seen').sendAsset).toBe(false);
	});
	it('once he has sent the BLURT, the row is done', () => {
		const b = twoLegButtons(plan, [paid(false, 'xmr'), paid(true, 'blurt')], ORDER, 'seen');
		expect(b.sendAsset).toBe(false);
		expect(b.hint).toBeNull();
	});
});

describe('twoLegButtons — the BLURT buyer (pays XMR/BTC first, receives BLURT)', () => {
	const plan = twoLegPlan(BLURT_FOR_XMR_BTC, true)!;
	it('never "Share your Blurt account"; waits for the seller’s address', () => {
		expect(twoLegButtons(plan, [], ORDER, null)).toEqual({
			sharePaymentAddress: false,
			sendAsset: false,
			sendAssetUnchecked: false,
			confirmInWallet: false,
			vouched: false,
			payBlurt: false,
			shareAssetAddress: false,
			shareAgain: null,
			hint: 'waiting_address'
		});
	});
	it('once the address is in the chat, the hint goes (he pays from the address card)', () => {
		expect(twoLegButtons(plan, [addr(false, 'btc')], ORDER, null).hint).toBeNull();
	});
});

describe('twoLegButtons — buying XMR with BLURT', () => {
	const order = { side: 'buy', asset: 'XMR', payment_methods: ['pay_blurt'] };
	it('the XMR seller first asks for BLURT; nothing to send yet', () => {
		const b = twoLegButtons(twoLegPlan(order, false)!, [], ORDER, null);
		expect(b.sharePaymentAddress).toBe(true);
		expect(b.sendAsset).toBe(false);
		expect(b.hint).toBeNull();
	});
	it('the XMR buyer waits for that ask, then pays it; he shares his XMR address any time', () => {
		const plan = twoLegPlan(order, true)!;
		const before = twoLegButtons(plan, [], ORDER, null);
		expect(before.payBlurt).toBe(false);
		expect(before.hint).toBe('waiting_address');
		expect(before.shareAssetAddress).toBe(true);
		const asked = twoLegButtons(plan, [addr(false, 'blurt')], ORDER, null);
		expect(asked.payBlurt).toBe(true);
		expect(asked.hint).toBeNull();
		// His own BLURT "address" is no ask.
		expect(twoLegButtons(plan, [addr(true, 'blurt')], ORDER, null).payBlurt).toBe(false);
	});
	it('v1.23.4: once he has shared his XMR address, that button goes', () => {
		const plan = twoLegPlan(order, true)!;
		expect(twoLegButtons(plan, [addr(true, 'xmr')], ORDER, null).shareAssetAddress).toBe(false);
		expect(twoLegButtons(plan, [addr(true, 'xmr')], ORDER, null).shareAgain).toBe('asset');
		// Once the XMR has come, nothing more to share.
		expect(
			twoLegButtons(plan, [addr(true, 'xmr'), paid(false, 'xmr')], ORDER, null).shareAgain
		).toBeNull();
		// The seller's BLURT ask is not his XMR address.
		expect(twoLegButtons(plan, [addr(false, 'blurt')], ORDER, null).shareAssetAddress).toBe(true);
		// Nor is an XMR address the seller shared.
		expect(twoLegButtons(plan, [addr(false, 'xmr')], ORDER, null).shareAssetAddress).toBe(true);
	});
	it('after paying, no second BLURT button', () => {
		expect(
			twoLegButtons(
				twoLegPlan(order, true)!,
				[addr(false, 'blurt'), paid(true, 'blurt')],
				ORDER,
				null
			).payBlurt
		).toBe(false);
	});
	it('the XMR seller sends XMR once the BLURT is seen (verified against his ask) and the buyer said where', () => {
		const plan = twoLegPlan(order, false)!;
		const where = addr(false, 'xmr');
		expect(twoLegButtons(plan, [where, paid(false, 'blurt')], ORDER, null).sendAsset).toBe(false);
		expect(twoLegButtons(plan, [where, paid(false, 'blurt')], ORDER, 'seen').sendAsset).toBe(true);
		expect(twoLegButtons(plan, [where, paid(false, 'blurt')], ORDER, 'unasked').sendAsset).toBe(
			false
		);
	});
	it('paid, but no XMR address from the buyer yet: no "Send XMR", and he is told what he waits for', () => {
		const plan = twoLegPlan(order, false)!;
		const b = twoLegButtons(plan, [paid(false, 'blurt')], ORDER, 'seen');
		expect(b.sendAsset).toBe(false);
		expect(b.hint).toBe('waiting_asset_address');
		// His own XMR address is not where to send.
		expect(
			twoLegButtons(plan, [addr(true, 'xmr'), paid(false, 'blurt')], ORDER, 'seen').sendAsset
		).toBe(false);
		// Vouched from his wallet: the same.
		const v = twoLegButtons(plan, [paid(false, 'blurt')], ORDER, 'unasked', true);
		expect(v.sendAsset).toBe(false);
		expect(v.sendAssetUnchecked).toBe(false);
		expect(v.hint).toBe('waiting_asset_address');
	});
});

describe('isCryptoForCrypto (whatever the status)', () => {
	it('only other coins, a coin asset', () => {
		const finished = { ...BLURT_FOR_XMR_BTC, status: 'completed' };
		expect(isCryptoForCrypto(finished)).toBe(true);
		expect(isCryptoForCrypto({ asset: 'BLURT', payment_methods: ['pay_xmr', 'paypal'] })).toBe(
			false
		);
		expect(isCryptoForCrypto({ asset: 'BLURT', payment_methods: ['pay_blurt'] })).toBe(false);
		expect(isCryptoForCrypto({ asset: 'BARTER', payment_methods: ['pay_xmr'] })).toBe(false);
		expect(isCryptoForCrypto({ asset: 'BLURT', payment_methods: [] })).toBe(false);
		expect(isCryptoForCrypto(null)).toBe(false);
	});
});

describe('iSharedAddress — the one-coin "Share your … address" button (v1.23.4)', () => {
	const a = (
		mine: boolean,
		method: ChatAssetTicker,
		orderPermlink: string | null = ORDER,
		kind: 'address' | 'funds_sent' = 'address'
	): SharedAddressFact => ({ kind, mine, method, orderPermlink });
	it('my address for this order and coin: shared', () => {
		expect(iSharedAddress([a(true, 'btc')], ORDER, 'btc')).toBe(true);
		// An older app's card names no order: it counts.
		expect(iSharedAddress([a(true, 'btc', null)], ORDER, 'btc')).toBe(true);
	});
	it('the peer’s, another order’s, another coin’s or a receipt: not', () => {
		expect(iSharedAddress([], ORDER, 'btc')).toBe(false);
		expect(iSharedAddress([a(false, 'btc')], ORDER, 'btc')).toBe(false);
		expect(iSharedAddress([a(true, 'btc', 'order-other')], ORDER, 'btc')).toBe(false);
		expect(iSharedAddress([a(true, 'xmr')], ORDER, 'btc')).toBe(false);
		expect(iSharedAddress([a(true, 'btc', ORDER, 'funds_sent')], ORDER, 'btc')).toBe(false);
	});
	it('a barter order (no single coin): any coin of mine counts', () => {
		expect(iSharedAddress([a(true, 'xmr')], ORDER, null)).toBe(true);
	});
});

describe('openPaymentLeg: a coin on an order that also takes other methods', () => {
	const MIXED = {
		side: 'sell',
		status: 'live',
		asset: 'XMR',
		payment_methods: ['zelle', 'pay_btc', 'pay_xmr']
	};
	const buyer = (facts: ThreadFact[], o = MIXED) => openPaymentLeg(o, false, facts, ORDER);
	const seller = (facts: ThreadFact[], o = MIXED) => openPaymentLeg(o, true, facts, ORDER);

	it('the buyer: a link, then a button once BLURT is on the table', () => {
		expect(buyer([])).toMatchObject({ payBlurt: 'link', offList: true });
		expect(buyer([paid(false, 'xmr')])).toMatchObject({ payBlurt: 'button', offList: true });
		expect(buyer([addr(false, 'blurt')])).toMatchObject({ payBlurt: 'button', offList: false });
		expect(buyer([], { ...MIXED, payment_methods: ['zelle', 'pay_blurt'] })).toMatchObject({
			payBlurt: 'button',
			offList: false
		});
		expect(buyer([], { ...MIXED, payment_methods: ['zelle'] })).toMatchObject({ payBlurt: 'link' });
	});
	it('gone once he recorded a payment in any other coin, for this order', () => {
		expect(buyer([paid(true, 'blurt')])!.payBlurt).toBeNull();
		expect(buyer([paid(true, 'btc')])!.payBlurt).toBeNull();
		expect(buyer([{ ...paid(true, 'btc'), orderPermlink: 'other' }])!.payBlurt).toBe('link');
		// From a chat without an order: it may be from any earlier trade.
		expect(buyer([{ ...paid(true, 'btc'), orderPermlink: null }])!.payBlurt).toBe('link');
		expect(buyer([{ ...paid(false, 'xmr'), orderPermlink: null }])!.payBlurt).toBe('link');
	});
	it('the seller shares an address for the listed coins only, never the asset itself', () => {
		expect(seller([])).toMatchObject({ payBlurt: null, shareCoins: ['btc'], shareAgain: false });
		expect(seller([addr(true, 'btc')])).toMatchObject({ shareCoins: ['btc'], shareAgain: true });
		expect(seller([paid(false, 'btc')])!.shareCoins).toBeNull();
		expect(seller([], { ...MIXED, payment_methods: ['zelle'] })!.shareCoins).toBeNull();
	});
	it('nothing for a BLURT order’s buyer, a coin-for-coin, barter or finished order', () => {
		expect(buyer([], { ...MIXED, asset: 'BLURT' })!.payBlurt).toBeNull();
		expect(buyer([], { ...MIXED, payment_methods: ['pay_btc'] })).toBeNull();
		expect(buyer([], { ...MIXED, asset: 'BARTER' })).toBeNull();
		expect(buyer([], { ...MIXED, status: 'completed' })).toBeNull();
		expect(openPaymentLeg(null, false, [], ORDER)).toBeNull();
	});
});
