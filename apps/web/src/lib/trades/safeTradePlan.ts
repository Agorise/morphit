/**
 * A plan for your first trade with someone (v1.24.11, ADR-0055 M4). Pure.
 *
 * Traders asked how Morphit protects them from a scammer it cannot hold
 * money for. Experienced traders follow a few habits; the chat now says them
 * the first time two people trade, in plain words:
 *
 *  - who usually sends first: the one with the SHORTER record (a record of
 *    RECORD_LEAD trades or more longer is the one that has more to lose). A
 *    record whose score is under STANDS_UP_SCORE counts as none.
 *  - a trade worth SPLIT_FROM_USD or more: a small first part, then the rest;
 *  - the other side is new (fewer than NEW_TRADER_TRADES trades);
 *  - Morphit holds no escrow: each payment goes straight to the other side.
 */

/** Trades one record must lead by for "the other usually sends first". */
export const RECORD_LEAD = 3;
/** Fewer trades than this: "new on Morphit". */
export const NEW_TRADER_TRADES = 3;
/** A trade worth this much (USD) or more: suggest splitting it. */
export const SPLIT_FROM_USD = 100;
/** A score under this does not stand up: the record counts as none. */
export const STANDS_UP_SCORE = 3.5;

export interface SafeTradeInput {
	/** No earlier trade between the two (null: not known yet). */
	readonly firstTrade: boolean | null;
	readonly myTrades: number;
	readonly myScore: number | null;
	readonly peerTrades: number;
	readonly peerScore: number | null;
	/** What the trade can be worth in USD (the order's maximum), or null. */
	readonly orderUsd: number | null;
}

export interface SafeTradePlan {
	/** Who usually sends first, or null: agree it in the chat. */
	readonly firstSender: 'me' | 'peer' | null;
	readonly split: boolean;
	readonly peerNew: boolean;
}

/** A score that stands up: none yet (no reviews), or at least 3.5. */
export function standsUp(score: number | null): boolean {
	return score === null || score >= STANDS_UP_SCORE;
}

function record(trades: number, score: number | null): number {
	return standsUp(score) && Number.isFinite(trades) && trades > 0 ? trades : 0;
}

/** Who usually goes first by the two records, or null: about the same. */
export function shorterRecord(
	mine: { readonly trades: number; readonly score: number | null },
	theirs: { readonly trades: number; readonly score: number | null }
): 'me' | 'peer' | null {
	const a = record(mine.trades, mine.score);
	const b = record(theirs.trades, theirs.score);
	return a - b >= RECORD_LEAD ? 'peer' : b - a >= RECORD_LEAD ? 'me' : null;
}

/** The plan, or null when it is not a first trade (or not known yet). */
export function planSafeTrade(i: SafeTradeInput): SafeTradePlan | null {
	if (i.firstTrade !== true) return null;
	const firstSender = shorterRecord(
		{ trades: i.myTrades, score: i.myScore },
		{ trades: i.peerTrades, score: i.peerScore }
	);
	return {
		firstSender,
		split: i.orderUsd !== null && Number.isFinite(i.orderUsd) && i.orderUsd >= SPLIT_FROM_USD,
		peerNew: i.peerTrades < NEW_TRADER_TRADES
	};
}
