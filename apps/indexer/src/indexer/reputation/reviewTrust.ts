/**
 * Morphit indexer — review trust weights (v1.24.10, ADR-0055 M1 + M2).
 *
 * People who run other no-KYC markets asked us, in December 2026, what stops
 * one person from making a handful of accounts that trade with each other and
 * review each other five stars. The pairwise detectors (Signals A–E) catch two
 * accounts swapping reviews, or one account aiming most of its reviews at one
 * trader — but a small RING (say six accounts that each trade with the other
 * five) stays under every one of them. These two factors close that gap
 * without asking anyone for anything, and without a new screen:
 *
 *   M1 — RING FACTOR. For a review by R of S: how many of R's trading
 *   partners are neither S nor one of S's own partners ("outside partners").
 *   In a closed ring everyone R trades with is also S's partner, so the count
 *   is 0 and the review counts for a tenth (RING_FACTOR_FLOOR); each outside
 *   partner adds RING_FACTOR_STEP, full weight at RING_OUTSIDE_FULL outside
 *   partners (0.1, 0.4, 0.7, 1). An honest reviewer who trades in the
 *   wider market has plenty; a newcomer gets there as soon as they trade with
 *   a few other people (the weight is worked out again as they do).
 *
 *   M2 — MATURITY FACTOR. A review weighs half while the reviewer's account is
 *   brand new, rising to full weight at MATURITY_FULL_DAYS. Farming a
 *   reputation becomes a month-long project instead of a weekend script. An
 *   account created before this indexer started watching the chain (every
 *   Steem-era and older Blurt account) is mature.
 *
 *   RISE CAP (M2, applied in score.ts) — a composite score can rise at most
 *   SCORE_RISE_CAP points above what it was SCORE_RISE_WINDOW_DAYS ago.
 *
 * "Partners" are everyone a trader completed a fee-paid trade with (an order
 * completed naming the other; a free first-buy waiver does not count, as for
 * the trade count) or exchanged an order-bound review with. Pairs flagged by
 * Signal A (related_accounts) or Signal B (suspicious_reciprocity) are left
 * out. The same pass counts each trader's partners and INDEPENDENT partners
 * (partners who also trade with someone outside this trader's circle), which
 * the profile and the chat show as "Traded with N different people".
 *
 * Display only, like feedback.review_weight: no consensus rule reads these.
 * They are a function of the chain-derived rows (feedback, orders, accounts)
 * and the clock, worked out again every TRUST_PASS_INTERVAL_MS, so two
 * instances agree to within one pass. A new review gets its own as it is
 * recorded (workOutPairTrust). NULL factors (not worked out yet) weigh 1,
 * exactly as before v1.24.10.
 */
import type { Database } from '$db/pool';
import type { Queryable } from '$indexer/signalVerdicts';

/** Outside partners at which a review counts in full (M1). */
export const RING_OUTSIDE_FULL = 3;
/** What a review weighs when its reviewer has no outside partner (M1). */
export const RING_FACTOR_FLOOR = 0.1;
/** What each outside partner adds (M1): 0.1, 0.4, 0.7, 1. */
export const RING_FACTOR_STEP = (1 - RING_FACTOR_FLOOR) / RING_OUTSIDE_FULL;
/** Days at which a reviewer's account counts as mature (M2). */
export const MATURITY_FULL_DAYS = 30;
/** What a brand-new account's review weighs (M2). */
export const MATURITY_FLOOR = 0.5;
/** How often the factors are worked out again. */
export const TRUST_PASS_INTERVAL_MS = 10 * 60_000;
/** Rise cap (M2): a score rises at most this many points … */
export const SCORE_RISE_CAP = 1;
/** … above what it was this many days ago. */
export const SCORE_RISE_WINDOW_DAYS = 30;

/** M1: the weight factor for a review whose reviewer has `outside` outside
 *  partners. 0 → 0.1, 1 → 0.4, 2 → 0.7, 3 or more → 1. */
export function ringFactor(outside: number): number {
	const n = Number.isFinite(outside) && outside > 0 ? Math.floor(outside) : 0;
	return Math.min(1, Math.round((RING_FACTOR_FLOOR + RING_FACTOR_STEP * n) * 1000) / 1000);
}

/** M2: the weight factor for a review whose reviewer's account is `ageDays`
 *  old (null: created before this indexer watched the chain → mature). */
export function maturityFactor(ageDays: number | null): number {
	if (ageDays === null || !Number.isFinite(ageDays)) return 1;
	const frac = Math.min(1, Math.max(0, ageDays) / MATURITY_FULL_DAYS);
	return MATURITY_FLOOR + (1 - MATURITY_FLOOR) * frac;
}

/** SQL for the two factors as a review's multiplier (NULL → 1), DOUBLE
 *  PRECISION. Every aggregate that weighs reviews multiplies by this. */
export function trustFactorSql(alias: string): string {
	return `(COALESCE(${alias}.ring_factor, 1) * COALESCE(${alias}.maturity_factor, 1))::float8`;
}

/** The partner relation the pass builds, one row per direction, as SQL
 *  (exported for the integration test that checks it by hand). */
export const PARTNER_EDGES_SQL = `
	SELECT DISTINCT e.account, e.partner FROM (
	  SELECT o.account AS account, o.completed_counterparty AS partner
	    FROM orders o
	   WHERE o.status = 'completed'
	     AND o.fee_status IN ('verified', 'verified_by_attestation')
	     AND o.fee_method <> 'waived_first_buy'
	     AND o.completed_counterparty IS NOT NULL
	  UNION ALL
	  SELECT o.completed_counterparty, o.account
	    FROM orders o
	   WHERE o.status = 'completed'
	     AND o.fee_status IN ('verified', 'verified_by_attestation')
	     AND o.fee_method <> 'waived_first_buy'
	     AND o.completed_counterparty IS NOT NULL
	  UNION ALL
	  SELECT f.reviewer, f.subject FROM feedback f WHERE f.order_permlink IS NOT NULL
	  UNION ALL
	  SELECT f.subject, f.reviewer FROM feedback f WHERE f.order_permlink IS NOT NULL
	) e
	 WHERE e.account <> e.partner
	   AND NOT EXISTS (
	     SELECT 1 FROM suspicious_reciprocity sr
	      WHERE sr.account_a = LEAST(e.account, e.partner)
	        AND sr.account_b = GREATEST(e.account, e.partner))
	   AND NOT EXISTS (
	     SELECT 1 FROM related_accounts ra
	      WHERE ra.account_a = LEAST(e.account, e.partner)
	        AND ra.account_b = GREATEST(e.account, e.partner))`;

/** The factors of the pairs in a `pairs` relation, from the partner relation
 *  `trust_p`, stored where they changed. `$1` is the time they are for. */
const STORE_FACTORS_SQL = `
			 outside AS (
			   SELECT pr.reviewer, pr.subject,
			          (SELECT COUNT(*) FROM trust_p rp
			            WHERE rp.account = pr.reviewer
			              AND rp.partner <> pr.subject
			              AND NOT EXISTS (
			                SELECT 1 FROM trust_p sp
			                 WHERE sp.account = pr.subject AND sp.partner = rp.partner))::int AS n,
			          EXTRACT(EPOCH FROM ($1::timestamptz - a.created_block_time))::float8 / 86400.0 AS age_days
			     FROM pairs pr
			     LEFT JOIN accounts a ON a.name = pr.reviewer
			 ),
			 factors AS (
			   SELECT reviewer, subject, n,
			          LEAST(1.0, ROUND((${RING_FACTOR_FLOOR} + ${RING_FACTOR_STEP} * n)::numeric, 3)::float8) AS ring,
			          -- Three decimals: the factor creeps with the clock, and a
			          -- change below that is not worth rewriting the row for.
			          ROUND((CASE WHEN age_days IS NULL THEN 1.0
			                      ELSE ${MATURITY_FLOOR} + ${1 - MATURITY_FLOOR}
			                           * LEAST(1.0, GREATEST(0.0, age_days) / ${MATURITY_FULL_DAYS}.0)
			                 END)::numeric, 3)::float8 AS maturity
			     FROM outside
			 )
			 UPDATE feedback f
			    SET outside_partners = x.n,
			        ring_factor = x.ring,
			        maturity_factor = x.maturity,
			        trust_computed_at = $1
			   FROM factors x
			  WHERE f.reviewer = x.reviewer AND f.subject = x.subject
			    AND f.order_permlink IS NOT NULL
			    AND (f.outside_partners IS DISTINCT FROM x.n
			         OR f.ring_factor IS DISTINCT FROM x.ring
			         OR f.maturity_factor IS DISTINCT FROM x.maturity)`;

export interface TrustPassResult {
	/** Reviews whose factors changed. */
	readonly reviews: number;
	/** Traders with a partner count. */
	readonly traders: number;
}

/**
 * Work the factors out again for every order-bound review, and the partner
 * counts for every trader. One transaction; the partner relation lives in a
 * temporary table for the duration.
 */
export async function recomputeReviewTrust(
	db: Pick<Database, 'withTx'>,
	nowMs: number = Date.now()
): Promise<TrustPassResult> {
	const now = new Date(nowMs);
	return db.withTx(async (c) => {
		await c.query(`CREATE TEMP TABLE trust_p ON COMMIT DROP AS ${PARTNER_EDGES_SQL}`);
		await c.query(`CREATE INDEX ON trust_p (account, partner)`);
		await c.query(`ANALYZE trust_p`);

		const upd = await c.query(
			`WITH pairs AS (
			   SELECT DISTINCT f.reviewer, f.subject
			     FROM feedback f
			    WHERE f.order_permlink IS NOT NULL AND f.reviewer <> f.subject
			 ),${STORE_FACTORS_SQL}`,
			[now]
		);

		const tp = await c.query(
			`INSERT INTO trader_partners (account, partners, independent_partners, computed_at)
			 SELECT s.account,
			        COUNT(*)::int,
			        (COUNT(*) FILTER (WHERE EXISTS (
			           SELECT 1 FROM trust_p pp
			            WHERE pp.account = s.partner
			              AND pp.partner <> s.account
			              AND NOT EXISTS (
			                SELECT 1 FROM trust_p sp
			                 WHERE sp.account = s.account AND sp.partner = pp.partner))))::int,
			        $1
			   FROM trust_p s
			  GROUP BY s.account
			 ON CONFLICT (account) DO UPDATE
			    SET partners = EXCLUDED.partners,
			        independent_partners = EXCLUDED.independent_partners,
			        computed_at = EXCLUDED.computed_at`,
			[now]
		);
		await c.query(`DELETE FROM trader_partners WHERE computed_at < $1`, [now]);
		return { reviews: upd.rowCount ?? 0, traders: tp.rowCount ?? 0 };
	});
}

/**
 * The same factors for ONE pair, as its review is recorded (v1.24.16).
 *
 * A review whose factors are not worked out yet weighs 1, so until the next
 * pass a newcomer's review counted in full: on 2026-12-28 a trader's score
 * went 3.37 → 3.64 when his review came in and fell to 3.41 minutes later,
 * with nothing in between but the pass. Now it weighs what it should from its
 * own block on. The other pairs it touches (a new partner for both) wait for
 * the pass, as before: those steps are small.
 */
export async function workOutPairTrust(
	db: Queryable,
	reviewer: string,
	subject: string,
	at: Date
): Promise<void> {
	if (reviewer === subject) return;
	await db.query(
		`WITH trust_p AS MATERIALIZED (
		   SELECT p.account, p.partner FROM (${PARTNER_EDGES_SQL}) p
		    WHERE p.account IN ($2, $3)
		 ),
		 pairs AS (SELECT $2::text AS reviewer, $3::text AS subject),${STORE_FACTORS_SQL}`,
		[at, reviewer, subject]
	);
}
