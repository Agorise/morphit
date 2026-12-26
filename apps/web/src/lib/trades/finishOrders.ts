/**
 * The owner's app finishes his order on ANY page (v1.24.14).
 *
 * 2026-12-25: a newcomer bought BLURT with Monero, both coins arrived, and his
 * partner's five stars waited for one thing: the order marked complete by its
 * owner's app. It did that by itself only with that very chat open. The owner:
 * "he should not have to manually do anything". Now it happens wherever he is
 * on the site, signed with his own key as before (Morphit holds no one's
 * keys, so his app must be the one to do it).
 *
 * The same bar as in the chat (autoComplete.ts), from what is known on every
 * page: the finished trades the indexer lists (reviews-due: the BLURT that
 * reached him, whether each side has rated, whether the partner can be named)
 * and this browser's own trade records. Pure.
 */
import type { OrderRecord, ReviewDue } from '@morphit/indexer-client';
import { isCryptoForCrypto } from '$lib/chat/cryptoLegs';
import { autoCompleteCounterparty } from '$lib/orders/myOrdersActions';
import { blurtNeeded } from './autoComplete';
import type { TradeState } from './tradeStatusPure';

type OrderFacts = Pick<
	OrderRecord,
	'status' | 'side' | 'asset' | 'payment_methods' | 'completed_counterparty'
>;

/** He did his own part: coin for coin, he sends one too. His receipt in the
 *  chat, or the partner rated him, which nobody does before being paid. */
function ownPartDone(order: OrderFacts, st: TradeState | null, peerReviewed: boolean): boolean {
	return !isCryptoForCrypto(order) || st?.receiptFromMe === true || peerReviewed;
}

/** May his app complete this order naming `due.peer`? `orderMin`: the order's
 *  minimum in BLURT at its own price, or null when it cannot be said. */
export function finishByDue(
	due: ReviewDue,
	order: OrderFacts,
	st: TradeState | null,
	orderMin: number | null
): boolean {
	if (!due.nameable || order.completed_counterparty != null) return false;
	if (order.status !== 'live' && order.status !== 'completed') return false;
	// He rated the partner: he has said himself that this trade is done.
	if (due.reviewed) return true;
	if (order.side !== 'buy' || order.asset !== 'BLURT') return false;
	// Less than he asked for in the chat arrived: his to decide.
	if (st?.phase === 'paid_mismatch') return false;
	const need = blurtNeeded(null, orderMin);
	if (need === null || due.blurt_in === null) return false;
	return (
		Math.round(due.blurt_in * 1000) >= Math.round(need * 1000) &&
		ownPartDone(order, st, due.peer_reviewed)
	);
}

/** The partner to complete a live order with on this browser's own check of
 *  the payment (another coin, seen arriving in full), or null. */
export function finishByOwnCheck(order: OrderFacts, st: TradeState): string | null {
	const peer = autoCompleteCounterparty(order as Pick<OrderRecord, 'status'>, st);
	return peer !== null && ownPartDone(order, st, false) ? peer : null;
}
