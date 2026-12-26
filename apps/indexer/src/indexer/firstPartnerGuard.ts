/**
 * Morphit indexer — no silent gap in the first-partner rule (v1.24.15).
 *
 * From CONSENSUS_V5_ACTIVATION_TIME a review may cite a newcomer's free first
 * order that its owner has not completed, when the reviewed pair is the owner
 * and the first partner who paid him (reviewCitation.ts, FIRST PARTNER). A node
 * that applied blocks stamped at or after that time with an older version (it
 * upgraded late, or was rolled back for a while, or restored a snapshot made by
 * an older version past that time) refused reviews every other node accepted,
 * for good. Nothing else would show it.
 *
 * So `indexer_state.first_partner_through_block` follows `last_applied_block`
 * while this version applies blocks (poller markApplied), and at start, before
 * any block is applied:
 *   - in step: nothing to do;
 *   - NULL or behind: some blocks were applied by another version. If the last
 *     of them is older than the activation time, the rule said nothing about
 *     them: the marker is set and the node goes on. Otherwise the node stops,
 *     saying how to get those blocks applied again by this version.
 * Judged by the chain's block time, never this machine's clock. The same shape
 * as waiverEvidenceGuard.ts, repeatTradesGuard.ts and tradeEvidenceGuard.ts.
 */
import { CONSENSUS_V5_ACTIVATION_TIME } from '$indexer/consensusActivation';

export class FirstPartnerGapError extends Error {
	constructor(fromBlock: number | null, lastApplied: number) {
		super(
			`blocks ${fromBlock === null ? 'up to' : `${fromBlock} to`} ${lastApplied} were applied by a Morphit ` +
				`version older than v1.24.15, and some of them are stamped at or after ` +
				`${CONSENSUS_V5_ACTIVATION_TIME}. Those versions refuse some reviews of a newcomer's first trade that ` +
				`every other node accepts, so this node's reputations would differ from theirs: it does not ` +
				`start. Two ways on, on this server: ` +
				`(1) \`sudo morphit-ops fast-sync\` — this helps only if the newest snapshot was made by Morphit ` +
				`v1.24.15 or later; fast-sync shows which version made it before it changes anything. ` +
				`(2) Rebuild the indexer's database from the chain (OPERATIONS.md \u00a746, "The reset"): ` +
				`slow, but it always works, because this version judges the reviews as it replays.`
		);
		this.name = 'FirstPartnerGapError';
	}
}

/** The one method used (pg Pool, Database, a test stub). */
interface Db {
	query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** 'ok' (in step), 'set' (the marker was filled in), or throws
 *  FirstPartnerGapError. `blockTime` reads a block's time from the chain
 *  (throws when it cannot: the caller tries again). */
export async function checkFirstPartnerRule(
	db: Db,
	blockTime: (n: number) => Promise<Date>
): Promise<'ok' | 'set'> {
	const r = await db.query(
		`SELECT last_applied_block::text AS last, first_partner_through_block::text AS through
		   FROM indexer_state WHERE id = 1`
	);
	const row = r.rows[0] as { last: string; through: string | null } | undefined;
	if (row === undefined) return 'ok';
	const last = Number(row.last);
	const through = row.through === null ? null : Number(row.through);
	if (through !== null && through >= last) return 'ok';
	if (last > 0) {
		const t = await blockTime(last);
		if (t.getTime() >= Date.parse(CONSENSUS_V5_ACTIVATION_TIME)) {
			throw new FirstPartnerGapError(through === null ? null : through + 1, last);
		}
	}
	await db.query(
		`UPDATE indexer_state SET first_partner_through_block = last_applied_block WHERE id = 1`
	);
	return 'set';
}
