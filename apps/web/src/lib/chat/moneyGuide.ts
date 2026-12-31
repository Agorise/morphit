/**
 * The one next thing to do when a coin is traded for MONEY (v1.24.19): a bank
 * transfer, PayPal and the like, or cash face to face. Pure.
 *
 * Morphit cannot see that money, so each side says what it did, with a button
 * that posts a plain message. Every version of the app shows those messages as
 * they are; this one also reads them back, in any language, by the sign they
 * start or end with:
 *
 *   🏦 Payment details: …   the coin's seller says where to pay
 *   Sent: 20.00 EUR ✓       the buyer says he paid
 *   ✅ It arrived: …        the seller says he has the money
 *   📍 Meet: …              either suggests a place and a time
 *   👍 …                    the other agrees
 *   🔁 …                    "may you go first?"
 *   1️⃣ @bob · 2️⃣ @alice    who goes first
 *
 * WHO GOES FIRST. The money, unless the coin's seller himself says that he
 * does (owner, 2026-12-30): the coin can be checked on the chain afterwards,
 * the money never. A line that names someone else first is no consent of his:
 * only the person at 1️⃣ can put himself there. Naming the other is only an
 * answer ("no, you first") to his own question; unasked, it means nothing.
 *
 * All of it is a person's word and moves nothing: what is sent is still sent
 * by its owner, from its own window. The coin itself is read from the chain.
 */
import { isGoodsAsset, type AssetTicker } from '@morphit/asset-registry';
import { findPaymentMethod } from '$lib/payments/registry';
import { chatAssetFromTicker } from '../assets/registry';
import type { StepNumber } from './nextStep';

/** How the money can change hands here: from afar, or in person. */
export interface MoneyWays {
	readonly remote: boolean;
	readonly inPerson: boolean;
}

/** Null when no money is involved, or only things that are posted (goods,
 *  metals, cash by mail): those keep their own buttons. */
export function moneyWays(
	order: { asset?: string; payment_methods?: readonly string[] } | null
): MoneyWays | null {
	if (!order || order.asset === undefined) return null;
	if (isGoodsAsset(order.asset as AssetTicker) || chatAssetFromTicker(order.asset) === null)
		return null;
	let remote = false;
	let inPerson = false;
	for (const key of order.payment_methods ?? []) {
		const m = findPaymentMethod(key);
		if (key === 'cash_in_person') inPerson = true;
		else if (m === null ? !key.startsWith('pay_') : m.category === 'online') remote = true;
	}
	return remote || inPerson ? { remote, inPerson } : null;
}

const DETAILS = '🏦 ';
const MEET = '📍 ';
const AGREED = '👍 ';
const ARRIVED = '✅ ';
const ASK_FIRST = '🔁 ';

const orderLine = (first: string, second: string): string => `1️⃣ @${first} · 2️⃣ @${second}`;
const FIRST = /^1️⃣ @([a-z0-9.-]{3,16}) · 2️⃣ @([a-z0-9.-]{3,16})$/m;
/** "20.00 EUR" on a line of its own. */
const AMOUNT = /^(\d{1,12}(?:\.\d{1,8})?) ([A-Z]{3,5})$/m;

export const moneyText = (amount: number, currency: string): string =>
	`${Number.isInteger(amount) ? amount : amount.toFixed(2)} ${currency.toUpperCase()}`;

export function detailsMessage(i: {
	words: string;
	details: string;
	amount: number;
	currency: string;
	first: string;
	second: string;
}): string {
	return `${DETAILS}${i.words}\n${i.details.trim()}\n\n${moneyText(i.amount, i.currency)}\n${orderLine(i.first, i.second)}`;
}
export function meetMessage(i: { where: string; amount: number; currency: string }): string {
	return `${MEET}${i.where.trim()}\n${moneyText(i.amount, i.currency)}`;
}
export const agreedMessage = (words: string): string => AGREED + words;
export const askFirstMessage = (words: string): string => ASK_FIRST + words;
export const firstMessage = orderLine;
export function moneySentMessage(words: string, money: string): string {
	return `${words} ${money} ✓`;
}
export function moneyArrivedMessage(words: string, money: string): string {
	return `${ARRIVED}${words} ${money}`;
}

/** Does this message say that its sender has done his part: paid, received the
 *  money, or agreed to meet? The owner's order leaves the orderbook then, as it
 *  does with a receipt (orders/inTrade.ts). */
export function saysPartDone(text: string, currency: string): boolean {
	const t = text.trim();
	return (
		t.startsWith(ARRIVED) || t.startsWith(AGREED) || t.endsWith(` ${currency.toUpperCase()} ✓`)
	);
}

export interface GuideMessage {
	readonly mine: boolean;
	readonly text: string;
}
export interface Meeting {
	readonly mine: boolean;
	readonly where: string;
	readonly agreed: boolean;
	/** The amount named with it. */
	readonly amount: number | null;
	readonly money: string | null;
}
export interface MoneyFacts {
	/** What the seller wrote of where to pay, newest; without the rest. */
	readonly details: string | null;
	/** "20.00 EUR", newest: as the SELLER said, or agreed to. He sends as much
	 *  coin as this is worth, so the buyer's word alone never sets it. */
	readonly amount: number | null;
	readonly money: string | null;
	readonly moneySaid: boolean;
	readonly moneyIn: boolean;
	readonly meeting: Meeting | null;
	/** The coin's seller said that he goes first. */
	readonly coinFirst: boolean;
	/** Asked to go first, and not answered yet. */
	readonly askedFirst: 'me' | 'peer' | null;
	/** Whom the answer to that named: not asked again. The seller's own word is
	 *  still needed (coinFirst) for him to go first. */
	readonly answeredFirst: 'me' | 'peer' | null;
}

export function readMoneyFacts(
	messages: readonly GuideMessage[],
	who: { readonly me: string; readonly peer: string; readonly iSendAsset: boolean },
	currency: string
): MoneyFacts {
	let details: string | null = null;
	let amount: number | null = null;
	let money: string | null = null;
	let moneySaid = false;
	let moneyIn = false;
	let meeting: Meeting | null = null;
	let coinFirst = false;
	let askedFirst: 'me' | 'peer' | null = null;
	let answeredFirst: 'me' | 'peer' | null = null;
	const cur = currency.toUpperCase();
	const sumOf = (t: string): number | null => {
		const all = [...t.matchAll(new RegExp(AMOUNT, 'gm'))].filter((m) => m[2] === cur);
		const n = Number(all[all.length - 1]?.[1]);
		return n > 0 ? n : null;
	};
	const agreeOn = (n: number | null): void => {
		if (n === null) return;
		amount = n;
		money = moneyText(n, cur);
	};
	const order = (t: string, from: string, fromSeller: boolean): boolean => {
		const m = FIRST.exec(t);
		if (m === null) return false;
		// Only the one at 1️⃣ can put himself there.
		if (m[1] === from) coinFirst = fromSeller;
		return true;
	};
	for (const m of messages) {
		const t = m.text.trim();
		const fromSeller = m.mine === who.iSendAsset;
		const from = m.mine ? who.me : who.peer;
		if (t.startsWith(DETAILS) && fromSeller) {
			const lines = t.split('\n');
			details = lines
				.slice(1)
				.filter((l) => !FIRST.test(l) && !AMOUNT.test(l))
				.join('\n')
				.trim();
			agreeOn(sumOf(t));
			if (order(t.split('\n').pop() ?? '', from, fromSeller)) askedFirst = null;
		} else if (t.startsWith(MEET)) {
			// It becomes the card's title: his words, but not a page of them.
			const where = [...t.slice(MEET.length).split('\n')[0]!.trim()].slice(0, 160).join('');
			const n = sumOf(t);
			meeting = {
				mine: m.mine,
				where,
				agreed: false,
				amount: n,
				money: n === null ? null : moneyText(n, cur)
			};
			if (fromSeller) agreeOn(n);
		} else if (t.startsWith(AGREED) && meeting !== null && meeting.mine !== m.mine) {
			meeting = { ...(meeting as Meeting), agreed: true };
			agreeOn(meeting.amount);
		} else if (t.startsWith(ASK_FIRST)) {
			askedFirst = m.mine ? 'peer' : 'me';
		} else if (t.startsWith(ARRIVED) && fromSeller) {
			moneyIn = true;
		} else if (order(t, from, fromSeller)) {
			const first = FIRST.exec(t)![1] === who.me ? 'me' : 'peer';
			const speaker = m.mine ? 'me' : 'peer';
			if (first !== speaker && askedFirst !== speaker) continue;
			askedFirst = null;
			answeredFirst = first;
		} else if (!fromSeller && t.endsWith(`${cur} ✓`)) {
			moneySaid = true;
		}
	}
	return {
		details: details === '' ? null : details,
		amount,
		money,
		moneySaid,
		moneyIn,
		meeting,
		coinFirst,
		askedFirst,
		answeredFirst
	};
}

export type MoneyStep =
	/** Asked to go first: yes or no. */
	| 'answer_first'
	| 'wait_first'
	/** Seller: say where the money goes. */
	| 'share_details'
	| 'wait_details'
	/** Buyer: pay, from his bank or app. */
	| 'pay_money'
	| 'wait_money'
	/** Buyer: he said he paid. */
	| 'paid_wait'
	/** Seller: did it arrive? */
	| 'money_arrived'
	| 'suggest_meet'
	| 'wait_suggest'
	| 'answer_meet'
	| 'wait_meet'
	/** Seller: they meet; he counts the money. */
	| 'take_cash'
	| 'bring_cash'
	/** Buyer: the money is his; do not leave before the coin is there. */
	| 'stay'
	/** Buyer: say where the coin should go (not for BLURT). */
	| 'share_asset'
	| 'wait_asset_address'
	| 'send'
	/** Seller: he sends before he is paid. */
	| 'send_first'
	| 'wait_asset'
	| 'rate'
	| 'done';

export interface MoneyStepInput {
	readonly iSendAsset: boolean;
	readonly ways: MoneyWays;
	readonly facts: MoneyFacts;
	/** They chose to meet though they could pay from afar (this visit). */
	readonly meetChosen: boolean;
	/** The seller knows where to send the coin: BLURT goes to an account. */
	readonly assetAddressKnown: boolean;
	readonly assetMoved: boolean;
	/** Completed with this partner, or rated by him. */
	readonly partnerDone: boolean;
	readonly iRated: boolean;
}

/** Is this trade done in person? */
export function meetsInPerson(i: Pick<MoneyStepInput, 'ways' | 'facts' | 'meetChosen'>): boolean {
	if (i.facts.meeting !== null && !(i.facts.moneySaid && !i.facts.meeting.agreed)) return true;
	if (i.facts.details !== null || i.facts.moneySaid) return false;
	return i.meetChosen || !i.ways.remote;
}

/** The coin came first and the money is still to come: not done yet, whatever
 *  the chain shows. */
export function moneyStillOpen(f: MoneyFacts, inPerson: boolean): boolean {
	return !inPerson && f.coinFirst && !f.moneyIn;
}

export function moneyStep(i: MoneyStepInput): {
	readonly step: StepNumber;
	readonly what: MoneyStep;
} {
	const at = (step: StepNumber, what: MoneyStep) => ({ step, what });
	const f = i.facts;
	const cash = meetsInPerson(i);
	const coinFirst = !cash && f.coinFirst;
	if (i.iRated) return at(4, 'done');
	if (i.partnerDone || (i.assetMoved && !moneyStillOpen(f, cash))) return at(4, 'rate');
	/** Nothing for the buyer to do but this, for a coin that needs an address. */
	const orAddress = (step: StepNumber, what: MoneyStep) =>
		!i.iSendAsset && !i.assetAddressKnown && !i.assetMoved
			? at(step, 'share_asset')
			: at(step, what);
	const send = (step: StepNumber, what: 'send' | 'send_first') =>
		i.assetAddressKnown ? at(step, what) : at(step, 'wait_asset_address');

	if (cash) {
		if (f.moneyIn) return i.iSendAsset ? send(3, 'send') : orAddress(3, 'stay');
		if (f.meeting === null)
			return i.iSendAsset ? at(1, 'suggest_meet') : orAddress(1, 'wait_suggest');
		if (!f.meeting.agreed) return f.meeting.mine ? at(1, 'wait_meet') : at(1, 'answer_meet');
		return i.iSendAsset ? at(2, 'take_cash') : orAddress(2, 'bring_cash');
	}
	if (f.details === null && !f.moneySaid && !f.moneyIn && !i.assetMoved) {
		if (f.askedFirst === 'me') return at(1, 'answer_first');
		if (f.askedFirst === 'peer') return at(1, 'wait_first');
		return i.iSendAsset ? at(1, 'share_details') : orAddress(1, 'wait_details');
	}
	if (f.moneyIn) return i.iSendAsset ? send(3, 'send') : orAddress(3, 'wait_asset');
	if (coinFirst) {
		if (!i.assetMoved) return i.iSendAsset ? send(2, 'send_first') : orAddress(2, 'wait_asset');
		if (i.iSendAsset) return at(3, f.moneySaid ? 'money_arrived' : 'wait_money');
		return at(3, f.moneySaid ? 'paid_wait' : 'pay_money');
	}
	if (i.iSendAsset) return at(2, f.moneySaid ? 'money_arrived' : 'wait_money');
	return f.moneySaid ? orAddress(2, 'paid_wait') : at(2, 'pay_money');
}

const MINE: ReadonlySet<MoneyStep> = new Set([
	'answer_first',
	'share_details',
	'pay_money',
	'money_arrived',
	'suggest_meet',
	'answer_meet',
	'take_cash',
	'share_asset',
	'send',
	'send_first',
	'rate'
]);
export const isMyMoneyTurn = (what: MoneyStep): boolean => MINE.has(what);

/** What the coin is worth: the amount agreed, at the order's own price. */
export function coinForMoney(amount: number | null, fiatPerUnit: number | null): number | null {
	if (amount === null || fiatPerUnit === null || !(amount > 0) || !(fiatPerUnit > 0)) return null;
	return amount / fiatPerUnit;
}
