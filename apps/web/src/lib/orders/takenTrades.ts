/**
 * Trades on other people's orders, for the "My orders" page (v1.24.11).
 * Pure.
 *
 * "My orders" lists the orders you posted. A trade you made on someone else's
 * order (2026-12-21: a BLURT-for-XMR trade on another trader's order) appeared
 * nowhere on it, which read as "the page does not reflect it". This lists
 * them:
 *
 *  - completed: the owner marked the order complete naming you (from
 *    /v1/accounts/:me/trades, the chain's record — also your profile's
 *    "Trade history");
 *  - in progress: a Payment Receipt was posted in the chat (by either side)
 *    and the owner has not marked it complete yet. Only the owner can, so
 *    the line says whom it waits for. From the chats read in this session.
 */
import type { OrderRecord } from '@morphit/indexer-client';
import { ACCOUNT_NAME_RE } from '$lib/explorer/urlsCore';
import type { TradeState } from '$lib/trades/tradeStatusPure';

export interface TakenTrade {
	/** Who posted the order (the other side of the trade). */
	readonly owner: string;
	readonly permlink: string;
	/** The order, when it is known. */
	readonly order: OrderRecord | null;
	/** completed: the owner marked it complete naming you. paid: a receipt
	 *  was posted, the owner has not marked it complete yet. */
	readonly state: 'completed' | 'paid';
}

/** The chat about a taken trade: `/chat/<owner>?order=<permlink>`, through
 *  `lp` (the page's localePath). The owner must be a Blurt account name and
 *  the result root-relative, else the chat list — a peer-controlled value never
 *  reaches an href as anything but a path segment. PURE. */
export function takenTradeHref(
	t: Pick<TakenTrade, 'owner' | 'permlink'>,
	lp: (path: string) => string
): string {
	if (!ACCOUNT_NAME_RE.test(t.owner)) return lp('/chat');
	const base = lp(`/chat/${t.owner}`);
	if (!base.startsWith('/') || base.startsWith('//')) return lp('/chat');
	return `${base}?order=${encodeURIComponent(t.permlink)}`;
}

export function takenTradesOf(
	completed: readonly OrderRecord[],
	states: ReadonlyMap<string, TradeState>,
	me: string
): TakenTrade[] {
	const out: TakenTrade[] = [];
	const seen = new Set<string>();
	for (const o of completed) {
		if (o.account === me || o.status !== 'completed' || o.completed_counterparty !== me) continue;
		const key = `${o.account}\u0000${o.permlink}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ owner: o.account, permlink: o.permlink, order: o, state: 'completed' });
	}
	const inProgress: TakenTrade[] = [];
	for (const st of states.values()) {
		if (st.orderOwner === me || st.orderOwner === '') continue;
		if (st.receiptFromMe !== true && st.receiptFromPeer !== true) continue;
		const key = `${st.orderOwner}\u0000${st.orderPermlink}`;
		if (seen.has(key)) continue;
		seen.add(key);
		inProgress.push({
			owner: st.orderOwner,
			permlink: st.orderPermlink,
			order: null,
			state: 'paid'
		});
	}
	// In progress first: those still want something done.
	return [...inProgress, ...out];
}
