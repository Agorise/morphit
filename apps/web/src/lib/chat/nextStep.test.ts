/** v1.24.19: the one next thing to do in a coin-for-coin trade. */
import { describe, expect, it } from 'vitest';
import { twoLegButtons, twoLegPlan, type PaymentCheckVerdict, type ThreadFact } from './cryptoLegs';
import { isMyTurn, namesAmount, nextStep, saidSent, sentMessage } from './nextStep';

const ORDER = 'order-1';
const BLURT_FOR_XMR = { side: 'buy', asset: 'BLURT', payment_methods: ['pay_xmr'] };
const XMR_FOR_BLURT = { side: 'buy', asset: 'XMR', payment_methods: ['pay_blurt'] };
const addr = (mine: boolean, method: 'xmr' | 'blurt'): ThreadFact => ({
	kind: 'address',
	mine,
	method,
	orderPermlink: ORDER
});
const paid = (mine: boolean, method: 'xmr' | 'blurt'): ThreadFact => ({
	kind: 'funds_sent',
	mine,
	method,
	orderPermlink: ORDER,
	txid: 'a'
});
/** The step of the order's owner (the buyer) or of the one who sells to him. */
function at(
	order: typeof BLURT_FOR_XMR,
	who: 'buyer' | 'seller',
	facts: ThreadFact[],
	more: {
		check?: PaymentCheckVerdict;
		wallet?: boolean;
		wrote?: boolean;
		said?: boolean;
		moved?: boolean;
		partnerDone?: boolean;
		iRated?: boolean;
	} = {}
) {
	const plan = twoLegPlan(order, who === 'buyer')!;
	const s = nextStep({
		iSendAsset: plan.iSendAsset,
		buttons: twoLegButtons(plan, facts, ORDER, more.check ?? null, more.wallet, more.wrote),
		addressShared: facts.some((f) => f.kind === 'address' && !f.mine),
		paymentSaid: more.said ?? facts.some((f) => f.kind === 'funds_sent' && f.mine),
		assetMoved: more.moved ?? false,
		partnerDone: more.partnerDone ?? false,
		iRated: more.iRated ?? false
	});
	return s === null ? null : `${s.step} ${s.what}`;
}

describe('nextStep', () => {
	it('selling BLURT for Monero, from the first step to the last', () => {
		const me = [addr(true, 'xmr')];
		const o = BLURT_FOR_XMR;
		expect(at(o, 'seller', [])).toBe('1 share_payment');
		expect(at(o, 'seller', me)).toBe('2 wait_payment');
		// He wrote, but recorded no payment.
		expect(at(o, 'seller', me, { wrote: true })).toBe('2 ask_arrived');
		expect(at(o, 'seller', me, { wrote: true, wallet: true })).toBe('3 send');
		const got = [...me, paid(false, 'xmr')];
		expect(at(o, 'seller', got, { check: 'checking' })).toBe('2 check_payment');
		expect(at(o, 'seller', got, { check: 'reused' })).toBe('2 hold');
		expect(at(o, 'seller', got, { check: 'unverifiable' })).toBe('2 ask_arrived');
		expect(at(o, 'seller', got, { check: 'seen' })).toBe('3 send');
		expect(at(o, 'seller', got, { check: 'seen', moved: true })).toBe('4 rate');
		expect(at(o, 'seller', got, { check: 'seen', partnerDone: true })).toBe('4 rate');
		expect(at(o, 'seller', got, { moved: true, iRated: true })).toBe('4 done');
	});
	it('…and the one who buys it', () => {
		const o = BLURT_FOR_XMR;
		expect(at(o, 'buyer', [])).toBe('1 wait_address');
		expect(at(o, 'buyer', [addr(false, 'xmr')])).toBe('2 pay');
		expect(at(o, 'buyer', [addr(false, 'xmr')], { said: true })).toBe('3 wait_asset');
		expect(at(o, 'buyer', [addr(false, 'xmr'), paid(true, 'xmr')])).toBe('3 wait_asset');
		expect(at(o, 'buyer', [addr(false, 'xmr'), paid(true, 'xmr')], { moved: true })).toBe('4 rate');
	});
	it('buying Monero with BLURT: he also says where it should go', () => {
		const o = XMR_FOR_BLURT;
		expect(at(o, 'buyer', [])).toBe('1 share_asset');
		expect(at(o, 'buyer', [addr(true, 'xmr')])).toBe('1 wait_address');
		expect(at(o, 'buyer', [addr(false, 'blurt')])).toBe('2 pay_blurt');
		const done = [addr(false, 'blurt'), paid(true, 'blurt')];
		expect(at(o, 'buyer', done)).toBe('3 share_asset');
		expect(at(o, 'buyer', [...done, addr(true, 'xmr')])).toBe('3 wait_asset');
		const s = [addr(true, 'blurt'), paid(false, 'blurt')];
		expect(at(o, 'seller', s, { check: 'seen' })).toBe('3 wait_asset_address');
		expect(at(o, 'seller', [...s, addr(false, 'xmr')], { check: 'seen' })).toBe('3 send');
	});
	it('no step for an order that is over and was not theirs', () => {
		const none = { iSendAsset: true, buttons: null, addressShared: false, paymentSaid: false };
		expect(nextStep({ ...none, assetMoved: false, partnerDone: false, iRated: false })).toBeNull();
	});
	it('the card stands out only when there is something to do', () => {
		for (const w of ['share_payment', 'pay', 'pay_blurt', 'ask_arrived', 'share_asset'] as const)
			expect(isMyTurn(w)).toBe(true);
		for (const w of ['send', 'rate'] as const) expect(isMyTurn(w)).toBe(true);
		for (const w of ['wait_address', 'wait_payment', 'check_payment', 'hold'] as const)
			expect(isMyTurn(w)).toBe(false);
		for (const w of ['wait_asset_address', 'wait_asset', 'done'] as const)
			expect(isMyTurn(w)).toBe(false);
	});
});

describe('"I sent it"', () => {
	it('is read back in any language, for a coin of this trade only', () => {
		for (const words of ['Sent:', '已發送：', 'فرستاده شد:'])
			expect(saidSent(sentMessage(words, 'xmr', '0.0051'), ['btc', 'xmr'])).toBe('xmr');
		expect(saidSent(sentMessage('Sent:', 'xmr', undefined), ['xmr'])).toBe('xmr');
		expect(saidSent('Sent: 0.0051 XMR ✓', ['btc'])).toBeNull();
		expect(saidSent('Did you get the 0.0051 XMR?', ['xmr'])).toBeNull();
		expect(saidSent('Sent: 0.0051 XMR ✓ or did I', ['xmr'])).toBeNull();
	});
	it('or he names the very amount he was asked for', () => {
		expect(namesAmount('Done 0.0051', '0.0051')).toBe(true);
		expect(namesAmount('enviado 0,0051 xmr', '0.0051')).toBe(true);
		expect(namesAmount('Done', '0.0051')).toBe(false);
		expect(namesAmount('10.0051', '0.0051')).toBe(false);
		expect(namesAmount('0', '0')).toBe(false);
		expect(namesAmount('5', undefined)).toBe(false);
	});
});
