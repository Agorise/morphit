/**
 * The one next thing to do in a coin-for-coin trade (v1.24.19). Pure.
 *
 * On 2026-12-30 a buyer paid in Monero and wrote "Done"; the seller, never
 * told that it was his turn, rated him and forgot the BLURT. The chat had the
 * buttons but left each side to work out what came next. Owner: "the ui/ux
 * must hand-hold the trader". So the chat shows the trade as four steps, and
 * each side one thing to do, or that there is nothing to do yet:
 *
 *   1. the coin's seller says where to pay
 *   2. the buyer pays
 *   3. the seller sends the coin
 *   4. both rate
 *
 * What may be done when is not decided here: that is twoLegButtons
 * (cryptoLegs.ts), whose buttons this puts in order.
 */
import type { ChatAssetTicker } from './payload';
import type { TwoLegButtons } from './cryptoLegs';

export type StepNumber = 1 | 2 | 3 | 4;

export type NextStep =
	/** Seller: share where to be paid. */
	| 'share_payment'
	/** Buyer: the seller has not shared it yet. */
	| 'wait_address'
	/** Buyer: pay from his own wallet, at the address in the chat. */
	| 'pay'
	/** Buyer: pay in BLURT, from the app. */
	| 'pay_blurt'
	/** Seller: the buyer has yet to pay. */
	| 'wait_payment'
	/** Seller: the payment is being looked for. */
	| 'check_payment'
	/** Seller: something is wrong with it: the hint says what. */
	| 'hold'
	/** Seller: only his own wallet can tell. */
	| 'ask_arrived'
	/** Buyer: say where the coin he buys should go. */
	| 'share_asset'
	/** Seller: paid, but he does not know yet where to send the coin. */
	| 'wait_asset_address'
	/** Seller: his turn to send. */
	| 'send'
	/** Buyer: he paid; the seller's turn. */
	| 'wait_asset'
	| 'rate'
	| 'done';

export interface StepFacts {
	readonly iSendAsset: boolean;
	/** Null once the order is over (completed). */
	readonly buttons: TwoLegButtons | null;
	/** The seller's address, or ask, for the payment is in the chat. */
	readonly addressShared: boolean;
	/** The buyer recorded his payment, or said that he sent it. */
	readonly paymentSaid: boolean;
	/** The coin left the seller, or reached the buyer. */
	readonly assetMoved: boolean;
	/** Completed with this partner, or rated by him. */
	readonly partnerDone: boolean;
	/** I rated the partner. */
	readonly iRated: boolean;
}

const at = (
	step: StepNumber,
	what: NextStep
): { readonly step: StepNumber; readonly what: NextStep } => ({ step, what });

export function nextStep(
	f: StepFacts
): { readonly step: StepNumber; readonly what: NextStep } | null {
	if (f.iRated) return at(4, 'done');
	if (f.assetMoved || f.partnerDone) return at(4, 'rate');
	const b = f.buttons;
	if (b === null) return null;
	if (f.iSendAsset) {
		if (b.sharePaymentAddress) return at(1, 'share_payment');
		if (b.sendAsset) return at(3, 'send');
		if (b.confirmInWallet) return at(2, 'ask_arrived');
		switch (b.hint) {
			case 'waiting_asset_address':
				return at(3, 'wait_asset_address');
			case 'checking_payment':
				return at(2, 'check_payment');
			case null:
				return at(2, 'wait_payment');
			default:
				return at(2, 'hold');
		}
	}
	if (f.paymentSaid) return b.shareAssetAddress ? at(3, 'share_asset') : at(3, 'wait_asset');
	if (b.payBlurt) return at(2, 'pay_blurt');
	if (f.addressShared) return at(2, 'pay');
	return b.shareAssetAddress ? at(1, 'share_asset') : at(1, 'wait_address');
}

/** The steps where this reader has something to do: the card stands out. */
export function isMyTurn(what: NextStep): boolean {
	return (
		what === 'share_payment' ||
		what === 'pay' ||
		what === 'pay_blurt' ||
		what === 'ask_arrived' ||
		what === 'share_asset' ||
		what === 'send' ||
		what === 'rate'
	);
}

/** What "Yes, I sent it" posts: words in the sender's language, then the
 *  amount, the coin and a tick, the same in every language. A plain message,
 *  so that every version of the app shows it. */
export function sentMessage(
	words: string,
	coin: ChatAssetTicker,
	amount: string | undefined
): string {
	return [words, amount, coin.toUpperCase(), '✓'].filter((p) => p).join(' ');
}

/** The coin such a message says was sent, or null. It is his word, never a
 *  payment: nothing is sent for it. */
export function saidSent(text: string, coins: readonly ChatAssetTicker[]): ChatAssetTicker | null {
	const m = /(?:^|\s)([A-Z0-9]{2,6}) ✓$/.exec(text.trim());
	if (m === null) return null;
	return coins.find((c) => c.toUpperCase() === m[1]) ?? null;
}

/** Is the buyer telling, in his own words, that he paid? He names the very
 *  amount he was asked for. */
export function namesAmount(text: string, amount: string | undefined): boolean {
	if (amount === undefined || !(Number(amount) > 0)) return false;
	const asked = Number(amount);
	return (text.match(/\d+(?:[.,]\d+)?/g) ?? []).some((n) => Number(n.replace(',', '.')) === asked);
}
