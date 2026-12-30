/**
 * An order leaves the public orderbook while its owner trades on it (v1.24.18).
 *
 * On 2026-12-29 both sides of a trade had paid, and the order stood in the
 * orderbook, "Live", until its owner's app was open to complete it: anyone
 * could write to him about an order that was gone. Only the owner can sign his
 * order off the book, so his app does it at the one moment he is surely there:
 * as he posts his own receipt ("I sent mine"). He can put it back in My orders.
 *
 * Also here: the short memory that covers the indexer's lag after either (the
 * mirror of recentCompletes.ts).
 */
import type { OrderRecord } from '@morphit/indexer-client';
import { safeSession } from '$lib/utils/safeStorage';
import { isOrderLive } from './orderExpiry';

/** A receipt older than this does not take an order off the book: an order the
 *  owner left up after a trade of last week stays up. */
export const RECEIPT_FRESH_MS = 24 * 60 * 60 * 1000;

type OrderFacts = Pick<OrderRecord, 'status' | 'expires_at' | 'in_trade' | 'in_trade_at'>;

/** On the public orderbook as far as its owner goes (live, not in a trade). */
export function isOnTheBook(o: OrderFacts, nowMs: number): boolean {
	return isOrderLive(o, nowMs) && o.in_trade !== true;
}

/** May the owner's app take his order off the book? `receiptAt`: when he posted
 *  his newest receipt about this order (epoch ms), or null. */
export function takesOffTheBook(
	order: OrderFacts,
	receiptAt: number | null,
	nowMs: number
): boolean {
	// An indexer that does not know the mark does not send the field.
	if (order.in_trade !== false || !isOrderLive(order, nowMs)) return false;
	if (receiptAt === null || nowMs - receiptAt > RECEIPT_FRESH_MS) return false;
	// He put it back after that receipt: only a newer one takes it off again.
	const changed = order.in_trade_at !== undefined ? Date.parse(order.in_trade_at) : NaN;
	return !(changed >= receiptAt);
}

const KEY = 'morphit.recent_in_trade_v1';
/** Longer than the indexer's lag of about a minute. */
const TTL_MS = 3 * 60 * 1000;

interface Entry {
	readonly permlink: string;
	readonly inTrade: boolean;
	readonly at: number;
}

function readEntries(): Entry[] {
	try {
		const parsed: unknown = JSON.parse(safeSession.get(KEY) ?? '[]');
		if (!Array.isArray(parsed)) return [];
		const now = Date.now();
		return parsed.filter(
			(e): e is Entry =>
				typeof e === 'object' &&
				e !== null &&
				typeof (e as Entry).permlink === 'string' &&
				typeof (e as Entry).inTrade === 'boolean' &&
				typeof (e as Entry).at === 'number' &&
				now - (e as Entry).at < TTL_MS
		);
	} catch {
		return [];
	}
}

/** His own order `permlink` just left the book, or came back (broadcast sent). */
export function recordInTrade(permlink: string, inTrade: boolean): void {
	const kept = readEntries().filter((e) => e.permlink !== permlink);
	kept.push({ permlink, inTrade, at: Date.now() });
	safeSession.set(KEY, JSON.stringify(kept));
}

/** His own order as it is after what he just did, before the indexer says so. */
export function withRecentInTrade<T extends { permlink: string }>(order: T): T {
	const e = readEntries().find((x) => x.permlink === order.permlink);
	return e === undefined
		? order
		: { ...order, in_trade: e.inTrade, in_trade_at: new Date(e.at).toISOString() };
}

/** …for each of his orders. */
export function applyRecentInTrade<T extends { permlink: string }>(orders: readonly T[]): T[] {
	return orders.map(withRecentInTrade);
}
