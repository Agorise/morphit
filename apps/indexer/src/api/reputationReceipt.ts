/**
 * Morphit indexer — /v1/accounts/:account/reputation-receipt
 *
 * The "show your work" endpoint.  Returns the FULL set
 * of inputs that go into the published weighted_rating, so any
 * third party can re-derive the score locally and verify it matches.
 *
 * WHY THIS ENDPOINT EXISTS
 * ────────────────────────
 * Previously, a reader trusted the indexer's weighted_rating output
 * blindly.  Different indexers maintain their own signal tables
 * (suspicious_reciprocity, related_accounts, one_way_pile_on,
 * review_concentration), so two indexers viewing the same chain
 * state could publish slightly-different scores for the same
 * account based on which signals each had detected locally.
 *
 * The receipt endpoint exposes:
 *   1. Every feedback row about the subject (including filtered ones)
 *   2. Each row's exclusion reason if filtered (or null if counted)
 *   3. Each row's age and decay weight at the `as_of` moment
 *   4. The computed weighted_rating + the formula used
 *   5. The decay half-life used
 *
 * A reader can:
 *   - Independently fetch the chain feedback ops for this account
 *   - Apply the documented exclusion rules
 *   - Run `computeWeightedRating()` from
 *     apps/indexer/src/indexer/reputation/decay.ts
 *   - Verify the score matches
 *
 * Without this endpoint, "provable reputation" requires running an
 * indexer.  WITH this endpoint, "provable reputation" requires only
 * the ability to read the chain.
 *
 * AS_OF PARAMETER
 * ───────────────
 * Default: NOW() (current wall clock).
 *
 * Optional: any ISO timestamp.  Used for deterministic comparison
 * (e.g. archival re-verification).  Note: signal-table flags are
 * snapshotted at REQUEST time (we don't time-travel the flags
 * backward to match historic `as_of` queries) — so as_of in the
 * past will use TODAY's flag set against historic feedback ages.
 * This limitation is documented; future enhancement could store
 * signal-table history with detection timestamps.
 *
 * PRIVACY POSTURE
 * ───────────────
 * The receipt for account X reveals which (X, Y) pairs are flagged
 * by the signal tables.  This information is already implicitly
 * visible to anyone viewing X's profile (the flagged feedback
 * doesn't appear in the aggregate).  No new privacy leak.
 *
 * The receipt does NOT reveal flags for pairs (Y, Z) that don't
 * involve X.  Each account's receipt is scoped to its own
 * relationships.
 *
 * HONEST LIMITATIONS
 * ──────────────────
 * - For deterministic verification, both parties must agree on:
 *   (a) the chain feedback ops (immutable on Blurt — OK)
 *   (b) the signal-table state (per-indexer — receipt exposes ours)
 *   (c) the as_of timestamp (caller-controlled — OK)
 *   (d) the decay formula (documented constant — OK)
 * - Two indexers with different signal-table states will produce
 *   different receipts.  Comparing receipts across indexers
 *   surfaces the disagreement explicitly — better than silently
 *   showing different numbers in the headline UI.
 */

import { Hono } from 'hono';
import { z } from 'zod';

import type { Database } from '$db/pool';
import { errorBody, isAccountName } from '$api/shared';
import { baseReviewWeightSql, tradeCountSql } from '$api/reputationJoin';
import { reputationDecayWeight, REPUTATION_DECAY_HALF_LIFE_DAYS } from '$indexer/reputation/decay';
import { computeReputationScoreDetailed } from '$indexer/reputation/score';
import {
	MATURITY_FLOOR,
	MATURITY_FULL_DAYS,
	RING_FACTOR_FLOOR,
	RING_FACTOR_STEP,
	SCORE_RISE_CAP,
	SCORE_RISE_WINDOW_DAYS
} from '$indexer/reputation/reviewTrust';
import {
	provenTradeSql,
	REPEAT_TRADE_PROOF_WINDOW_HOURS,
	REPEAT_TRADE_SPACING_HOURS,
	REPEAT_TRADE_WEIGHT
} from '$indexer/reputation/repeatTrades';

const querySchema = z.object({
	as_of: z.string().datetime().optional()
});

/** Exclusion reason — null means the row counts toward the score. */
type ExclusionReason =
	| null
	| 'no_order_permlink'
	| 'suspicious_reciprocity'
	| 'related_accounts'
	| 'one_way_pile_on'
	| 'review_concentration'
	| 'superseded_by_later_review';

interface ReceiptRow {
	source_trx_id: string;
	reviewer: string;
	rating: number;
	created_at: string; // ISO
	order_permlink: string | null;
	age_days: number;
	decay_weight: number;
	/** v1.23.5: what the review weighs — 1 for the reviewer's latest review of
	 *  this account, REPEAT_TRADE_WEIGHT for an earlier review of a proven,
	 *  spaced repeat trade, 0 when it does not count. */
	review_weight: number;
	/** v1.23.5: the trade it reviews is proven (both reviewed each other
	 *  citing that order, and its owner completed it naming the other). */
	proven: boolean;
	/** v1.24.10 (ADR-0055 M1): the reviewer's trading partners who are
	 *  neither this account nor one of its partners (null: not worked out
	 *  yet), and the factor it gives: min(1, 0.1 + 0.3 · n). */
	outside_partners: number | null;
	ring_factor: number;
	/** v1.24.10 (ADR-0055 M2): 0.5 for a brand-new reviewer account, rising
	 *  to 1 at 30 days. */
	maturity_factor: number;
	/** What the review weighs in the score: review_weight × ring_factor ×
	 *  maturity_factor (0 when it does not count). */
	weight: number;
	included: boolean;
	excluded_reason: ExclusionReason;
}

interface ReceiptResponse {
	account: string;
	as_of: string; // ISO
	decay_half_life_days: number;
	formula: string;
	summary: {
		count_total: number; // ALL feedback rows about this subject
		count_included: number; // rows that count toward weighted_rating
		count_excluded: number;
		/** v1.23.5: SUM(review_weight) over the included rows — the n of the
		 *  score formula (a repeat trade's review counts half; v1.24.10: times
		 *  the review's ring and maturity factors). */
		count_weighted: number;
		/** v1.24.10 (ADR-0055 M1): this account's trading partners, and how
		 *  many of them are independent (they also trade outside its circle):
		 *  "Traded with N different people". */
		partners: number;
		independent_partners: number;
		/** COMPLETED TRADES (both parties credited, sock-puppet-pair
		 *  filtered). A DIFFERENT number from every count above: those are
		 *  RATINGS. This is what the 🌱 new-trader sprout keys off since v1.5.5,
		 *  everywhere it renders.
		 *
		 *  Do NOT substitute `count_total` for this. `count_total` deliberately
		 *  includes rows this endpoint EXCLUDED as sock-puppet / pile-on /
		 *  concentration fraud — that is the point of a receipt. Using it as a
		 *  trust signal inverts the meaning: four thrown-out sock reviews would
		 *  clear the sprout for an account whose real reputation is zero. */
		trade_count: number;
		weight_sum: number; // sum of decay weights of included rows
		weighted_rating: number | null; // null when count_included = 0
		// Composite reputation score + factor breakdown.
		reputation_score: number | null;
		reputation_base: number | null;
		reputation_bonus: number;
		reputation_experience_frac: number;
		reputation_recency_frac: number;
		/** v1.24.10 (ADR-0055 M2): the score SCORE_RISE_WINDOW_DAYS ago (from
		 *  the rows written by then; null when none), and whether the rise cap
		 *  held today's score down to it + SCORE_RISE_CAP. */
		reputation_previous_score: number | null;
		reputation_rise_capped: boolean;
	};
	rows: ReceiptRow[];
}

interface FeedbackQueryRow {
	source_trx_id: string;
	reviewer: string;
	subject: string;
	rating: number;
	created_at: Date;
	order_permlink: string | null;
	proven: boolean;
	review_weight: number | null;
	outside_partners: number | null;
	ring_factor: number | null;
	maturity_factor: number | null;
}

/** Membership-test helper: does (reviewer, subject) appear in the
 *  given signal-table set?  Both tables use canonical (a < b)
 *  ordering; we canonicalize the lookup key. */
function isFlaggedPair(set: Set<string>, reviewer: string, subject: string): boolean {
	const [a, b] = reviewer < subject ? [reviewer, subject] : [subject, reviewer];
	return set.has(`${a}|${b}`);
}

export function reputationReceiptRoute(db: Database): Hono {
	const app = new Hono();

	app.get('/:account/reputation-receipt', async (c) => {
		const account = c.req.param('account');
		if (!isAccountName(account)) {
			return c.json(errorBody('bad_request', 'invalid account name'), 400);
		}

		const parsed = querySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams));
		if (!parsed.success) {
			return c.json(
				errorBody('bad_request', parsed.error.issues.map((i) => i.message).join('; ')),
				400
			);
		}

		const asOf = parsed.data.as_of ? new Date(parsed.data.as_of) : new Date();
		if (Number.isNaN(asOf.getTime())) {
			return c.json(errorBody('bad_request', 'invalid as_of timestamp'), 400);
		}

		// ─── Pull every feedback row about the subject ─────────────
		// No ordering or pagination — receipts are inherently
		// proportional to the feedback count.  A subject with 10,000
		// reviews has a 10,000-row receipt; that's the cost of
		// transparency.  Future versions could paginate but the
		// formula relies on summing across ALL rows so any partial
		// receipt would need to surface that limitation explicitly.
		const rowsRes = await db.query<FeedbackQueryRow>(
			`SELECT f.source_trx_id, f.reviewer, f.subject, f.rating, f.created_at, f.order_permlink,
			        (CASE WHEN f.order_permlink IS NULL THEN 0 ELSE ${baseReviewWeightSql('f')} END) AS review_weight,
			        (f.order_permlink IS NOT NULL AND ${provenTradeSql('f')}) AS proven,
			        f.outside_partners, f.ring_factor, f.maturity_factor
			   FROM feedback f
			  WHERE f.subject = $1
			  ORDER BY f.created_at ASC, f.id ASC`,
			[account]
		);

		// ─── Pull flag sets in parallel ─────────────────────────────
		// All four signal tables are queried; for each, build a set
		// of canonical "a|b" pair strings for O(1) membership tests.
		const [sr, ra, owpo, rc, tcRes, tpRes] = await Promise.all([
			db.query<{ account_a: string; account_b: string }>(
				`SELECT account_a, account_b FROM suspicious_reciprocity
				  WHERE account_a = $1 OR account_b = $1`,
				[account]
			),
			db.query<{ account_a: string; account_b: string }>(
				`SELECT account_a, account_b FROM related_accounts
				  WHERE account_a = $1 OR account_b = $1`,
				[account]
			),
			db.query<{ reviewer: string }>(
				`SELECT attacker->>'reviewer' AS reviewer
				   FROM one_way_pile_on,
				        jsonb_array_elements(attacking_reviewers) attacker
				  WHERE subject = $1`,
				[account]
			),
			db.query<{ reviewer: string; dominant_subject: string }>(
				`SELECT reviewer, dominant_subject FROM review_concentration
				  WHERE dominant_subject = $1`,
				[account]
			),
			// the account's COMPLETED-TRADE count, from the canonical
			// aggregate (never a local copy — see reputationJoin's warning).
			// Scoped to this one account, so this adds a bounded lookup, not a
			// whole-instance aggregate.
			//
			// The receipt is the ONE per-account reputation endpoint the chat
			// header already calls, and the header needs the trade count to
			// render the 🌱 sprout on the SAME rule as the order cards. Serving
			// it here keeps that at zero extra round trips.
			db.query<{ c: number }>(
				`SELECT COALESCE((SELECT t.c FROM (${tradeCountSql(`SELECT $1::text`)}) t), 0)::int AS c`,
				[account]
			),
			db.query<{ partners: number; independent_partners: number }>(
				`SELECT partners, independent_partners FROM trader_partners WHERE account = $1`,
				[account]
			)
		]);

		const srSet = new Set(sr.rows.map((r) => `${r.account_a}|${r.account_b}`));
		const raSet = new Set(ra.rows.map((r) => `${r.account_a}|${r.account_b}`));
		const owpoSet = new Set(owpo.rows.map((r) => r.reviewer));
		const rcSet = new Set(rc.rows.map((r) => r.reviewer));

		// ─── Annotate each row + compute weighted rating ────────────
		const asOfMs = asOf.getTime();
		const MS_PER_DAY = 24 * 60 * 60 * 1000;
		let countIncluded = 0;
		let countWeighted = 0;
		let weightSum = 0;
		let weightedSum = 0;
		let lastIncludedMs: number | null = null;
		// v1.24.10: the same sums over the rows written SCORE_RISE_WINDOW_DAYS
		// ago or earlier (decay still as of `asOf`, as the aggregates do).
		const prevCutoffMs = asOfMs - SCORE_RISE_WINDOW_DAYS * MS_PER_DAY;
		let prevWeighted = 0;
		let prevWeightSum = 0;
		let prevWeightedSum = 0;
		let prevLastMs: number | null = null;
		const receiptRows: ReceiptRow[] = [];

		// v1.23.5: what each review weighs is stored with it (review_weight:
		// 1 for the reviewer's latest order-bound review of this account,
		// REPEAT_TRADE_WEIGHT for an earlier one of a proven, spaced repeat
		// trade, else 0 — reputation/repeatTrades.ts pairWeights); the rows
		// show it with whether the trade is proven.
		for (const row of rowsRes.rows) {
			const ageMs = Math.max(0, asOfMs - row.created_at.getTime());
			const ageDays = ageMs / MS_PER_DAY;
			const weight = reputationDecayWeight(ageMs);
			const base = row.order_permlink === null ? 0 : Number(row.review_weight ?? 0);
			const ring = row.ring_factor === null ? 1 : Number(row.ring_factor);
			const maturity = row.maturity_factor === null ? 1 : Number(row.maturity_factor);
			const k = base * ring * maturity;

			let reason: ExclusionReason = null;
			if (row.order_permlink === null) {
				reason = 'no_order_permlink';
			} else if (isFlaggedPair(srSet, row.reviewer, row.subject)) {
				reason = 'suspicious_reciprocity';
			} else if (isFlaggedPair(raSet, row.reviewer, row.subject)) {
				reason = 'related_accounts';
			} else if (owpoSet.has(row.reviewer)) {
				reason = 'one_way_pile_on';
			} else if (rcSet.has(row.reviewer)) {
				reason = 'review_concentration';
			} else if (k === 0) {
				reason = 'superseded_by_later_review';
			}

			const included = reason === null;
			if (included) {
				countIncluded++;
				countWeighted += k;
				weightSum += weight * k;
				weightedSum += row.rating * weight * k;
				const ms = row.created_at.getTime();
				if (lastIncludedMs === null || ms > lastIncludedMs) lastIncludedMs = ms;
				if (ms <= prevCutoffMs) {
					prevWeighted += k;
					prevWeightSum += weight * k;
					prevWeightedSum += row.rating * weight * k;
					if (prevLastMs === null || ms > prevLastMs) prevLastMs = ms;
				}
			}

			receiptRows.push({
				source_trx_id: row.source_trx_id,
				reviewer: row.reviewer,
				rating: row.rating,
				created_at: row.created_at.toISOString(),
				order_permlink: row.order_permlink,
				age_days: Math.round(ageDays * 100) / 100,
				decay_weight: Math.round(weight * 100000) / 100000,
				review_weight: included ? base : 0,
				proven: row.proven,
				outside_partners: row.outside_partners,
				ring_factor: ring,
				maturity_factor: maturity,
				weight: included ? Math.round(k * 100000) / 100000 : 0,
				included,
				excluded_reason: reason
			});
		}

		const weightedRating = weightSum > 0 ? Math.round((weightedSum / weightSum) * 100) / 100 : null;

		// Composite reputation score + its factor breakdown, so a reader can
		// re-derive the "⭐ 4.06" shown on order cards from these same rows.
		const prevRating =
			prevWeightSum > 0 ? Math.round((prevWeightedSum / prevWeightSum) * 100) / 100 : null;
		const scoreBreakdown = computeReputationScoreDetailed(
			{
				count: countWeighted,
				weightedAvg: weightedRating,
				lastFeedbackAtMs: lastIncludedMs,
				asOfMs
			},
			{ count: prevWeighted, weightedAvg: prevRating, lastFeedbackAtMs: prevLastMs }
		);

		const response: ReceiptResponse = {
			account,
			as_of: asOf.toISOString(),
			decay_half_life_days: REPUTATION_DECAY_HALF_LIFE_DAYS,
			formula:
				'weighted_rating = SUM(rating × decay_weight × weight) / SUM(decay_weight × weight) ' +
				'where weight = review_weight × ring_factor × maturity_factor (v1.24.10, ADR-0055: ' +
				`ring_factor = min(1, ${RING_FACTOR_FLOOR} + ${Math.round(RING_FACTOR_STEP * 1000) / 1000} · outside_partners), outside_partners being the reviewer's ` +
				'trading partners who are neither this account nor one of its partners; maturity_factor = ' +
				`${MATURITY_FLOOR} + ${1 - MATURITY_FLOOR} · min(1, reviewer account age in days / ${MATURITY_FULL_DAYS}), 1 for an account ` +
				'created before this indexer watched the chain; both worked out again every few minutes), ' +
				'where decay_weight = 0.5 ^ (age_days / decay_half_life_days) and review_weight is 1 for ' +
				"the reviewer's latest order-bound review of this account and " +
				`${REPEAT_TRADE_WEIGHT} for an earlier one that is spaced (walking the reviewer's ` +
				'reviews of this account in time order, one whose trade is proven — both reviewed each other citing that ' +
				'order, both admitted by the same order, which its owner completed naming the other, both reviews within ' +
				`${REPEAT_TRADE_PROOF_WINDOW_HOURS} ` +
				`hours of the completion — and at least ${REPEAT_TRADE_SPACING_HOURS} hours after the last spaced one) and ` +
				`at least ${REPEAT_TRADE_SPACING_HOURS} hours before the latest one. ` +
				'reputation_score = min(base + bonus, previous + ' +
				`${SCORE_RISE_CAP}) where previous is the same score from the rows written ${SCORE_RISE_WINDOW_DAYS} days before as_of or earlier ` +
				'(3.0 when there were none: the rise cap), n = SUM(weight) (count_weighted), ' +
				'base = (n·weighted_rating + K·μ)/(n + K) ' +
				'(Bayesian shrinkage toward neutral prior μ=3.0, K=4), and ' +
				'bonus = 0.5 · experience_frac · recency_frac · max(0,(base−μ)/(5−μ)) ' +
				'(a track-record bonus that only rewards above-neutral ratings; ' +
				'experience_frac = ln(1+n)/ln(1+40) capped at 1; ' +
				'recency_frac = 0.5 ^ (days_since_last_feedback / 180)). ' +
				'Rows excluded when order_permlink is null OR the (reviewer, subject) pair ' +
				'is in suspicious_reciprocity OR related_accounts OR one_way_pile_on.attacking_reviewers ' +
				'OR review_concentration with dominant_subject = subject, ' +
				'and every review whose review_weight is 0. ' +
				'See apps/indexer/src/indexer/reputation/{decay,score,reviewTrust}.ts, ADR-0038 and ADR-0055.',
			summary: {
				count_total: rowsRes.rows.length,
				count_included: countIncluded,
				count_excluded: rowsRes.rows.length - countIncluded,
				count_weighted: Math.round(countWeighted * 100) / 100,
				partners: tpRes.rows[0]?.partners ?? 0,
				independent_partners: tpRes.rows[0]?.independent_partners ?? 0,
				trade_count: tcRes.rows[0]?.c ?? 0,
				weight_sum: Math.round(weightSum * 100000) / 100000,
				weighted_rating: weightedRating,
				reputation_score: scoreBreakdown.score,
				reputation_base: scoreBreakdown.base,
				reputation_bonus: scoreBreakdown.bonus,
				reputation_experience_frac: scoreBreakdown.experienceFrac,
				reputation_recency_frac: scoreBreakdown.recencyFrac,
				reputation_previous_score: scoreBreakdown.previousScore ?? null,
				reputation_rise_capped: scoreBreakdown.riseCapped === true
			},
			rows: receiptRows
		};

		// ETag based on the rows' source_trx_id list + as_of, so
		// caches can validate without re-downloading.  Cheap to
		// compute; ~32 chars hex.
		const etagInput =
			account +
			'|' +
			asOf.toISOString() +
			'|' +
			// v1.23.5: a review's weight changes when its trade is proven later.
			receiptRows.map((r) => `${r.source_trx_id}:${r.weight}`).join(',');
		const etag = `"${simpleHash(etagInput)}"`;
		c.header('ETag', etag);
		c.header('Cache-Control', 'public, max-age=60');

		const ifNoneMatch = c.req.header('if-none-match');
		if (ifNoneMatch === etag) {
			return c.body(null, 304);
		}

		return c.json(response);
	});

	return app;
}

/** Cheap deterministic hash for ETag — not cryptographic.
 *  djb2 variant; 32-bit hex string. */
function simpleHash(s: string): string {
	let h = 5381;
	for (let i = 0; i < s.length; i++) {
		h = ((h * 33) ^ s.charCodeAt(i)) | 0;
	}
	return (h >>> 0).toString(16).padStart(8, '0');
}
