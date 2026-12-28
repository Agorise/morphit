/**
 * Morphit indexer — the shared reputation join.
 *
 * The 🌱 new-trader chip, the ⭐ composite reputation score, the trade count and
 * the truncated posting-key anchor are the trust signals a reader uses to size
 * up a counterparty before opening a chat. Every surface that renders an order
 * card must therefore carry the same numbers — a card that shows a score in the
 * orderbook and nothing in the featured strip teaches users the signal is
 * unreliable.
 *
 * The aggregate below is NOT a simple COUNT/AVG: it excludes sock-puppet pairs
 * (suspicious_reciprocity, related_accounts), coordinated pile-ons (Signal C,
 * one_way_pile_on), review-concentration attackers (Signal D,
 * review_concentration), and untethered feedback with no order_permlink. It
 * time-decays ratings on a 365-day half-life. Getting one of those exclusions
 * wrong in a COPY of this SQL would silently publish sock-puppet-inflated
 * reputation on that surface only — so the SQL lives here, once, and callers
 * paste it in rather than re-derive it.
 *
 * Parameter-free by construction: it binds no placeholders, so a caller can
 * splice it into any query without disturbing its own $N numbering.
 */

import {
	computeReputationScore,
	REPUTATION_BONUS_MAX,
	REPUTATION_EXPERIENCE_FULL,
	REPUTATION_PRIOR_MEAN,
	REPUTATION_PRIOR_WEIGHT,
	REPUTATION_RECENCY_HALF_LIFE_DAYS
} from '$indexer/reputation/score';
import { REPUTATION_DECAY_HALF_LIFE_DAYS } from '$indexer/reputation/decay';
import {
	SCORE_RISE_CAP,
	SCORE_RISE_WINDOW_DAYS,
	trustFactorSql
} from '$indexer/reputation/reviewTrust';

/**
 * A feedback row's time-decay weight, 0.5^(age / half-life), in DOUBLE
 * PRECISION. The same formula as decay.ts's reputationDecayWeight (the JS the
 * verifiable receipt uses). In NUMERIC, POWER is ~20 µs a call; over a
 * 50,000-review table that was a full second on every orderbook page.
 */
export function decayWeightSql(createdAt: string): string {
	return `POWER(0.5::float8, EXTRACT(EPOCH FROM (NOW() - ${createdAt}))::float8 / ${REPUTATION_DECAY_HALF_LIFE_DAYS * 86400}.0)`;
}

/**
 * The decay-weighted average rating to two decimals, as NUMERIC (NULL when no
 * row qualifies). `filter` is an optional aggregate FILTER condition; `weight`
 * an optional per-row factor (v1.23.5: the review's weight, `fb.k` — a repeat
 * trade's review weighs REPEAT_TRADE_WEIGHT).
 */
export function weightedRatingSql(
	rating: string,
	createdAt: string,
	filter = '',
	weight = ''
): string {
	const f = filter ? ` FILTER (WHERE ${filter})` : '';
	const w = weight ? `${decayWeightSql(createdAt)} * ${weight}` : decayWeightSql(createdAt);
	return `ROUND((SUM(${rating} * ${w})${f} / NULLIF(SUM(${w})${f}, 0))::numeric, 2)`;
}

/**
 * The four sock-puppet / brigading signals for one review, as a predicate that
 * is TRUE when the review COUNTS (none of them flags the pair):
 *
 *   1. suspicious_reciprocity — repetitive (reviewer, subject) pairs.
 *   2. related_accounts       — known-linked accounts.
 *   3. one_way_pile_on        — Signal C, coordinated pile-on attackers.
 *   4. review_concentration   — Signal D, reviewers who aim >=80% of their
 *                               reviews at a single subject.
 *
 * Written ONCE and used by every place that judges a review: the orderbook,
 * featured and feed aggregates (via {@link FEEDBACK_EXCLUSIONS_SQL}), the
 * profile summary, and the per-row `suppressed` flag on both review lists
 * (`NOT (…)`). A copy that drifted would publish inflated reputation, or a list
 * that disagrees with the score above it, on whichever surface got the stale
 * clause.
 *
 * `reviewer` / `subject` are SQL expressions (column references or
 * placeholders); nothing is bound here.
 */
export function feedbackPairCountsSql(reviewer: string, subject: string): string {
	return `NOT EXISTS (
	        SELECT 1 FROM suspicious_reciprocity sr
	         WHERE sr.account_a = LEAST(${reviewer}, ${subject})
	           AND sr.account_b = GREATEST(${reviewer}, ${subject})
	    )
	      AND NOT EXISTS (
	        SELECT 1 FROM related_accounts ra
	         WHERE ra.account_a = LEAST(${reviewer}, ${subject})
	           AND ra.account_b = GREATEST(${reviewer}, ${subject})
	    )
	      AND NOT EXISTS (
	        SELECT 1 FROM one_way_pile_on owpo,
	                     jsonb_array_elements(owpo.attacking_reviewers) attacker
	         WHERE owpo.subject = ${subject}
	           AND attacker->>'reviewer' = ${reviewer}
	    )
	      AND NOT EXISTS (
	        SELECT 1 FROM review_concentration rc
	         WHERE rc.reviewer = ${reviewer}
	           AND rc.dominant_subject = ${subject}
	    )`;
}

/**
 * TRUE when the feedback row aliased `alias` is its reviewer's LATEST
 * order-bound review of that subject (by created_at, then id). A reviewer's
 * opinion of a trader counts once, whatever number of the trader's orders it
 * cites: one counterparty used to file a 1★ review per fee-paid order the
 * victim ever posted and take a 5.00 rating to 2.82.
 */
export function latestReviewOfPairSql(alias: string): string {
	return `NOT EXISTS (
	        SELECT 1 FROM feedback fb_later
	         WHERE fb_later.reviewer = ${alias}.reviewer
	           AND fb_later.subject = ${alias}.subject
	           AND fb_later.order_permlink IS NOT NULL
	           AND (fb_later.created_at, fb_later.id) > (${alias}.created_at, ${alias}.id)
	    )`;
}

/**
 * What an order-bound review weighs toward its subject's rating (v1.23.5), as
 * DOUBLE PRECISION: the stored `review_weight` — 1 for the reviewer's latest
 * review of the subject, REPEAT_TRADE_WEIGHT for an earlier one of a proven,
 * spaced repeat trade, else 0 ($indexer/reputation/repeatTrades). A review
 * not worked out yet (NULL: while the indexer's start-up walk runs after the
 * upgrade, or written by an older version after a rollback) weighs as before
 * v1.23.5: 1 when it is the reviewer's latest, else 0. The pair signals are applied
 * separately ({@link feedbackPairCountsSql}).
 */
export function baseReviewWeightSql(alias: string): string {
	return `COALESCE(${alias}.review_weight,
	                 CASE WHEN ${latestReviewOfPairSql(alias)} THEN 1 ELSE 0 END)::float8`;
}

/**
 * v1.24.10: {@link baseReviewWeightSql} times the review's trust factors
 * (ADR-0055 M1 ring factor and M2 maturity factor,
 * $indexer/reputation/reviewTrust; NULL → 1). Never 0 where the base weight is
 * not, so "does this review count" is unchanged; only how much it counts.
 */
export function reviewWeightSql(alias: string): string {
	return `(${baseReviewWeightSql(alias)} * ${trustFactorSql(alias)})`;
}

/**
 * The feedback table as aggregates read it, as a FROM item aliased `fb`: every
 * order-bound review that weighs something, with its weight `fb.k` — the rule
 * of {@link reviewWeightSql}, written as two branches so the planner reads the
 * stored weights in one pass and only the reviews not worked out yet (none,
 * once the indexer's start-up walk has run: feedback_weight_unworked_idx is
 * then empty) with the latest-review rule. `scope`, when given, restricts the
 * rows, written over `f0`, e.g. `f0.subject = ANY(<the accounts>)`. Follow it
 * with {@link FEEDBACK_EXCLUSIONS_SQL}.
 */
export function countedFeedbackFrom(scope = ''): string {
	const and = scope ? `\n\t       AND ${scope}` : '';
	return `(SELECT f0.id, f0.reviewer, f0.subject, f0.rating, f0.created_at, f0.order_permlink,
	           f0.review_weight::float8 * ${trustFactorSql('f0')} AS k
	      FROM feedback f0
	     WHERE f0.order_permlink IS NOT NULL
	       AND f0.review_weight > 0${and}
	    UNION ALL
	    SELECT f0.id, f0.reviewer, f0.subject, f0.rating, f0.created_at, f0.order_permlink,
	           ${trustFactorSql('f0')} AS k
	      FROM feedback f0
	     WHERE f0.order_permlink IS NOT NULL
	       AND f0.review_weight IS NULL
	       AND ${latestReviewOfPairSql('f0')}${and}) fb`;
}

/**
 * The aggregate WHERE clause over {@link countedFeedbackFrom}: the review
 * weighs something (`fb.k > 0`) and {@link feedbackPairCountsSql} lets the
 * pair count. Callers append `AND …` and aggregate with `COUNT(*)` (the reviews
 * that count), `SUM(fb.k)` (their weight, what the score counts) and
 * `weightedRatingSql(…, …, '', 'fb.k')`.
 *
 * Only order-bound reviews are in {@link countedFeedbackFrom} (Finding G2.1):
 * untethered feedback doesn't drive the reputation signal, which closes the
 * "real human Alice writes vague positive feedback for stranger Bob she never
 * traded with" path that sock-puppet detection (which only catches REPETITIVE
 * pairs) misses.
 */
export const FEEDBACK_EXCLUSIONS_SQL = `	    WHERE fb.k > 0
	      AND ${feedbackPairCountsSql('fb.reviewer', 'fb.subject')}`;

/**
 * v1.5.5 — COMPLETED-TRADE count per account, sock-puppet filtered.
 *
 * Requirement: an order marked completed (not cancelled or expired) counts as one completed
 * trade, even when no stars were left. So the
 * trade count is now grounded in COMPLETIONS, not reviews — a real trade where
 * nobody bothered to leave stars still counts, and a zero-review trade never
 * drags a score down (it isn't in the rating average at all).
 *
 * BOTH sides are credited: the order's OWNER, and the `counterparty` the owner
 * named in morphit_order_complete_v1. Without the second half only owners could
 * ever accrue trades — a taker owns no order and would read "0 trades" forever
 * however many trades they completed.
 *
 * EXCLUSIONS (tightening #2): the same sock-puppet PAIR signals the
 * rating aggregate applies —
 *   1. suspicious_reciprocity — flagged repetitive pairs
 *   2. related_accounts       — known-linked accounts
 *   3. trade_concentration    — Signal E (v1.5.5), the TRADE analogue of
 *                               Signal D: credits from a peer this account's
 *                               trades are >=80% concentrated on. Closes the
 *                               residual where one verified conversation lets
 *                               a pair mint unlimited trade credit at a
 *                               listing fee each (the per-pair provable-
 *                               counterparty bar is not per-trade).
 * so a puppet pair can't farm trades any more than they can farm ratings.
 *
 * Signals C (one_way_pile_on) and D (review_concentration) are deliberately NOT
 * applied here: both describe REVIEW patterns (attackers piling reviews onto a
 * subject; a reviewer aiming ≥80% of their REVIEWS at one subject). Neither has
 * a trade analogue in the data, and pretending otherwise would silently void
 * legitimate trades. See the backlog for the documented residual (a pair with no
 * flag can still mint repeat trade credits at one listing fee each).
 *
 * A completion with NO named counterparty still credits the owner: there's no
 * pair to judge, so there's nothing to exclude.
 *
 * @param scopeAccountsSql optional SQL returning the ONLY accounts whose trades
 *   need counting (e.g. `SELECT bidder FROM winning_bids`). Mirrors {@link
 *   feedbackAggregateJoin}'s scope and exists for the same reason: the
 *   orderbook lists many accounts and needs the whole aggregate, but the
 *   featured strip returns at most three rows and is polled by every homepage
 *   visitor, so counting every completed order on the instance there would be a
 *   real cost for no benefit. Applied to the OUTER account, so it only ever
 *   REMOVES accounts — it can never relax a sock-puppet exclusion or change the
 *   count of an account it keeps.
 */
/*
 * FEE-PAID ONLY. What was wrong: every completed order
 * counted, whatever its fee_status — an order op with NO fee transfer (row
 * fee_status='missing') plus an order_complete op minted a trade credit for two
 * free custom_json ops, so the "costs a real listing fee per fake trade" claim
 * above was false. Now only completed orders whose fee is in the verified set
 * the orderbook itself uses ('verified' | 'verified_by_attestation') count; H1
 * made attestation no longer free, and the external-fee re-check demotes an
 * attested order whose payment the explorers say does not exist. The
 * alternative — refusing order_complete on unverified orders — was rejected:
 * completing an order is also how its owner takes it down, and a read-side
 * filter corrects already-indexed rows immediately, with no re-index.
 *
 * A free first-buy waiver order (fee_method
 * 'waived_first_buy', recorded as 'verified' at zero cost) still credits its
 * OWNER — it is their real first trade — but never the named counterparty:
 * otherwise every free sock signup could mint one trade credit for a target.
 */
export function tradeCountSql(scopeAccountsSql?: string): string {
	const scope = scopeAccountsSql ? `\n\t       AND t.account IN (${scopeAccountsSql})` : '';
	return `
	    SELECT t.account, COUNT(*)::int AS c
	      FROM (
	        SELECT o.account AS account, o.completed_counterparty AS peer
	          FROM orders o
	         WHERE o.status = 'completed'
	           AND o.fee_status IN ('verified', 'verified_by_attestation')
	        UNION ALL
	        SELECT o.completed_counterparty AS account, o.account AS peer
	          FROM orders o
	         WHERE o.status = 'completed'
	           AND o.fee_status IN ('verified', 'verified_by_attestation')
	           AND o.fee_method <> 'waived_first_buy'
	           AND o.completed_counterparty IS NOT NULL
	      ) t
	     WHERE (t.peer IS NULL
	        OR (
	             NOT EXISTS (
	               SELECT 1 FROM suspicious_reciprocity sr
	                WHERE sr.account_a = LEAST(t.account, t.peer)
	                  AND sr.account_b = GREATEST(t.account, t.peer)
	             )
	         AND NOT EXISTS (
	               SELECT 1 FROM related_accounts ra
	                WHERE ra.account_a = LEAST(t.account, t.peer)
	                  AND ra.account_b = GREATEST(t.account, t.peer)
	             )
	         -- Signal E (v1.5.5): drop credits from a peer this account's
	         -- trades are >=80% concentrated on. DIRECTED, not a pair check:
	         -- it voids the farmed account's inflated credits without voiding
	         -- the same trades for a legitimately busy counterparty who merely
	         -- happens to be their dominant peer.
	         AND NOT EXISTS (
	               SELECT 1 FROM trade_concentration tcx
	                WHERE tcx.account = t.account
	                  AND tcx.dominant_peer = t.peer
	             )
	           ))${scope}
	     GROUP BY t.account`;
}

/** The unscoped whole-instance trade count. Kept as a named export because the
 *  orderbook needs it for every listed account. */
export const TRADE_COUNT_SQL = tradeCountSql();

/** v1.24.10 (ADR-0055 M2): the reviews written SCORE_RISE_WINDOW_DAYS ago or
 *  earlier, as an aggregate FILTER condition over `fb`. */
export const PREVIOUS_WINDOW_FILTER_SQL = `fb.created_at <= NOW() - INTERVAL '${SCORE_RISE_WINDOW_DAYS} days'`;

/** The SELECT columns carrying the rise-cap inputs from the `f` join to a
 *  row ({@link ReputationRow}'s *_prev fields). */
export const PREVIOUS_SELECT_COLUMNS_SQL = `COALESCE(f.cw_prev, 0)::float8 AS feedback_weight_prev,
	       CASE WHEN f.r_prev IS NOT NULL THEN f.r_prev::text ELSE NULL END AS weighted_rating_prev,
	       f.last_prev AS last_feedback_at_prev`;

/** The aggregate columns the rise cap reads (cw_prev, r_prev, last_prev),
 *  over {@link countedFeedbackFrom} with {@link FEEDBACK_EXCLUSIONS_SQL}. */
export const PREVIOUS_AGGREGATE_COLUMNS_SQL = `COALESCE(SUM(fb.k) FILTER (WHERE ${PREVIOUS_WINDOW_FILTER_SQL}), 0)::float8 AS cw_prev,
	          MAX(fb.created_at) FILTER (WHERE ${PREVIOUS_WINDOW_FILTER_SQL}) AS last_prev,
	          ${weightedRatingSql('fb.rating', 'fb.created_at', PREVIOUS_WINDOW_FILTER_SQL, 'fb.k')} AS r_prev`;

/**
 * The LEFT JOIN that attaches the sock-puppet-filtered, time-decayed feedback
 * aggregate to an orders row, exposing:
 *
 *   f.c                 int      — feedback count (0 via COALESCE at use site)
 *   f.cw                float8   — their weight (v1.23.5; a repeat trade's
 *                                  review weighs half): the score's count
 *   f.r                 numeric  — time-decayed weighted rating, NULL when c = 0
 *   f.last_feedback_at  timestamptz
 *
 * @param orderAlias the alias of the `orders` table in the caller's query.
 * @param scopeSubjectsSql optional SQL returning the ONLY accounts whose
 *   feedback needs aggregating (e.g. `SELECT bidder FROM winning_bids`). The
 *   orderbook lists many accounts and needs the whole aggregate; the featured
 *   strip returns at most three rows but is polled by every homepage visitor,
 *   so letting it aggregate the entire feedback table would be a real cost for
 *   no benefit. This only ADDS a restriction — it can never relax an exclusion.
 */
export function feedbackAggregateJoin(orderAlias = 'o', scopeSubjectsSql?: string): string {
	const scope = scopeSubjectsSql ? `f0.subject IN (${scopeSubjectsSql})` : '';
	return `	 LEFT JOIN (
	   -- Excludes feedback from (reviewer, subject) pairs
	   -- flagged in suspicious_reciprocity OR related_accounts.
	   -- Per Finding R2 — the displayed rating must not
	   -- include sock-puppet reviews.  Same shape as the
	   -- /v1/accounts/:account/feedback summary CTE.
	   --
	   -- Also excludes feedback rows with NULL order_permlink
	   -- (Finding G2.1).  Untethered feedback doesn't trigger
	   -- the welcome bonus (post-§F.12 G1.1) and doesn't drive
	   -- the orderbook reputation signal either — only trade-
	   -- bound feedback counts.  Sock-puppet detection only
	   -- catches REPETITIVE pairs; this filter closes the
	   -- "real human Alice writes vague positive feedback for
	   -- stranger Bob she never traded with" attack path.
	   SELECT fb.subject, COUNT(*)::int AS c,
	          -- v1.23.5: the reviews' weight (a repeat trade's weighs half).
	          SUM(fb.k)::float8 AS cw,
	          MAX(fb.created_at) AS last_feedback_at,
	          -- Time-decay weighted rating, 365-day half-life
	          -- (indexer/reputation/decay.ts).
	          ${weightedRatingSql('fb.rating', 'fb.created_at', '', 'fb.k')} AS r,
	          -- v1.24.10 (ADR-0055 M2): the same, over the reviews written
	          -- SCORE_RISE_WINDOW_DAYS ago or earlier, for the rise cap.
	          ${PREVIOUS_AGGREGATE_COLUMNS_SQL}
	     FROM ${countedFeedbackFrom(scope)}
${FEEDBACK_EXCLUSIONS_SQL}
	    GROUP BY fb.subject
	 ) f ON f.subject = ${orderAlias}.account`;
}

/**
 * v1.5.5 — the LEFT JOIN attaching {@link TRADE_COUNT_SQL} to an orders row,
 * exposing `tc.c` (int) — the account's COMPLETED-TRADE count (0 via COALESCE
 * at the use site).
 *
 * Kept as its own join rather than folded into {@link feedbackAggregateJoin}
 * because trades and ratings are now DIFFERENT numbers with different sources:
 * trades come from completed ORDERS, ratings from FEEDBACK. The maintainer asked for them
 * shown side by side ("1 trade · ★5.00 (34)") precisely so the ratings count
 * still says how many ratings back the average — folding them together is what
 * would make "★5.00 (34)" imply 34 ratings when 34 might be trades.
 *
 * @param orderAlias alias of the `orders` table in the caller's query.
 * @param alias alias to give this join (default `tc`).
 * @param scopeAccountsSql optional restriction — see {@link tradeCountSql}.
 */
export function tradeCountJoin(orderAlias = 'o', alias = 'tc', scopeAccountsSql?: string): string {
	return `	 LEFT JOIN (
${tradeCountSql(scopeAccountsSql)}
	 ) ${alias} ON ${alias}.account = ${orderAlias}.account`;
}

/**
 * The SELECT columns every order-card surface needs. The caller MUST supply all
 * three joins these columns read:
 *
 *   {@link feedbackAggregateJoin}  → f.c, f.r, f.last_feedback_at
 *   {@link tradeCountJoin}         → tc.c
 *   {@link accountsJoin}           → a.first_trade_complete_at, a.posting_pubkey
 *
 * Keep in lockstep with {@link ReputationRow} and `reputationFieldsFromRow`.
 *
 * `trade_count` and the trade-derived `is_new_trader` are emitted HERE
 * rather than left to each caller. v1.5.5 re-pointed both at real completions
 * (`tc.c`) on /v1/orderbook + /v1/orders/:account by hand-editing those two
 * queries, but this shared helper still read the FEEDBACK proxy (`f.c`) — so
 * the featured strip, its only caller, kept publishing the pre-v1.5.5
 * semantics: no trade count at all, and a 🌱 sprout that meant "fewer than 4
 * REVIEWS". Two surfaces, two meanings, one card component. Emitting the
 * trade-shaped columns from the shared helper is what makes that unable to
 * recur: a surface either uses this and gets the current semantics, or it does
 * not compile.
 *
 * @param orderAlias alias of the `orders` table.
 * @param accountsAlias alias of the joined `accounts` table.
 * @param tradeAlias alias given to {@link tradeCountJoin} (default `tc`).
 */
export function reputationSelectColumns(
	orderAlias = 'o',
	accountsAlias = 'a',
	tradeAlias = 'tc'
): string {
	return `COALESCE(f.c, 0)::int AS feedback_count,
	       COALESCE(f.cw, 0)::float8 AS feedback_weight,
	       CASE WHEN f.r IS NOT NULL THEN f.r::text ELSE NULL END AS weighted_rating,
	       f.last_feedback_at,
	       ${PREVIOUS_SELECT_COLUMNS_SQL},
	       COALESCE(${tradeAlias}.c, 0)::int AS trade_count,
	       (COALESCE(${tradeAlias}.c, 0) < 4) AS is_new_trader,
	       ${accountsAlias}.first_trade_complete_at,
	       ${accountsAlias}.posting_pubkey`;
}

/** The accounts join that supplies first_trade_complete_at + posting_pubkey. */
/**
 * LEFT JOIN the poster's PROFILE so a listing row carries its own display name
 * and avatar. Exposes `<alias>.display_name` and `<alias>.json_metadata`.
 *
 * v1.8.13 — WHY THIS IS A TRUST FIX, NOT A PERFORMANCE ONE.
 *
 * The orderbook returned `posting_pubkey` inline but not the profile, so the
 * browser had to make a SECOND round-trip for names and avatars. Cards
 * therefore painted with `@account` + identicon and swapped to the real
 * identity a few seconds later — the maintainer measured ~7s on morphit.io.
 *
 * His objection was not that it looked slow. It was that a card which rewrites
 * its own identity in front of you is indistinguishable from a scam: "if i were
 * an interested user in that order, i would think twice... it feels like i
 * could get scammed." On a marketplace where the counterparty's identity IS the
 * product, a visibly mutating identity is a trust defect.
 *
 * Joining it here means the row arrives complete and the card is correct on
 * FIRST paint. `profiles` is keyed by account and already LEFT JOINed the same
 * way elsewhere, so this adds no extra query and no fan-out.
 */
export function profileJoin(orderAlias = 'o', profileAlias = 'pr'): string {
	return `LEFT JOIN profiles ${profileAlias} ON ${profileAlias}.account = ${orderAlias}.account`;
}

export function accountsJoin(orderAlias = 'o', accountsAlias = 'a'): string {
	return `LEFT JOIN accounts ${accountsAlias} ON ${accountsAlias}.name = ${orderAlias}.account`;
}

/**
 * The LEFT JOIN that attaches the 24h engagement counter (distinct senders who
 * messaged this order's owner about THIS order). Exposes `e.distinct_senders_24h`.
 *
 * Parameter-free, like {@link feedbackAggregateJoin}.
 *
 * @param orderAlias the alias of the `orders` table in the caller's query.
 * @param scopeRecipientsSql optional SQL restricting which recipients need a
 *   24h engagement count — same rationale as `feedbackAggregateJoin`'s scope.
 */
export function engagementJoin(orderAlias = 'o', scopeRecipientsSql?: string): string {
	const scope = scopeRecipientsSql ? `\n\t      AND cm.recipient IN (${scopeRecipientsSql})` : '';
	return `	 LEFT JOIN (
	   -- Engagement counter (Q11 follow-up): distinct senders
	   -- who messaged this order's owner about THIS order in
	   -- the last 24h.  Uses the chat_messages.order_permlink
	   -- column (v25 migration) which Q11 made plaintext on
	   -- chain.  Order owners' OWN messages are excluded
	   -- (sender <> recipient is a NULL-on-self constraint
	   -- already; orders never have account = '' so the
	   -- sender = account exclusion is belt-and-suspenders).
	   --
	   -- Window: 24 hours.  Older messages don't count toward
	   -- the "right now" signal — a counterparty who messaged
	   -- yesterday and never came back isn't competing with
	   -- the current viewer.
	   --
	   -- BATCH14-2 audit fix — filter senders to those with
	   -- at least one prior received feedback row.  Sock
	   -- accounts start with feedback_count = 0, so this
	   -- demonetizes the cheapest sock-amplification path
	   -- (provision N sock accounts at $0.20 each, send a
	   -- message from each, get +N on the chip).  Real
	   -- counterparties with trade history pass the filter.
	   -- The feedback EXISTS subquery is index-supported via
	   -- feedback_subject_idx so this stays fast.  The
	   -- chat_messages_order_engagement_idx still drives
	   -- the outer aggregate.
	   --
	   -- Privacy: aggregated count only.  No counterparty
	   -- identities exposed.  The on-chain chat ops already
	   -- name signers + recipients + (post-Q11) order
	   -- permlinks, so this aggregate exposes no new
	   -- metadata vs scraping the chain.
	   SELECT recipient, order_permlink,
	          COUNT(DISTINCT sender)::int AS distinct_senders_24h
	     FROM chat_messages cm
	    WHERE order_permlink IS NOT NULL
	      AND created_at > NOW() - INTERVAL '24 hours'
	      AND sender <> recipient
	      AND EXISTS (
	        SELECT 1 FROM feedback fb_eng
	         WHERE fb_eng.subject = cm.sender
	           AND fb_eng.order_permlink IS NOT NULL
	      )
${scope}
	    GROUP BY recipient, order_permlink
	 ) e ON e.recipient = ${orderAlias}.account AND e.order_permlink = ${orderAlias}.permlink`;
}

/** Row shape produced by {@link reputationSelectColumns}. */
export interface ReputationRow {
	feedback_count: number;
	/** v1.23.5 — the counted reviews' weight (a repeat trade's review weighs
	 *  REPEAT_TRADE_WEIGHT): what the score counts. */
	feedback_weight: number;
	/** v1.5.5 — COMPLETED trades (both sides credited), sock-puppet filtered.
	 *  A DIFFERENT number from `feedback_count`: a trade nobody reviewed counts
	 *  here and not there. */
	trade_count: number;
	weighted_rating: string | null;
	last_feedback_at: Date | null;
	/** v1.24.10: the same as they stood SCORE_RISE_WINDOW_DAYS ago (the rise
	 *  cap's inputs). Optional for callers built before. */
	feedback_weight_prev?: number;
	weighted_rating_prev?: string | null;
	last_feedback_at_prev?: Date | null;
	is_new_trader: boolean;
	first_trade_complete_at: Date | null;
	posting_pubkey: string | null;
}

/**
 * v1.24.10 — the composite score of a row carrying {@link
 * reputationSelectColumns} (or the same fields), with the ADR-0055 M2 rise cap.
 * Every order-card surface computes its score here, so they cannot disagree.
 */
export function reputationScoreOfRow(r: {
	feedback_weight: number;
	weighted_rating: string | null;
	last_feedback_at: Date | null;
	feedback_weight_prev?: number;
	weighted_rating_prev?: string | null;
	last_feedback_at_prev?: Date | null;
}): number | null {
	const weightedAvg = r.weighted_rating === null ? null : Number(r.weighted_rating);
	const prevAvg =
		r.weighted_rating_prev === undefined || r.weighted_rating_prev === null
			? null
			: Number(r.weighted_rating_prev);
	return computeReputationScore(
		{
			count: Number(r.feedback_weight),
			weightedAvg,
			lastFeedbackAtMs: r.last_feedback_at === null ? null : r.last_feedback_at.getTime()
		},
		{
			count: Number(r.feedback_weight_prev ?? 0),
			weightedAvg: prevAvg,
			lastFeedbackAtMs:
				r.last_feedback_at_prev === undefined || r.last_feedback_at_prev === null
					? null
					: r.last_feedback_at_prev.getTime()
		}
	);
}

/**
 * The same score in SQL (DOUBLE PRECISION, two decimals, NULL without a counted
 * review), over the columns of {@link feedbackAggregateJoin} aliased `agg`: for
 * ORDER BY and the page cursor. "Highest rated first" sorted by the plain
 * average instead, so with everybody at 5.00 a 3.58 stood below a 3.19. It
 * must stay equal to {@link reputationScoreOfRow}, which the cards show
 * (test/integration/orderbook-rating-sort.test.ts compares them).
 */
export function reputationScoreSql(agg = 'f'): string {
	const M = `${REPUTATION_PRIOR_MEAN}::float8`;
	const W = `${REPUTATION_PRIOR_WEIGHT}::float8`;
	const uncapped = (count: string, avg: string, last: string, asOf: string): string => {
		const base = `((${count} * ${avg}::float8 + ${W} * ${M}) / (${count} + ${W}))`;
		const experience = `LEAST(1, LN(1 + ${count}) / LN(1 + ${REPUTATION_EXPERIENCE_FULL}::float8))`;
		const ageDays = `GREATEST(0, EXTRACT(EPOCH FROM (${asOf} - ${last}))::float8 / 86400)`;
		const recency = `POWER(0.5::float8, ${ageDays} / ${REPUTATION_RECENCY_HALF_LIFE_DAYS})`;
		const aboveNeutral = `LEAST(1, GREATEST(0, (${base} - ${M}) / (5 - ${M})))`;
		const score = `${base} + ${REPUTATION_BONUS_MAX}::float8 * ${experience} * ${recency} * ${aboveNeutral}`;
		return `CASE WHEN ${count} > 0 AND ${avg} IS NOT NULL
			THEN FLOOR(LEAST(5, GREATEST(0, ${score})) * 100 + 0.5) / 100 END`;
	};
	const now = uncapped(`${agg}.cw`, `${agg}.r`, `${agg}.last_feedback_at`, 'NOW()');
	const then = uncapped(
		`${agg}.cw_prev`,
		`${agg}.r_prev`,
		`${agg}.last_prev`,
		`(NOW() - INTERVAL '${SCORE_RISE_WINDOW_DAYS * 24} hours')`
	);
	return `(CASE WHEN ${agg}.cw > 0 AND ${agg}.r IS NOT NULL
		THEN LEAST(${now}, FLOOR((COALESCE(${then}, ${M}) + ${SCORE_RISE_CAP}) * 100 + 0.5) / 100) END)`;
}

/**
 * Map a {@link ReputationRow} to the OrderRecord fields the frontend order card
 * reads. The composite score is computed here, once, so every surface reports
 * the identical number for the same account at the same instant.
 */
export function reputationFieldsFromRow(r: ReputationRow): {
	feedback_count: number;
	trade_count: number;
	weighted_rating: number | null;
	reputation_score: number | null;
	is_new_trader: boolean;
	first_trade_at: string | null;
	posting_pubkey: string | null;
} {
	const weightedAvg = r.weighted_rating === null ? null : Number(r.weighted_rating);
	return {
		feedback_count: r.feedback_count,
		trade_count: r.trade_count,
		weighted_rating: weightedAvg,
		reputation_score: reputationScoreOfRow(r),
		is_new_trader: r.is_new_trader,
		first_trade_at:
			r.first_trade_complete_at === null ? null : r.first_trade_complete_at.toISOString(),
		posting_pubkey: r.posting_pubkey ?? null
	};
}
