/**
 * Finished trades that still wait for a review (v1.24.14).
 *
 * Reviews are what trust on Morphit is made of, and nothing reminded anyone to
 * leave one: a member who closed the page once the BLURT had arrived never
 * heard of it again (2026-12-25). This module says which trades are done, for
 * whom, and whether that person has rated the other side; the reminder job
 * (reviewReminders.ts) and GET /v1/accounts/:account/reviews-due read it.
 *
 * A TRADE IS DONE, as far as the chain shows, when one of these holds for an
 * order and the two people who traded on it:
 *   - its owner completed it naming the other;
 *   - it is an order for BLURT and the BLURT moved the way the order says
 *     (seller to buyer, at least 50 in one transfer, after the order was
 *     posted) between two people who wrote to each other about that order;
 *   - one of them sent a review of the other citing it. A review the indexers
 *     refused only because the trade was not proven yet counts here too — but
 *     never one from someone the reviewed person never wrote to about that
 *     order, or a stranger could have them "reminded" of a trade that never
 *     was.
 *
 * NOT DONE FOR THE ONE WHO WAITS FOR BLURT (v1.24.19). On 2026-12-30 a seller
 * rated the buyer without having sent him the BLURT, and the buyer was told "your
 * BLURT trade is done, rate him". The sender's own review says nothing about
 * whether his BLURT arrived: while the chain shows no such transfer, and the one
 * waiting for it neither completed his order naming him nor rated him (a seller
 * completing his own order says no more than his review does),
 * `awaiting_blurt` is true and nobody is asked to rate.
 *
 * RATED means a review was SENT, whatever became of it: nobody is ever asked
 * twice (the app sends a refused one in again by itself).
 *
 * Read-only, over public chain data, and not a consensus input: nothing here
 * decides whether a review counts.
 */
import type { ChatGateDb } from '$indexer/chatGates';

/** Trades older than this are left in peace. */
export const REVIEW_DUE_WINDOW_MS = 14 * 24 * 60 * 60_000;

/** One trade, from the side of `account`. */
export interface ReviewDueRow {
	readonly account: string;
	readonly peer: string;
	readonly order_owner: string;
	readonly order_permlink: string;
	readonly order_status: string;
	readonly side: string;
	readonly asset: string;
	readonly completed_counterparty: string | null;
	/** When the first sign that the trade is done was stamped. */
	readonly done_at: Date;
	/** `account` sent a review of `peer` citing the order. */
	readonly reviewed: boolean;
	/** …and `peer` one of `account`. */
	readonly peer_reviewed: boolean;
	/** BLURT `peer` sent `account` for it (one transfer), or null. */
	readonly blurt_in: string | null;
	/** The order is for BLURT and none has reached the one who buys it. */
	readonly awaiting_blurt: boolean;
}

/** `x` sent a review of `y` citing `p` (ops_feedback_status_idx: its literal
 *  and expressions, character for character). */
const sentReview = (x: string, y: string, p: string): string => `EXISTS (
	  SELECT 1 FROM ops WHERE signer = ${x}
	    AND op_id = 'morphit_feedback_v1'
	    AND payload->>'subject' = ${y}
	    AND COALESCE(payload->>'order_permlink', '') = ${p})`;

/** `x` wrote to `y` about order `p`. */
const wroteAbout = (x: string, y: string, p: string): string => `EXISTS (
	  SELECT 1 FROM chat_messages m
	   WHERE m.order_permlink = ${p} AND m.sender = ${x} AND m.recipient = ${y})`;

/** The BLURT transfers of the two evidence tables that settle an order for
 *  BLURT, as (owner, permlink, partner, at, blurt_to, amount). One transfer
 *  settles one order: the one they were writing about when it was sent. */
const blurtLegs = `
	SELECT DISTINCT ON (t.sender, t.recipient, t.block_time, t.amount_blurt)
	       o.account AS owner, o.permlink,
	       CASE WHEN o.side = 'buy' THEN t.sender ELSE t.recipient END AS partner,
	       t.block_time AS at, t.recipient AS blurt_to, t.amount_blurt AS amount
	  FROM (SELECT sender, recipient, block_time, amount_blurt FROM waiver_trade_transfers
	         WHERE block_time > $1
	        UNION
	        SELECT sender, recipient, block_time, amount_blurt FROM trade_transfers
	         WHERE block_time > $1) t
	  JOIN orders o
	    ON o.account = CASE WHEN o.side = 'buy' THEN t.recipient ELSE t.sender END
	   AND o.asset = 'BLURT'
	   AND o.created_at <= t.block_time
	 WHERE ($2::text IS NULL OR $2 IN (t.sender, t.recipient))
	   AND ${wroteAbout('t.sender', 't.recipient', 'o.permlink')}
	   AND ${wroteAbout('t.recipient', 't.sender', 'o.permlink')}
	 ORDER BY t.sender, t.recipient, t.block_time, t.amount_blurt,
	       (SELECT MAX(m.created_at) FROM chat_messages m
	         WHERE m.order_permlink = o.permlink AND m.created_at <= t.block_time
	           AND ((m.sender = t.sender AND m.recipient = t.recipient)
	             OR (m.sender = t.recipient AND m.recipient = t.sender))) DESC NULLS LAST,
	       o.permlink`;

/**
 * $1: only what was stamped after this. $2: one account, or NULL for all.
 * One row per trade and side; the caller filters.
 */
export const REVIEWS_DUE_SQL = `
WITH legs AS (${blurtLegs}),
signs AS (
	SELECT owner, permlink, partner, at FROM legs
	UNION ALL
	SELECT o.account, o.permlink, o.completed_counterparty,
	       COALESCE(o.counterparty_named_at, o.completed_at)
	  FROM orders o
	 WHERE o.status = 'completed' AND o.completed_counterparty IS NOT NULL
	   AND COALESCE(o.counterparty_named_at, o.completed_at) > $1
	   AND ($2::text IS NULL OR $2 IN (o.account, o.completed_counterparty))
	UNION ALL
	SELECT o.account, o.permlink,
	       CASE WHEN o.account = f.signer THEN f.payload->>'subject' ELSE f.signer END,
	       f.block_time
	  FROM ops f
	  JOIN orders o
	    ON o.permlink = f.payload->>'order_permlink'
	   AND o.account IN (f.signer, f.payload->>'subject')
	 WHERE f.op_id = 'morphit_feedback_v1' AND f.block_time > $1
	   AND f.signer <> f.payload->>'subject'
	   AND ($2::text IS NULL OR $2 IN (f.signer, f.payload->>'subject'))
	   AND (f.status = 'applied'
	        OR (f.reject_reason IN ('order_permlink_not_found_or_unverified', 'no_verified_counterparty')
	            AND ${wroteAbout("(f.payload->>'subject')", 'f.signer', 'o.permlink')}))
),
trades AS (
	SELECT owner, permlink, partner, MIN(at) AS done_at
	  FROM signs WHERE partner IS NOT NULL AND partner <> owner
	 GROUP BY owner, permlink, partner
),
sides AS (
	SELECT t.owner AS account, t.partner AS peer, t.* FROM trades t
	UNION ALL
	SELECT t.partner, t.owner, t.* FROM trades t
)
SELECT s.account, s.peer, s.owner AS order_owner, s.permlink AS order_permlink,
       o.status AS order_status, o.side, o.asset, o.completed_counterparty, s.done_at,
       ${sentReview('s.account', 's.peer', 's.permlink')} AS reviewed,
       ${sentReview('s.peer', 's.account', 's.permlink')} AS peer_reviewed,
       (SELECT MAX(l.amount)::text FROM legs l
         WHERE l.owner = s.owner AND l.permlink = s.permlink AND l.partner = s.partner
           AND l.blurt_to = s.account) AS blurt_in,
       (o.asset = 'BLURT'
         AND NOT (o.side = 'buy' AND o.completed_counterparty IS NOT DISTINCT FROM s.partner)
         AND NOT EXISTS (SELECT 1 FROM legs l
                          WHERE l.owner = s.owner AND l.permlink = s.permlink AND l.partner = s.partner)
         AND CASE WHEN o.side = 'buy'
                  THEN NOT ${sentReview('s.owner', 's.partner', 's.permlink')}
                  ELSE NOT ${sentReview('s.partner', 's.owner', 's.permlink')} END) AS awaiting_blurt
  FROM sides s
  JOIN orders o ON o.account = s.owner AND o.permlink = s.permlink
 WHERE ($2::text IS NULL OR s.account = $2)
   AND NOT EXISTS (
         SELECT 1 FROM blocks b
          WHERE b.state = 'blocked'
            AND ((b.blocker = s.account AND b.blocked = s.peer)
              OR (b.blocker = s.peer AND b.blocked = s.account)))
   AND NOT EXISTS (
         SELECT 1 FROM suspicious_reciprocity sr
          WHERE sr.account_a = LEAST(s.account, s.peer)
            AND sr.account_b = GREATEST(s.account, s.peer))
 ORDER BY s.done_at DESC, s.account
 LIMIT $3`;

/** The finished trades of `account` (null: of everyone), newest first. */
export async function finishedTrades(
	db: ChatGateDb,
	args: { readonly account: string | null; readonly since: Date; readonly limit: number }
): Promise<ReviewDueRow[]> {
	const r = await db.query<{ [K in keyof ReviewDueRow]: ReviewDueRow[K] }>(REVIEWS_DUE_SQL, [
		args.since,
		args.account,
		args.limit
	]);
	return r.rows;
}
