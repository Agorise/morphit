/** v1.24.19: the one next thing to do when a coin is traded for money. */
import { describe, expect, it } from 'vitest';
import {
	agreedMessage,
	askFirstMessage,
	coinForMoney,
	detailsMessage,
	firstMessage,
	isMyMoneyTurn,
	meetMessage,
	meetsInPerson,
	moneyArrivedMessage,
	moneySentMessage,
	moneyStep,
	moneyStillOpen,
	moneyText,
	moneyWays,
	readMoneyFacts,
	type MoneyStepInput,
	type MoneyWays
} from './moneyGuide';

const S = 'alice'; // sells the coin
const B = 'bob'; // buys it
type Line = readonly [string, string];
const BANK: MoneyWays = { remote: true, inPerson: false };
const CASH: MoneyWays = { remote: false, inPerson: true };
const BOTH: MoneyWays = { remote: true, inPerson: true };
const factsOf = (who: string, lines: readonly Line[], cur = 'EUR') =>
	readMoneyFacts(
		lines.map(([from, text]) => ({ mine: from === who, text })),
		{ me: who, peer: who === S ? B : S, iSendAsset: who === S },
		cur
	);
/** What each of the two sees: "seller | buyer". */
function both(lines: readonly Line[], more: Partial<MoneyStepInput> = {}): string {
	return [S, B]
		.map((who) => {
			const s = moneyStep({
				iSendAsset: who === S,
				ways: BANK,
				facts: factsOf(who, lines),
				meetChosen: false,
				assetAddressKnown: true,
				assetMoved: false,
				partnerDone: false,
				iRated: false,
				...more
			});
			return `${s.step} ${s.what}`;
		})
		.join(' | ');
}
const details = (first = B, second = S, body = 'A. Example\nDE00 1234'): Line => [
	S,
	detailsMessage({ words: 'Pay here:', details: body, amount: 20, currency: 'EUR', first, second })
];
const paid: Line = [B, moneySentMessage('Sent:', '20 EUR')];
const here: Line = [S, moneyArrivedMessage('It arrived:', '20 EUR')];
const meet = (from: string): Line => [
	from,
	meetMessage({ where: 'Café Central, Saturday 11:00', amount: 20, currency: 'EUR' })
];
const agree = (from: string): Line => [from, agreedMessage('Yes, see you there')];

describe('moneyWays: which orders it guides', () => {
	const w = (asset: string, payment_methods: string[]) => moneyWays({ asset, payment_methods });
	it('bank and apps, cash in person, or both', () => {
		expect(w('BLURT', ['paypal'])).toEqual(BANK);
		expect(w('BTC', ['cash_in_person'])).toEqual(CASH);
		expect(w('BLURT', ['zelle', 'cash_in_person', 'pay_xmr'])).toEqual(BOTH);
	});
	it('not coins alone, nor what is posted, nor goods', () => {
		expect(w('BLURT', ['pay_xmr'])).toBeNull();
		expect(w('BLURT', ['cash_by_mail', 'precious_metals', 'barter_goods'])).toBeNull();
		expect(w('BARTER', ['paypal'])).toBeNull();
		expect(moneyWays(null)).toBeNull();
	});
});

describe('the bank, step by step', () => {
	it('the money first', () => {
		const t: Line[] = [[B, 'Hi']];
		expect(both(t)).toBe('1 share_details | 1 wait_details');
		t.push(details());
		expect(both(t)).toBe('2 wait_money | 2 pay_money');
		t.push(paid);
		expect(both(t)).toBe('2 money_arrived | 2 paid_wait');
		t.push(here);
		expect(both(t)).toBe('3 send | 3 wait_asset');
		expect(both(t, { assetMoved: true })).toBe('4 rate | 4 rate');
		expect(both(t, { assetMoved: true, iRated: true })).toBe('4 done | 4 done');
	});
	it('a coin that needs an address: the buyer is asked for it, and nothing is sent without it', () => {
		const no = { assetAddressKnown: false };
		expect(both([], no)).toBe('1 share_details | 1 share_asset');
		expect(both([details()], no)).toBe('2 wait_money | 2 pay_money');
		expect(both([details(), paid], no)).toBe('2 money_arrived | 2 share_asset');
		expect(both([details(), paid, here], no)).toBe('3 wait_asset_address | 3 share_asset');
	});
	it('he paid without the details in the chat, or the seller says it is there: on it goes', () => {
		expect(both([paid])).toBe('2 money_arrived | 2 paid_wait');
		expect(both([here])).toBe('3 send | 3 wait_asset');
	});
	it('the coin first, when the seller says so', () => {
		const t: Line[] = [
			[B, askFirstMessage('May you go first?')],
			[S, firstMessage(S, B)],
			details(S, B)
		];
		expect(both(t.slice(0, 1))).toBe('1 answer_first | 1 wait_first');
		expect(both(t.slice(0, 2))).toBe('1 share_details | 1 wait_details');
		expect(both(t)).toBe('2 send_first | 2 wait_asset');
		// The BLURT is there: not done, he has not paid.
		expect(both(t, { assetMoved: true })).toBe('3 wait_money | 3 pay_money');
		t.push(paid);
		expect(both(t, { assetMoved: true })).toBe('3 money_arrived | 3 paid_wait');
		expect(moneyStillOpen(factsOf(S, t), false)).toBe(true);
		t.push(here);
		expect(both(t, { assetMoved: true })).toBe('4 rate | 4 rate');
		expect(moneyStillOpen(factsOf(B, t), false)).toBe(false);
	});
});

describe('who goes first: nobody can put the other there', () => {
	const f = (lines: Line[]) => [factsOf(S, lines).coinFirst, factsOf(B, lines).coinFirst];
	it('only the seller’s own word makes the coin go first', () => {
		expect(f([[S, firstMessage(S, B)]])).toEqual([true, true]);
		expect(f([details(S, B)])).toEqual([true, true]);
		// The buyer naming the seller, in a line or in a copied details message.
		expect(f([[B, firstMessage(S, B)]])).toEqual([false, false]);
		expect(f([[B, details(S, B)[1]]])).toEqual([false, false]);
		expect(both([details(), [B, firstMessage(S, B)]])).toBe('2 wait_money | 2 pay_money');
	});
	it('naming the other is only an answer to his own question', () => {
		// Unasked: nobody's screen says that the seller goes first.
		for (const reader of [S, B])
			expect(factsOf(reader, [[B, firstMessage(S, B)]]).answeredFirst).toBeNull();
		// The one who asked cannot answer for the other either.
		const own: Line[] = [
			[B, askFirstMessage('?')],
			[B, firstMessage(S, B)]
		];
		expect(factsOf(S, own)).toMatchObject({ askedFirst: 'me', answeredFirst: null });
	});
	it('the last word counts, and an answer is not asked for again', () => {
		expect(
			f([
				[S, firstMessage(S, B)],
				[B, firstMessage(B, S)]
			])
		).toEqual([false, false]);
		const no: Line[] = [
			[B, askFirstMessage('?')],
			[S, firstMessage(B, S)]
		];
		expect(factsOf(B, no)).toMatchObject({ askedFirst: null, answeredFirst: 'me' });
		expect(factsOf(S, no)).toMatchObject({ askedFirst: null, answeredFirst: 'peer' });
		expect(factsOf(B, no.slice(0, 1)).askedFirst).toBe('peer');
		expect(factsOf(S, no.slice(0, 1)).askedFirst).toBe('me');
	});
});

describe('cash, face to face', () => {
	const c = { ways: CASH };
	it('step by step', () => {
		const t: Line[] = [];
		expect(both(t, c)).toBe('1 suggest_meet | 1 wait_suggest');
		t.push(meet(S));
		expect(both(t, c)).toBe('1 wait_meet | 1 answer_meet');
		// His own yes to his own suggestion counts for nothing.
		expect(both([...t, agree(S)], c)).toBe('1 wait_meet | 1 answer_meet');
		// The buyer would rather meet elsewhere: now the seller answers.
		expect(both([...t, meet(B)], c)).toBe('1 answer_meet | 1 wait_meet');
		t.push(agree(B));
		expect(both(t, c)).toBe('2 take_cash | 2 bring_cash');
		t.push([S, moneyArrivedMessage('I have the cash:', '20 EUR')]);
		expect(both(t, c)).toBe('3 send | 3 stay');
		expect(both(t, { ...c, assetMoved: true })).toBe('4 rate | 4 rate');
		expect(both(t, { ...c, assetAddressKnown: false })).toBe(
			'3 wait_asset_address | 3 share_asset'
		);
	});
	it('the buyer’s amount counts only once the seller agreed to it', () => {
		const big = (n: number): Line => [
			B,
			meetMessage({ where: 'Café', amount: n, currency: 'EUR' })
		];
		const had: Line[] = [meet(S), agree(B), [S, moneyArrivedMessage('I have the cash:', '20 EUR')]];
		for (const reader of [S, B]) {
			// The cash is counted; now he names a hundred times as much.
			expect(factsOf(reader, [...had, big(2000)]).amount).toBe(20);
			// The same in a trade by bank.
			expect(factsOf(reader, [details(), big(2000)]).amount).toBe(20);
			expect(factsOf(reader, [big(30)]).amount).toBeNull();
			expect(factsOf(reader, [big(30)]).meeting).toMatchObject({ amount: 30, money: '30 EUR' });
			expect(factsOf(reader, [big(30), agree(S)]).amount).toBe(30);
			// His own yes to it is none.
			expect(factsOf(reader, [big(30), agree(B)]).amount).toBeNull();
		}
	});
	it('an order that takes both: the bank, until they choose to meet', () => {
		expect(both([], { ways: BOTH })).toBe('1 share_details | 1 wait_details');
		expect(both([], { ways: BOTH, meetChosen: true })).toBe('1 suggest_meet | 1 wait_suggest');
		expect(both([meet(B)], { ways: BOTH })).toBe('1 answer_meet | 1 wait_meet');
		const f = factsOf(S, [details()]);
		expect(meetsInPerson({ ways: BOTH, facts: f, meetChosen: true })).toBe(false);
	});
	it('who goes first plays no part when they meet', () => {
		const t = [[S, firstMessage(S, B)] as Line, meet(S), agree(B)];
		expect(both(t, { ways: BOTH })).toBe('2 take_cash | 2 bring_cash');
		expect(moneyStillOpen(factsOf(S, t), true)).toBe(false);
	});
});

describe('reading the messages', () => {
	it('the details come back as written, without the amount and the order', () => {
		const f = factsOf(B, [details(B, S, 'A. Example\nIBAN DE00 1234\nRef: order 5')]);
		expect(f.details).toBe('A. Example\nIBAN DE00 1234\nRef: order 5');
		expect([f.amount, f.money]).toEqual([20, '20 EUR']);
	});
	it('the amount: the newest, in this order’s currency only', () => {
		const f = factsOf(B, [details(), meet(S)]);
		expect(f.amount).toBe(20);
		expect(factsOf(B, [details()], 'USD').amount).toBeNull();
		expect(moneyText(20.5, 'eur')).toBe('20.50 EUR');
		expect(moneyText(1500000, 'IRR')).toBe('1500000 IRR');
	});
	it('nobody can speak for the other side', () => {
		// The buyer cannot say that the money arrived, nor give the details.
		expect(factsOf(S, [[B, here[1]]]).moneyIn).toBe(false);
		expect(factsOf(S, [[B, details()[1]]]).details).toBeNull();
		// The seller cannot say that the buyer paid.
		expect(factsOf(B, [[S, paid[1]]]).moneySaid).toBe(false);
	});
	it('a place that goes on for a page is cut: it becomes a title', () => {
		const f = factsOf(B, [[S, `📍 ${'x'.repeat(900)}\n20 EUR`]]);
		expect(f.meeting!.where.length).toBe(160);
		expect(f.amount).toBe(20);
	});
	it('ordinary talk is no step', () => {
		const talk: Line[] = [
			[B, 'I sent 20 EUR yesterday'],
			[S, 'Did you send 20 EUR ✓ ?'],
			[B, 'ok 👍 see you']
		];
		expect(both(talk)).toBe('1 share_details | 1 wait_details');
	});
	it('read back in every language of the app', () => {
		for (const words of ['已發送：', 'فرستاده شد:', 'Gesendet:'])
			expect(factsOf(S, [[B, moneySentMessage(words, '20 EUR')]]).moneySaid).toBe(true);
	});
});

it('the card stands out only when there is something to do', () => {
	const mine = [
		'share_details',
		'pay_money',
		'money_arrived',
		'take_cash',
		'send',
		'rate'
	] as const;
	const not = ['wait_details', 'wait_money', 'paid_wait', 'bring_cash', 'stay', 'done'] as const;
	for (const w of mine) expect(isMyMoneyTurn(w)).toBe(true);
	for (const w of not) expect(isMyMoneyTurn(w)).toBe(false);
});

it('the coin the money is worth', () => {
	expect(coinForMoney(20, 0.0005)).toBeCloseTo(40_000);
	expect(coinForMoney(null, 1)).toBeNull();
	expect(coinForMoney(20, null)).toBeNull();
	expect(coinForMoney(20, 0)).toBeNull();
});
