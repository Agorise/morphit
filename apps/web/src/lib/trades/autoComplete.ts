/**
 * When the order's OWNER's app may mark the order complete by itself
 * (v1.24.11). Pure.
 *
 * 2026-12-21: a BLURT-for-XMR trade finished — both sides posted their
 * Payment Receipts, the XMR was checked and the BLURT is on the chain — and
 * the order still said "Paid" because only its owner can mark it complete and
 * he had not clicked. When the chain proves the owner got what he was to get,
 * and he has done his own part, his app does it for him (signed with his own
 * key, as a click would be: Morphit holds no one's keys, so it happens the
 * next time his app is open on that chat or on "My orders").
 *
 * Proof, by what the owner receives:
 *  - BLURT: the transfers from the peer to him on the chain since the trade
 *    began add up to what he asked for (his own newest BLURT ask in the chat),
 *    or, with no ask, to the order's minimum at the market price less a 5%
 *    margin. A few BLURT of dust and a receipt prove nothing.
 *  - another coin, two-leg trade: the payment check saw it arrive in full at
 *    the address he shared ('seen'; 'unasked' — no amount asked — is not
 *    enough).
 *  - another coin, one-leg trade: his app verified it against the amount he
 *    asked for (paid_verified + amountConfirmed, from the peer he trades with;
 *    the rule /my/orders has applied since v1.5.0).
 *  - fiat: never — only he can see his bank account.
 * His own part: when he also sends a coin (a two-leg trade where he sends one
 * of the legs), his own Payment Receipt for it is in the chat.
 */
import type { PaymentCheckVerdict } from '$lib/chat/cryptoLegs';

/** What the owner's app knows. */
export interface AutoCompleteInput {
	readonly orderLive: boolean;
	readonly orderIsMine: boolean;
	/** The order's asset is a coin (not goods), and a coin is what the owner
	 *  receives: for a one-leg order, the owner buys the coin. */
	readonly ownerReceives: 'blurt' | 'other_coin' | 'fiat';
	/** Two-leg (crypto for crypto): the owner sends a coin too. */
	readonly twoLeg: boolean;
	/** The owner posted his own Payment Receipt in this thread. */
	readonly receiptFromMe: boolean;
	/** BLURT the peer sent the owner since the trade began (chain), or null. */
	readonly blurtIn: number | null;
	/** What the owner asked for in BLURT (his newest ask), or null. */
	readonly blurtAsked: number | null;
	/** The order's minimum in BLURT at the market price, or null. */
	readonly blurtOrderMin: number | null;
	/** Two-leg: the payment check of the coin the owner receives. */
	readonly legVerdict: PaymentCheckVerdict | null;
	/** One-leg, another coin: verified against his ask, from the engaged peer. */
	readonly oneLegPaidInFull: boolean;
}

/** Margin on the order minimum at the market price (prices move). */
export const ORDER_MIN_MARGIN = 0.05;

/** The BLURT that must have arrived, or null when it cannot be said. */
export function blurtNeeded(asked: number | null, orderMin: number | null): number | null {
	if (asked !== null && Number.isFinite(asked) && asked > 0) return asked;
	if (orderMin !== null && Number.isFinite(orderMin) && orderMin > 0)
		return orderMin * (1 - ORDER_MIN_MARGIN);
	return null;
}

export function ownerMayAutoComplete(i: AutoCompleteInput): boolean {
	if (!i.orderLive || !i.orderIsMine) return false;
	// His own part first: in a two-leg trade he sends a coin as well.
	if (i.twoLeg && !i.receiptFromMe) return false;
	switch (i.ownerReceives) {
		case 'blurt': {
			const need = blurtNeeded(i.blurtAsked, i.blurtOrderMin);
			if (need === null || i.blurtIn === null) return false;
			// Compared at BLURT's precision.
			return Math.round(i.blurtIn * 1000) >= Math.round(need * 1000);
		}
		case 'other_coin':
			return i.twoLeg ? i.legVerdict === 'seen' : i.oneLegPaidInFull;
		default:
			return false;
	}
}
