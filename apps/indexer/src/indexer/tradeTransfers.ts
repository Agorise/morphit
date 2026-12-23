/**
 * Morphit indexer — the BLURT transfers that can prove a trade (schema v78,
 * v1.24.12).
 *
 * WHY. A partner named on a completed order, and a review, need proof that
 * the two people really dealt with each other: a two-way conversation on chain
 * (at least two messages each way, at least 15 minutes from first to last,
 * chatGates.ts). A quick, honest trade fails it: on 2026-12-21 a seller sent a
 * buyer the BLURT of a 1–5 USD order after a short chat (three messages one
 * way, one the other), the buyer completed the order, and neither the
 * partner's name nor the seller's review could count. The BLURT itself had
 * moved between them on chain. From CONSENSUS_V4_ACTIVATION_TIME such a
 * transfer is proof too, when the two also talked about that order
 * (chatGates.ts hasProvenCounterparty).
 *
 * WHAT IS RECORDED. Every transfer of at least TRADE_PROOF_MIN_TRANSFER_BLURT
 * between two different accounts, either of which holds an order posted at or
 * before the transfer's block (any order, any fee method, either direction: a
 * buyer of BLURT receives it, a seller sends it), in a block stamped at or
 * after the activation time. One row per transfer, not one per pair: the proof
 * asks for a transfer AFTER a given order was posted, and the earliest of a
 * pair can predate that order (waiver_trade_transfers keeps the earliest; its
 * rule only records transfers after a waiver order, so for it the earliest
 * is enough).
 *
 * ONLY FROM THE ACTIVATION TIME, so every node holds the same rows: a node
 * replaying the chain from genesis and one that upgraded before the activation
 * time record exactly the same transfers. tradeEvidenceGuard.ts stops a node
 * that applied blocks from that time on without recording them.
 *
 * SAME BLOCK. As for the waiver evidence (waiverTradeTransfers.ts): a pre-pass
 * before the block's ops records the transfers whose party already holds an
 * order, and a post-pass after them (only when an order op applied in the
 * block) adds those of an order posted in this very block. Idempotent: a
 * transfer is one row whichever pass met it first.
 */
import type { ChatGateDb } from '$indexer/chatGates';
import { consensusV4Active } from '$indexer/consensusActivation';
import {
	WAIVER_TRADE_MIN_TRANSFER_BLURT,
	type BlurtTransferLeg
} from '$indexer/waiverTradeTransfers';

/** The smallest transfer that proves a trade: the waiver rule's 50.000 BLURT,
 *  for the same reason (well above what a new account is given for free, so
 *  two free accounts cannot prove a "trade" with gifted BLURT). A consensus
 *  value: a change takes effect only at a new activation time. */
export const TRADE_PROOF_MIN_TRANSFER_BLURT = WAIVER_TRADE_MIN_TRANSFER_BLURT;

const MIN_MILLI = TRADE_PROOF_MIN_TRANSFER_BLURT * 1000;

/** The transfers that can be proof: between two different accounts, at least
 *  the minimum. Pure. */
export function tradeProofCandidates(transfers: readonly BlurtTransferLeg[]): BlurtTransferLeg[] {
	return transfers.filter((t) => t.sender !== t.recipient && t.amountMilli >= MIN_MILLI);
}

/** milliBLURT as an exact decimal string for a NUMERIC(18,3) column. */
function milliToDecimal(milli: number): string {
	return `${Math.floor(milli / 1000)}.${String(milli % 1000).padStart(3, '0')}`;
}

/**
 * Record the proof among the transfers of block `blockNum`: those with a party
 * that holds an order posted at or before `blockTime`. ONE statement (none when
 * nothing qualifies), evaluated against the orders as they stand inside the
 * caller's transaction. Idempotent. Returns the rows added.
 */
export async function recordTradeTransfers(
	client: ChatGateDb,
	args: {
		readonly blockNum: number | string;
		readonly blockTime: Date;
		readonly transfers: readonly BlurtTransferLeg[];
	}
): Promise<number> {
	// Nothing stamped before the activation time (see the file header).
	if (!consensusV4Active(args.blockTime)) return 0;
	const t = tradeProofCandidates(args.transfers);
	if (t.length === 0) return 0;
	const r = await client.query(
		`INSERT INTO trade_transfers
		   (block_num, trx_in_block, op_in_trx, block_time, trx_id, sender, recipient, amount_blurt)
		 SELECT $1::bigint, v.trx_in_block, v.op_in_trx, $2::timestamptz, v.trx_id,
		        v.sender, v.recipient, v.amount
		   FROM unnest($3::int[], $4::int[], $5::text[], $6::text[], $7::text[], $8::numeric[])
		        AS v(trx_in_block, op_in_trx, trx_id, sender, recipient, amount)
		  WHERE EXISTS (SELECT 1 FROM orders o
		                 WHERE o.account IN (v.sender, v.recipient)
		                   AND o.created_at <= $2::timestamptz)
		 ON CONFLICT (block_num, trx_in_block, op_in_trx) DO NOTHING`,
		[
			String(args.blockNum),
			args.blockTime,
			t.map((x) => x.trxInBlock),
			t.map((x) => x.opInTrx),
			t.map((x) => x.trxId),
			t.map((x) => x.sender),
			t.map((x) => x.recipient),
			t.map((x) => milliToDecimal(x.amountMilli))
		]
	);
	return r.rowCount ?? 0;
}
