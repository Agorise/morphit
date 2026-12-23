/**
 * Morphit indexer — when the stricter consensus rules take effect.
 *
 * Every indexer must reach the same verdict on the same op. A fix that only
 * removes nondeterminism (a wall-clock read, a node-local price) applies to
 * every block, history included: before it, nodes already disagreed. A rule
 * that REJECTS something the old code accepted applies only to ops in blocks
 * whose TIMESTAMP is at or after CONSENSUS_V2_ACTIVATION_TIME, so history keeps
 * the verdicts every node already recorded.
 *
 * The block timestamp is chain data: the live poller, a backfill, a fast-sync
 * replay and every re-check job read the same value for the same block, so
 * they all apply the same rule. Never compare against the wall clock, and never
 * against a block number (the height at a given date cannot be known ahead).
 *
 * Every indexer must run a release that knows this time before the chain
 * reaches it; the release notes announce it.
 *
 * The one place this time is defined. Every rule gated on it calls
 * consensusV2Active with the block's own timestamp.
 */
export const CONSENSUS_V2_ACTIVATION_TIME = '2026-11-01T00:00:00Z';

const ACTIVATION_MS = Date.parse(CONSENSUS_V2_ACTIVATION_TIME);

/** True when ops in a block with timestamp `blockTime` are judged by the
 *  stricter rules. An unreadable time is never taken as activated. */
export function consensusV2Active(blockTime: Date): boolean {
	const t = blockTime.getTime();
	return Number.isFinite(t) && t >= ACTIVATION_MS;
}

/**
 * v1.23.5: when the anti-ring check of the review and trade-credit gates
 * (signalVerdicts.reciprocityEverHeld) starts ignoring PROVEN repeat trades
 * (reputation/repeatTrades.ts). It ACCEPTS reviews and partner names the old
 * rule refused, so it too applies only to ops in blocks stamped at or after
 * this time — a trade counts as proven there only when both its reviews are
 * stamped from then on (provenTradeSql's `since`) — and every indexer must
 * run v1.23.5 or later before the chain reaches it (the release notes
 * announce it). Same rules as above: compare block timestamps only.
 */
export const CONSENSUS_V3_ACTIVATION_TIME = '2026-11-22T00:00:00Z';

/**
 * v1.24.12: when a BLURT transfer between the two parties of an order starts
 * to count as proof that they traded (tradeTransfers.ts, chatGates.ts
 * hasProvenCounterparty), beside the two-way conversation: a quick trade with
 * a short chat (two messages, a few minutes) can name its partner and earn its
 * reviews. It ACCEPTS partner names and reviews the old rule refused, so it
 * applies only to ops in blocks stamped at or after this time, and only
 * transfers stamped from then on are recorded. Every indexer must run v1.24.12
 * or later before the chain reaches it (the release notes announce it;
 * tradeEvidenceGuard.ts stops a node that applied later blocks without it).
 * Same rules as above: compare block timestamps only.
 */
export const CONSENSUS_V4_ACTIVATION_TIME = '2027-01-05T00:00:00Z';

const V4_MS = Date.parse(CONSENSUS_V4_ACTIVATION_TIME);

/** True when ops in a block with timestamp `blockTime` may be admitted by a
 *  BLURT transfer between the parties. An unreadable time is never activated. */
export function consensusV4Active(blockTime: Date): boolean {
	const t = blockTime.getTime();
	return Number.isFinite(t) && t >= V4_MS;
}
