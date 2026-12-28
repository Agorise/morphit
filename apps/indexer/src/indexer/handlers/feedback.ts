/**
 * Handler: morphit_feedback_v1
 *
 * Payload shape:
 *   {
 *     "subject": string (account name being reviewed),
 *     "rating": integer 1..5,
 *     "comment"?: string (0..256 code points, no control/bidi/ZWJ),
 *     "order_permlink"?: string (optional link to a specific order)
 *   }
 *
 * Effect: insert a feedback row. Uniqueness is enforced at the DB
 * level: one feedback per (reviewer, subject, order_permlink).
 * Self-reviews (subject == reviewer) are rejected.
 *
 * PROVABLE-COUNTERPARTY GATE: a review is rejected with
 * `no_verified_counterparty` unless the reviewer and subject have a
 * substantiated two-way on-chain conversation — ≥2 morphit_chat_v1
 * each way, ≥15-min span, and not a flagged suspicious-reciprocity
 * pair (i.e. the SAME bar as the has_verified_chat badge). Settlement
 * is off-chain and undecidable, but the conversation is on-chain — this
 * makes ghost reviews and hand-typed random subjects impossible. The
 * project chose this strict bar over a looser bidirectional-only gate: it costs
 * some legitimate ultra-fast trades but forces a sockpuppeteer to
 * fabricate a sustained conversation rather than two throwaway
 * messages. See the gate block below for the full rationale.
 *
 * Comment length limit is 256 code points. Control characters
 * (C0/C1), bidi override marks (U+202A–202E, U+2066–2069), the
 * zero-width SPACE U+200B, U+2060–2064 and U+FEFF are rejected — the
 * same policy as profile.ts display names (ZWNJ/ZWJ, U+200C/U+200D,
 * stay allowed: Persian and Indic text needs them).
 */

import type pg from 'pg';
import type { Handler, HandlerResult, OpContext } from '$indexer/handler-contract';
import {
	FORBIDDEN_REVIEW_TEXT_CHARS,
	MAX_REVIEW_COMMENT_CODEPOINTS
} from '@morphit/asset-registry';
import { logger } from '$log';
import { enqueueFeedbackPush } from '$indexer/feedbackPushEnqueue';
import { inSavepoint } from '$indexer/savepoint';
import { raiseReviewSignals } from '$indexer/signals';
import {
	hasVerifiedChat as verifiedChatGate,
	transferProvesCounterparty
} from '$indexer/chatGates';
import { reviewCitationOf, type ReviewCitation } from '$indexer/reviewCitation';
import { rewalkPairsOfTrade } from '$indexer/reputation/repeatTrades';
import { workOutPairTrust } from '$indexer/reputation/reviewTrust';
import { consensusV2Active } from '$indexer/consensusActivation';

const log = logger('feedback');

// Per Blurt's is_valid_account_name, account names are
// dot-separated multi-segment.  Canonicalized to match
// $api/shared.ts isAccountName — see the project backlog
// "C-19 follow-on consistency pass" for context.
const ACCOUNT_NAME_RE = /^[a-z][a-z0-9.-]{1,14}[a-z0-9]$/;
const PERMLINK_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Max comment length in USER-PERCEIVED characters (code points), 256 —
 *  feedback lines render as a compact row. The forbidden-character class
 *  (control, bidi, zero-width) is the same one the web composer checks:
 *  both come from @morphit/asset-registry so the two cannot drift. */
const MAX_COMMENT_CODEPOINTS = MAX_REVIEW_COMMENT_CODEPOINTS;
const FORBIDDEN_COMMENT_CHARS = FORBIDDEN_REVIEW_TEXT_CHARS;

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Detect Postgres unique-constraint violation (SQLSTATE 23505). */
function isUniqueViolation(err: unknown): boolean {
	return (
		typeof err === 'object' &&
		err !== null &&
		'code' in err &&
		(err as { code: unknown }).code === '23505'
	);
}

const handle: Handler = async (ctx: OpContext, client: pg.PoolClient): Promise<HandlerResult> => {
	if (!isPlainObject(ctx.payload)) return { ok: false, reason: 'payload_not_object' };

	const subject = ctx.payload.subject;
	if (typeof subject !== 'string') return { ok: false, reason: 'subject_not_string' };
	if (!ACCOUNT_NAME_RE.test(subject)) return { ok: false, reason: 'subject_invalid' };
	if (subject === ctx.signer) return { ok: false, reason: 'self_review' };

	const rating = ctx.payload.rating;
	if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) {
		return { ok: false, reason: 'rating_out_of_range' };
	}

	let comment: string | null = null;
	if (ctx.payload.comment !== undefined && ctx.payload.comment !== null) {
		if (typeof ctx.payload.comment !== 'string') {
			return { ok: false, reason: 'comment_not_string' };
		}
		// O3.3 — NFC-normalize first so the codepoint-count check
		// reflects the user-perceived length.  Without this, a
		// chain-direct submitter can use NFD-decomposed forms to
		// exceed the visual length cap (e.g. 256 NFC chars
		// expressed as ~512 codepoints decomposed).  Low-impact
		// (the attacker only stretches their own comment), but
		// matches the hardening pattern of profile / operatorRegister.
		const normalized = ctx.payload.comment.normalize('NFC');
		// Code-point count (not UTF-16 units) so emoji aren't
		// double-counted. A 256-emoji comment is still 256 "chars"
		// from the user's perspective.
		if ([...normalized].length > MAX_COMMENT_CODEPOINTS) {
			return { ok: false, reason: 'comment_too_long' };
		}
		if (FORBIDDEN_COMMENT_CHARS.test(normalized)) {
			return { ok: false, reason: 'comment_forbidden_char' };
		}
		comment = normalized;
	}

	let orderPermlink: string | null = null;
	/** Which kind of order the review cites (reviewCitation.ts); null with no
	 *  order cited. */
	let citation: ReviewCitation | null = null;
	/** v1.23.5: who owns the cited order (recorded on the review). */
	let orderAccount: string | null = null;
	if (ctx.payload.order_permlink !== undefined && ctx.payload.order_permlink !== null) {
		if (typeof ctx.payload.order_permlink !== 'string') {
			return { ok: false, reason: 'order_permlink_not_string' };
		}
		// Length-check before regex.  The regex matches arbitrarily
		// long strings; running it on a multi-MB input wastes CPU.
		// Chain caps custom_json size upstream — defense-in-depth.
		if (ctx.payload.order_permlink.length > 32) {
			return { ok: false, reason: 'order_permlink_too_long' };
		}
		if (!PERMLINK_RE.test(ctx.payload.order_permlink)) {
			return { ok: false, reason: 'order_permlink_bad_chars' };
		}
		// Verify the cited order exists, was posted by EITHER party to
		// the trade (subject OR reviewer), AND the listing fee was
		// actually paid (fee_status = 'verified').  Three-prong check:
		//
		// 1. EXISTS — Finding R17.  Without this, an attacker could
		//    spam many feedback rows by citing fake permlinks; each
		//    is unique by (reviewer, subject, order_permlink) so
		//    each becomes a row.
		//
		// 2. account IN (subject, reviewer).  Was `= subject`
		//    only, which fit ONE direction (a taker reviewing the
		//    order's maker).  But /my/orders reviews run the OTHER way:
		//    the MAKER (reviewer=signer, who posted the order) reviews
		//    the taker (subject), citing the maker's OWN order — that
		//    was silently rejected on-chain (account=reviewer≠subject).
		//    A trade about an order involves both parties, so the
		//    citation is valid whichever of the two posted it.  The
		//    provable-counterparty GATE below is what actually ties the
		//    feedback to a real trade partner; this prong just keeps the
		//    cited order real + fee-paid.
		//
		// 3. fee_status = 'verified' — (reputation audit,
		//    Vector A5/B2).  Pre-Part-113 reality: an attacker
		//    could broadcast a `morphit_order_v1` op with NO fee
		//    transfer (or an underpaid one) and the order would
		//    sit in `orders` with fee_status='missing' or
		//    'underpaid' but still be a valid citation target for
		//    feedback.  Cost of forging a citation target: just
		//    BLURT op-broadcast fees (sub-BLURT).  Cost of a
		//    PROPER citation target: the actual listing fee
		//    (~$0.25 in BLURT/BTC/XMR equivalent).  Requiring
		//    fee_status='verified' shifts the economics so that
		//    every fake-feedback row carries a non-trivial real-
		//    money cost.  ALSO closes the symmetric B2 vector
		//    (retaliatory 1-star citing an unpaid order).
		// ONE predicate, shared with the head
		// tailer's fast review notification, which used to carry its own copy
		// that also accepted 'verified_by_attestation'.
		// From the consensus activation time the cited order must also be one
		// this pair traded on, and a first-buy waiver order may be cited when
		// its trade is proven on chain (see reviewCitation.ts).
		const cited = await reviewCitationOf(client, {
			permlink: ctx.payload.order_permlink,
			subject,
			reviewer: ctx.signer,
			pairBound: consensusV2Active(ctx.blockTime),
			asOf: ctx.blockTime
		});
		if (!cited) {
			return { ok: false, reason: 'order_permlink_not_found_or_unverified' };
		}
		orderPermlink = ctx.payload.order_permlink;
		citation = cited.kind;
		orderAccount = cited.owner;
	}

	// ─── ADR-0014 verified-chat badge ────────────────────────────
	// Compute the badge boolean ONCE at intake using ctx.blockTime
	// as the cutoff so replay produces the same result.  Stored
	// directly on the feedback row (feedback.has_verified_chat,
	// schema-v26).  The badge is a UI signal in feedback rendering;
	// the boolean is also useful for aggregate "X% of trader's
	// feedback is verified-chat" computations on the profile page.
	//
	// Criteria (ALL must hold at ctx.blockTime):
	//   1. ≥2 chat_messages from reviewer to subject
	//   2. ≥2 chat_messages from subject to reviewer
	//   3. ≥15 minutes between earliest and latest pair message
	//   4. NO suspicious_reciprocity row for the canonicalized pair
	//
	// Single query because the four checks share scan-of-
	// chat_messages.  Uses chat_pair_idx (the existing
	// (LEAST(sender,recipient), GREATEST(...), created_at) index)
	// to keep this fast even on a chatty pair.
	//
	// Self-feedback already rejected upstream (line ~71); we don't
	// re-check the (reviewer != subject) invariant here.
	// the bar itself now lives in $indexer/chatGates (ONE
	// implementation), because morphit_order_complete_v1's `counterparty`
	// must clear the identical bar. Behaviour here is unchanged: same
	// ≥2-each-way / ≥15-min / not-reciprocity-flagged rule, same block-time
	// bound. Divergence between the two call sites would be a security bug,
	// which is exactly why it is shared rather than copied.
	const hasVerifiedChat = await verifiedChatGate(client, {
		a: ctx.signer,
		b: subject,
		asOf: ctx.blockTime
	});

	// ─── PROVABLE-COUNTERPARTY GATE ────────────
	// A review must attach to someone the reviewer PROVABLY interacted
	// with — not a ghost and not a self-boost. Morphit's trade
	// SETTLEMENT is off-chain (cash/bank/crypto handoff the chain never
	// sees), so "did this trade happen" is undecidable. But the
	// CONVERSATION is on-chain: every morphit_chat_v1 op carries sender
	// + recipient in the clear. We gate on the SAME bar as the
	// has_verified_chat badge — a substantiated two-way exchange:
	//   ≥2 messages each way, ≥15-min span, and the sockpuppet
	//   detector has NOT flagged the pair (suspicious_reciprocity).
	//
	// This makes the two abuses called out impossible:
	//   • Ghost reviews — you cannot review an account you never had a
	//     real back-and-forth with.
	//   • Hand-typed random subjects — same; no conversation, no review.
	// Self-reviews are already rejected upstream (subject === signer).
	//
	// The project chose the STRICT bar over the looser bidirectional-
	// only gate: it costs some legitimate ultra-fast trades (a real
	// deal closed in <2 messages each way or under 15 min), but a
	// determined sockpuppeteer now has to fabricate a sustained
	// two-way conversation instead of two throwaway messages — a much
	// higher bar. The heavier defense is still the reciprocity /
	// concentration / pile-on detectors (flagging PATTERNS over time)
	// plus the fee_status='verified' order-citation cost above.
	//
	// Because the gate == the badge, every ACCEPTED review now has
	// has_verified_chat = true (a platform guarantee: all Morphit
	// reputation is conversation-backed). Historical pre-gate rows may
	// still be false; the column + the profile's verified-chat share
	// stay meaningful across that boundary.
	//
	// v1.24.12 (from CONSENSUS_V4_ACTIVATION_TIME): or a BLURT transfer between
	// the two, after the cited order was posted, with at least one message
	// about that order between them (chatGates.ts hasProvenCounterparty; ONE
	// implementation with the partner name, the fast path and the status). A
	// quick honest trade with a short chat moved real BLURT on chain; that is
	// stronger evidence of the trade than a long chat. The review then records
	// which proof admitted it: has_verified_chat stays what the badge says (a
	// conversation), and proven_by_transfer gets its own badge.
	const provenByTransfer =
		!hasVerifiedChat &&
		(await transferProvesCounterparty(client, {
			a: ctx.signer,
			b: subject,
			asOf: ctx.blockTime,
			orderPermlink
		}));
	if (!hasVerifiedChat && !provenByTransfer) {
		return { ok: false, reason: 'no_verified_counterparty' };
	}

	try {
		await client.query(
			`INSERT INTO feedback (
				reviewer, subject, rating, comment, order_permlink,
				created_at, source_trx_id, has_verified_chat,
				order_account, proven_by_transfer
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
			[
				ctx.signer,
				subject,
				rating,
				comment,
				orderPermlink,
				ctx.blockTime,
				ctx.trxId,
				hasVerifiedChat,
				orderAccount,
				provenByTransfer
			]
		);
	} catch (err) {
		if (isUniqueViolation(err)) {
			// Either the source_trx_id is duplicate (replay) or the
			// (reviewer, subject, order_permlink) triple is duplicate
			// (attempted double-review). Both are rejections, not
			// errors — the event log notes which.
			return { ok: false, reason: 'duplicate_feedback' };
		}
		throw err;
	}

	// ─── Repeat trades (reputation/repeatTrades.ts) ──────────────
	// This review may prove the trade it cites (both reviewed each other, and
	// it was completed naming the other): walk the pair's spacing again, both
	// directions. Display only (the ring checks work proof out from the rows
	// themselves), in its own savepoint like the push and the signals below; a
	// pair left unwalked is walked at the next start (healRepeatSpacing).
	if (orderPermlink !== null) {
		await inSavepoint(client, 'feedback_repeat_spacing', () =>
			rewalkPairsOfTrade(client, ctx.signer, subject)
		).catch((err: unknown) => {
			log.warn('repeat_spacing_failed', { err: String((err as Error)?.message ?? err) });
		});
		// What it weighs, now and not only at the next pass: until then it counted
		// in full, and the score jumped up and fell back minutes later. Display
		// only, in its own savepoint too; the pass works it out if this fails.
		await inSavepoint(client, 'feedback_review_trust', () =>
			workOutPairTrust(client, ctx.signer, subject, ctx.blockTime)
		).catch((err: unknown) => {
			log.warn('review_trust_pair_failed', { err: String((err as Error)?.message ?? err) });
		});
	}

	// ─── Web Push enqueue (localized) ───────
	// Enqueue a push notification for `subject` (the reviewed
	// account).  The relay's push-sender worker picks this up on
	// its next tick and fans out to all of subject's subscribed
	// devices.  Failure here is non-fatal: the feedback itself is
	// already recorded; missing a push notification is a UX
	// degradation, not a data loss.
	//
	// Localization: pick the recipient's most-recently-
	// subscribed device's locale (we MAX over created_at so a
	// user switching languages gets new notifications in their
	// new language without losing existing subscriptions).  No
	// matching row → 'en'.  See pushLocalize.ts for the
	// translation table.
	try {
		// v1.5.5 — the enqueue (locale lookup, localized title/body, click path,
		// dedup key) now lives in $indexer/feedbackPushEnqueue, shared with the
		// FAST head-block path so a review notifies in ~5s instead of ~60s.
		//
		// It also fixes a latent bug: this insert carried NO source_trx_id, so
		// the moment a second delivery path existed the two would both insert
		// and the subject would get the review notification TWICE — exactly the
		// chat duplicate fixed in v1.5.5. Both paths now pass the trx id and the
		// partial UNIQUE (account, source_trx_id) collapses them to one.
		// In its own savepoint, so a failed enqueue cannot abort the block
		// transaction and take the stored review with it.
		await inSavepoint(client, 'feedback_push_enqueue', () =>
			enqueueFeedbackPush(client, {
				subject,
				reviewer: ctx.signer,
				rating,
				sourceTrxId: ctx.trxId,
				eventAt: ctx.blockTime
			})
		);
	} catch (err) {
		// Non-fatal — log and continue.  The feedback row is
		// already in.  push_pending failure most likely means the
		// table doesn't exist yet (older indexer DB).
		log.warn('push_enqueue_failed', {
			subject,
			err: String((err as Error)?.message ?? err)
		});
	}

	// ─── Review signals (B, C, D) at this review's block time ─────
	// Advisory (reputation display): evaluated here, on chain time, so every
	// node raises the same flags at the same block (signals.ts). A failure is
	// logged and never rejects the review; its own savepoint keeps the block
	// transaction usable.
	await inSavepoint(client, 'feedback_signals', () =>
		raiseReviewSignals(client, { reviewer: ctx.signer, subject, asOf: ctx.blockTime })
	).catch((err: unknown) => {
		log.warn('review_signals_failed', { err: String((err as Error)?.message ?? err) });
	});

	// ─── ADR-0011 §8: delayed welcome bonus ───────────────────────
	// Feedback submission IS the "trade completed" signal — but
	// only when the feedback cites a specific order owned by the
	// subject.  Without that gate, a Sybil pair could sign mutual
	// positive feedback (no order_permlink) and each extract the
	// 10 BLURT + 10 BP bonus.  The signup invite gates and global
	// daily ceiling deter mass signups, and at the current chain
	// account-creation fee (100 BLURT, read dynamically from
	// condenser_api.get_chain_properties by the relay) the per-
	// pair math is net-negative for the attacker — they spend
	// 200 BLURT in chain fees per pair to extract 20 BLURT + 20
	// BP in bonuses.  The chain fee is witness-controlled,
	// though, and could change in the future; tying the bonus
	// to a real order makes the defense hold regardless of where
	// the fee lands.  Defense-in-depth against fee changes,
	// future bonus increases, and griefing.
	//
	// Requiring `order_permlink` ties the bonus trigger to a real
	// order on the index.  The order_permlink check upstream (in
	// the validation block above) verified that the permlink
	// exists AND was posted by the subject or the reviewer; here we
	// require it to be present at all.
	//
	// Feedback without order_permlink still goes through — there
	// are legitimate use cases (chat-only first contact, post-
	// reputation general feedback).  It just doesn't trigger the
	// welcome bonus.  The FAQ for `welcome_bonus` correctly
	// describes the full path: post an order, complete the trade,
	// counterparty signs feedback citing the order.
	//
	// When the subject (the account being reviewed) has never had
	// a trade marked complete AND this feedback cites a real order
	// owned by them, this is their first.  We atomically flip
	// their first_trade_complete_at and queue two transfers for
	// the relay to broadcast: 10 BLURT liquid + 10 BLURT vesting
	// (which powers up as BP in the recipient's account).
	//
	// Atomic guard: INSERT ... ON CONFLICT DO UPDATE ... WHERE
	// first_trade_complete_at IS NULL returns rowCount=1 iff this
	// is the winning claim — either we created a brand-new row
	// (no prior accounts entry) or we updated an existing row
	// whose first_trade_complete_at was NULL.  rowCount=0 means
	// the row already had a non-NULL first_trade_complete_at —
	// queueing another bonus would be double-rewarding, skip.
	//
	// Why upsert (not just UPDATE): some Morphit users have Blurt
	// accounts predating the indexer's startBlock OR created via
	// channels other than Morphit's relay (blurt-cli, other apps,
	// etc.).  They have no accounts row yet.  A bare UPDATE would
	// return rowCount=0 and the bonus would be silently skipped —
	// inconsistent with the FAQ promise that every account
	// completing a first trade gets the bonus, and inconsistent
	// with the order handler's waived_first_buy path which does
	// the same upsert.  Placeholder values for creator/block_num/
	// trx_id match the order handler's pattern; future cleanup
	// could backfill from chain history.
	//
	// Failure isolation: the welcome bonus is a non-consensus,
	// user-benefit concern. A failure here must not poison the
	// feedback op's transaction state. We open a nested savepoint
	// and roll it back on failure — the feedback INSERT above
	// survives because it's outside this savepoint.
	if (orderPermlink === null) {
		// No order cited — feedback row stays committed, but no
		// bonus trigger.  Skip the savepoint dance entirely.
		return { ok: true };
	}
	// A review admitted through a first-buy WAIVER order (proven trade, from
	// the consensus activation time) never pays the bonus and never uses up the
	// subject's one-time flag: the owner's decision. The order cost nothing,
	// and the bonus is what a relay pays out of its own wallet. (Checked here,
	// not left to the paid-order lookup below: that lookup also matches the
	// subject's own paid order under the same permlink, which did not admit
	// this review.)
	if (citation === 'waived') {
		return { ok: true };
	}
	const bonusSavepoint = 'welcome_bonus_sp';
	await client.query(`SAVEPOINT ${bonusSavepoint}`);
	try {
		// look up the cited order's operator_tag to decide
		// whether THIS instance is the one obligated for the welcome
		// bonus.  If the cited order was attributed to a different
		// operator's instance (or to no operator), THIS indexer still
		// records first_trade_complete_at (global state — kept
		// consistent across the federation so other indexers see the
		// same "this user did their first trade" verdict), but skips
		// the queue insert (only the named operator pays).
		//
		// If the cited order doesn't exist in our orders table at all
		// (e.g. we missed its block, or the order was on a different
		// account), `cited` returns rowCount=0 → treated as "not our
		// instance," no bonus queued.  Conservative.
		// Only the SUBJECT's own PAID order can
		// make this instance's relay pay the bonus. What was wrong: this
		// lookup ignored the fee, so once the citation check passed — even
		// via the REVIEWER's paid order that merely shares the permlink of
		// the subject's free first-buy waiver order — the waiver order's
		// operator_tag (chosen by the subject) decided which relay paid.
		// A free waiver order (or any unpaid one) now resolves to "no tag":
		// no transfer is queued.
		const cited = await client.query<{ operator_tag: string | null }>(
			`SELECT operator_tag FROM orders
			  WHERE account = $1 AND permlink = $2
			    AND fee_status = 'verified'
			    AND fee_method <> 'waived_first_buy'`,
			[subject, orderPermlink]
		);
		const citedOperatorTag =
			cited.rowCount && cited.rowCount > 0 ? cited.rows[0]!.operator_tag : null;
		const isOurInstance =
			ctx.config.instanceOperatorTag !== undefined &&
			citedOperatorTag !== null &&
			citedOperatorTag === ctx.config.instanceOperatorTag;

		// What uses the one-time flag up. From the consensus activation time
		// (2026-10-08 finding): only a review citing the subject's OWN paid
		// order — the trade the bonus is paid for. Before, any reviewed trade
		// did, so a new user whose first trade answered someone else's listing
		// was never paid, whatever they traded later. Earlier blocks keep the
		// old rule, so history replays to the payouts every node already made.
		const citesOwnPaidOrder = (cited.rowCount ?? 0) > 0;
		if (consensusV2Active(ctx.blockTime) && !citesOwnPaidOrder) {
			await client.query(`RELEASE SAVEPOINT ${bonusSavepoint}`);
			return { ok: true };
		}
		const claimed = await client.query(
			`INSERT INTO accounts (
				name, creator, created_block_num, created_block_time,
				created_trx_id, first_trade_complete_at
			) VALUES ($1, '', 0, $2, '', $2)
			ON CONFLICT (name) DO UPDATE
				SET first_trade_complete_at = EXCLUDED.first_trade_complete_at
				WHERE accounts.first_trade_complete_at IS NULL
			RETURNING name`,
			[subject, ctx.blockTime]
		);
		if ((claimed.rowCount ?? 0) > 0 && isOurInstance) {
			// Queue the two transfers. Same timestamp for both so
			// an operator reading the queue sees them as a unit.
			//
			// gated on isOurInstance — see above.
			await client.query(
				`INSERT INTO relay_pending_transfers
				   (recipient, kind, amount_blurt, reason, created_at)
				 VALUES
				   ($1, 'liquid',  10, 'welcome_bonus_liquid',  $2),
				   ($1, 'vesting', 10, 'welcome_bonus_vesting', $2)`,
				[subject, ctx.blockTime]
			);
		} else if ((claimed.rowCount ?? 0) > 0 && !isOurInstance) {
			// record the skip so operators
			// have an audit trail.  This branch fires when:
			// the user genuinely just completed their first trade
			// (accounts row flipped), AND that trade was attributed
			// to a different operator's instance (or no operator).
			// Welcome bonus belongs to the named operator, not us.
			// All fields are public chain data — no PII.
			log.info('welcome_bonus_skipped_other_instance', {
				reason: citedOperatorTag === null ? 'cited_order_no_tag' : 'cited_order_tag_mismatch',
				subject,
				order_permlink: orderPermlink,
				cited_operator_tag: citedOperatorTag,
				our_tag: ctx.config.instanceOperatorTag ?? null,
				trx_id: ctx.trxId,
				block_num: ctx.blockNum
			});
		}
		await client.query(`RELEASE SAVEPOINT ${bonusSavepoint}`);
	} catch (err) {
		// Roll back just the welcome-bonus work. The feedback INSERT
		// above stays committed in the outer transaction.
		await client.query(`ROLLBACK TO SAVEPOINT ${bonusSavepoint}`);
		log.error('welcome_bonus_trigger_failed', { subject }, err);
	}

	return { ok: true };
};

export default handle;
