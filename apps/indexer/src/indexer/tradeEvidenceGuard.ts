/**
 * Morphit indexer — no silent gap in the trade-transfer evidence (v1.24.12).
 *
 * From CONSENSUS_V4_ACTIVATION_TIME a partner name and a review may be
 * admitted by a BLURT transfer between the two (tradeTransfers.ts,
 * chatGates.ts hasProvenCounterparty). Only this version records those
 * transfers, as it applies each block. A node that applied blocks stamped at or
 * after the activation time WITHOUT recording them — it upgraded late, or was
 * rolled back to an older version for a while, or restored a snapshot older
 * than schema v78 that already reaches past the activation time — would then
 * refuse, for good, partner names and reviews every other node accepts.
 * Nothing else would show it.
 *
 * So `indexer_state.trade_evidence_through_block` follows `last_applied_block`
 * while this version applies blocks (poller markApplied), and at start, before
 * any block is applied:
 *   - in step: nothing to do;
 *   - NULL or behind: some blocks were applied without recording. If the last
 *     of them is older than the activation time, none of them could hold
 *     evidence: the marker is set and the node goes on. Otherwise the node
 *     stops, saying how to get those blocks re-read by this version.
 * Judged by the chain's block time, never this machine's clock. The same shape
 * as waiverEvidenceGuard.ts (v1.21.17) and repeatTradesGuard.ts (v1.23.5).
 */
import { CONSENSUS_V4_ACTIVATION_TIME } from '$indexer/consensusActivation';

export class TradeEvidenceGapError extends Error {
	constructor(fromBlock: number | null, lastApplied: number) {
		super(
			`blocks ${fromBlock === null ? 'up to' : `${fromBlock} to`} ${lastApplied} were applied by a Morphit ` +
				`version older than v1.24.12, and some of them are stamped at or after ` +
				`${CONSENSUS_V4_ACTIVATION_TIME}. Those versions do not record the BLURT transfers that prove a ` +
				`trade, so this node would refuse partner names and reviews every other node accepts: it does not ` +
				`start. Two ways on, on this server: ` +
				`(1) \`sudo morphit-ops fast-sync\` — this helps only if the newest snapshot was made by Morphit ` +
				`v1.24.12 or later; fast-sync shows which version made it before it changes anything. ` +
				`(2) Rebuild the indexer's database from the chain (OPERATIONS.md \u00a746, "The reset"): ` +
				`slow, but it always works, because this version records the evidence as it replays.`
		);
		this.name = 'TradeEvidenceGapError';
	}
}

/** The one method used (pg Pool, Database, a test stub). */
interface Db {
	query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** 'ok' (in step), 'set' (the marker was filled in), or throws
 *  TradeEvidenceGapError. `blockTime` reads a block's time from the chain
 *  (throws when it cannot: the caller tries again). */
export async function checkTradeEvidence(
	db: Db,
	blockTime: (n: number) => Promise<Date>
): Promise<'ok' | 'set'> {
	const r = await db.query(
		`SELECT last_applied_block::text AS last, trade_evidence_through_block::text AS through
		   FROM indexer_state WHERE id = 1`
	);
	const row = r.rows[0] as { last: string; through: string | null } | undefined;
	if (row === undefined) return 'ok';
	const last = Number(row.last);
	const through = row.through === null ? null : Number(row.through);
	if (through !== null && through >= last) return 'ok';
	if (last > 0) {
		const t = await blockTime(last);
		if (t.getTime() >= Date.parse(CONSENSUS_V4_ACTIVATION_TIME)) {
			throw new TradeEvidenceGapError(through === null ? null : through + 1, last);
		}
	}
	await db.query(
		`UPDATE indexer_state SET trade_evidence_through_block = last_applied_block WHERE id = 1`
	);
	return 'set';
}
