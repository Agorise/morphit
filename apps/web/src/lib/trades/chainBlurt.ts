/**
 * The BLURT that moved between two accounts on the chain (v1.24.11). Pure.
 *
 * On 2026-12-20 the seller sent the BLURT from his own wallet, outside
 * Morphit, so no Payment Receipt was posted in the chat and the buyer's chat
 * showed nothing. A BLURT trade's settlement is on the chain itself: the chat
 * reads the viewer's own account history (through the indexer, as the wallet
 * does) and finds the transfers between the two since the trade began.
 */
import type { AccountHistoryEntry } from '@morphit/indexer-client';

/** "2000.000 BLURT" → 2000; null for any other asset or shape. */
export function blurtAmountOf(amount: unknown): number | null {
	if (typeof amount !== 'string') return null;
	const m = /^\s*(\d+(?:\.\d+)?)\s+BLURT\s*$/.exec(amount);
	if (m === null) return null;
	const n = Number(m[1]);
	return Number.isFinite(n) && n > 0 ? n : null;
}

/** A chain timestamp ("2026-12-21T16:01:47", UTC without a zone) in ms. */
function chainTimeMs(ts: string): number {
	return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts}Z`);
}

export interface BlurtMoved {
	/** BLURT the peer sent us since the trade began. */
	readonly in: number;
	/** BLURT we sent the peer since then. */
	readonly out: number;
}

/**
 * The BLURT transferred between `me` and `peer` at or after `sinceMs`, from
 * `me`'s account history. Only plain `transfer` ops count (not savings, not
 * power-ups); amounts are summed at BLURT's three decimals.
 */
export function blurtMovedBetween(
	entries: readonly AccountHistoryEntry[],
	me: string,
	peer: string,
	sinceMs: number
): BlurtMoved {
	let inMilli = 0;
	let outMilli = 0;
	const seen = new Set<string>();
	for (const [seq, h] of entries) {
		const [name, op] = h.op;
		if (name !== 'transfer') continue;
		const at = chainTimeMs(h.timestamp);
		if (!Number.isFinite(at) || at < sinceMs) continue;
		const key = `${h.trx_id}:${seq}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const amount = blurtAmountOf(op.amount);
		if (amount === null) continue;
		const milli = Math.round(amount * 1000);
		if (op.from === peer && op.to === me) inMilli += milli;
		else if (op.from === me && op.to === peer) outMilli += milli;
	}
	return { in: inMilli / 1000, out: outMilli / 1000 };
}

/** Does this page of the history go back to `sinceMs`, or to the account's very
 *  first entry? If not, "no BLURT left for him" may only mean "not on it". */
export function historyReaches(entries: readonly AccountHistoryEntry[], sinceMs: number): boolean {
	return entries.some(([seq, h]) => {
		const at = chainTimeMs(h.timestamp);
		return seq === 0 || (Number.isFinite(at) && at < sinceMs);
	});
}
