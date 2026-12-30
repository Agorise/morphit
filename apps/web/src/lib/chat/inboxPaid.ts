/**
 * Whether an order reads "(Paid)", on its inbox card and in the chat header.
 *
 * The local trade with THAT card's peer reached a paid phase (the fast path,
 * before the indexer reports the order completed), or the order is completed.
 * The trade store keeps one entry per order, and an order the local user
 * posted can have several inquirers: read without the card's peer, one
 * inquirer's payment showed "(Paid)" on every inquirer's card.
 *
 * A receipt is the other side's word, not the money: it never makes "(Paid)".
 */
import { tradeStateWith, type TradeState } from '$lib/trades/tradeStatusPure';

export function inboxOrderPaid(
	states: ReadonlyMap<string, TradeState>,
	peer: string,
	order: { readonly account: string; readonly permlink: string; readonly status: string }
): boolean {
	if (order.status === 'completed') return true;
	const st = tradeStateWith(states, order.account, order.permlink, peer);
	if (st === null) return false;
	return st.phase === 'paid_verified' || st.phase === 'released' || st.phase === 'completed';
}

/**
 * Whether a live order reads "(In a trade)" instead of "(Live)" (v1.24.18): its
 * owner took it off the orderbook, or both sides of this chat posted their
 * receipt. On 2026-12-29 a finished BTC-for-XMR trade went on reading "(Live)"
 * to the buyer: only the seller's app can mark it complete, and he was away.
 */
export function orderReadsInTrade(
	states: ReadonlyMap<string, TradeState>,
	peer: string,
	order: { readonly account: string; readonly permlink: string; readonly in_trade?: boolean }
): boolean {
	if (order.in_trade === true) return true;
	const st = tradeStateWith(states, order.account, order.permlink, peer);
	return st !== null && st.receiptFromMe === true && st.receiptFromPeer === true;
}
