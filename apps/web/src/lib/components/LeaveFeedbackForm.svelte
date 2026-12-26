<script lang="ts">
	/** False until this surface's profile hydrate has completed once.
	 *  v1.8.13 — while false, identity labels render a neutral placeholder
	 *  instead of asserting @account + identicon and then rewriting themselves.
	 *  An identity that visibly changes is indistinguishable from a swap attack. */
	let profilesHydrated = $state(false);
	/**
	 * LeaveFeedbackForm — inline UI for leaving feedback on a trade.
	 *
	 * Used on /my/orders as a disclosure under each live order, so
	 * the user can mark a trade complete and review their counterparty.
	 * Per ADR-0011 §8, feedback submission IS the trade-complete
	 * signal — there's no separate "mark complete" step.
	 *
	 * Signed with the posting key (not active), so no password
	 * prompt. Just the form → broadcast → callback pattern.
	 *
	 * Side effect: after the user's FIRST successful feedback
	 * broadcast ever on this account, we also fire Post A (the
	 * automatic "I joined Morphit" announcement to the community).
	 * A localStorage flag prevents redundant broadcasts on
	 * subsequent feedback; the chain-side permlink is
	 * account-keyed so even without the flag a retry would land
	 * as an edit, not a duplicate post.
	 */

	import { _ } from 'svelte-i18n';
	import { browser } from '$app/environment';
	import { onMount } from 'svelte';
	import BusyButton from '$components/BusyButton.svelte';
	import IdentityLabel from '$components/IdentityLabel.svelte';
	import { getProfileCached } from '$lib/indexer/profileCache';
	import type { ProfileResponse } from '@morphit/indexer-client';
	import { extractLabelPropsFromProfile } from '$lib/indexer/profileProps';
	import { getReputationReceipt } from '$lib/indexer/client';
	import NewTraderChip from '$lib/components/NewTraderChip.svelte';
	import TradeRepCluster from '$lib/components/TradeRepCluster.svelte';
	import { fetchAccountKeys } from '$blurt/accountKeys';
	import { resolveOrigin, MORPHIT_INDEXER_ORIGIN } from '$net/config';
	import StatusLine from '$components/StatusLine.svelte';
	import ProtectedTextarea from '$components/ProtectedTextarea.svelte';
	import PrivateKeyWarningModal from '$components/PrivateKeyWarningModal.svelte';
	import WriteBlockedReadOnly from '$components/WriteBlockedReadOnly.svelte';
	import { identity, isPairedReadOnly } from '$stores/identity';
	import {
		broadcastFeedback,
		validateFeedback,
		FeedbackValidationError
	} from '$blurt/ops/feedback';
	import { noteFeedbackGiven } from '$lib/feedback/optimisticFeedbackGiven';
	import { rememberSentReview } from '$lib/feedback/sentReviews';
	import { broadcastOrderComplete } from '$blurt/ops/order';
	import { sendReviewAndCompletion } from '$lib/feedback/reviewAndComplete';
	import { announceSettledElsewhere } from '$lib/chat/settledElsewhere';
	import { runtimeSettledElsewhereDeps } from '$lib/chat/settledElsewhereRuntime';
	import { getUserBlurtAccount } from '$blurt/ops/profile';
	import { broadcastErrorMessage } from '$blurt/broadcastErrorClass';
	import { publishFirstTradePost } from '$lib/syndication/publish';
	import { isFirstTradeAnnounceEnabled } from '$lib/utils/syndicationPrefs';
	import { redactPrivateKeys, type PrivateKeyMatch } from '$lib/security/privateKeyDetector';
	import { saveDraft, loadDraftWithMeta, clearDraft } from '$lib/drafts';
	import { get } from 'svelte/store';

	interface Props {
		/** The user's order this feedback is linked to. Recorded
		 *  in the op's order_permlink field for the indexer. */
		orderPermlink: string;
		/** Optional: pre-populate the counterparty (subject) field.
		 *  Used by call sites that already know who the user is
		 *  reviewing — e.g. the pending-feedback reminder banner
		 *  knows the counterparty from the chain feedback record.
		 *  When provided WITHOUT lockSubject, the field is still
		 *  editable so users can correct typos; WITH lockSubject it
		 *  is shown read-only. */
		prefillSubject?: string;
		/** when true, the subject is a provably-derived trade
		 *  partner (from the order's on-chain counterparties) and is
		 *  rendered LOCKED — a prominent read-only @handle instead of a
		 *  free-text input — so there's no ambiguity about who is being
		 *  reviewed and no way to redirect the stars to another account.
		 *  Requires prefillSubject to be set. */
		lockSubject?: boolean;
		/** v1.5.5 — set ONLY when the CURRENT USER owns `orderPermlink`, in
		 *  which case submitting also marks that order complete
		 *  (morphit_order_complete_v1), naming the reviewed subject as the
		 *  counterparty so BOTH sides get trade credit.
		 *
		 *  WHY: the my/orders button literally reads "Mark complete / review"
		 *  and the chat panel is headed "Mark this trade complete" — but
		 *  neither ever broadcast the completion, so a settled trade sat
		 *  "Live" forever, stayed in the orderbook, kept its Cancel button and
		 *  counted 0 in the Paid pill. The maintainer hit exactly this.
		 *
		 *  The CALLER asserts ownership because only it knows: my/orders lists
		 *  nothing but the user's own orders, and the chat resolves the order's
		 *  real owner (`orderIsMine`). The handler is owner-only regardless, so
		 *  a wrong caller just wastes an op rather than griefing anyone. */
		completeOwnedOrder?: boolean;
		/** Called on successful broadcast with the trx_id. Parent
		 *  typically refetches its list and closes the disclosure. */
		onSuccess?: (result: { trx_id: string }) => void;
		/** Called when the user dismisses the form. */
		onCancel?: () => void;
		/** v1.21.17 — a review sent earlier that did not count and can now be
		 *  sent again: the form opens with its stars and words (a saved draft,
		 *  if any, still wins). */
		resend?: { rating: 1 | 2 | 3 | 4 | 5; comment: string | null } | null;
		/** v1.24.14: the star tapped on the way here (the "How did your trade
		 *  go?" bar): picked, also over an older draft, whose words stay. */
		pickedStars?: 1 | 2 | 3 | 4 | 5 | null;
	}

	let {
		orderPermlink,
		prefillSubject,
		lockSubject = false,
		completeOwnedOrder = false,
		onSuccess,
		onCancel,
		resend = null,
		pickedStars = null
	}: Props = $props();

	/** v1.24.10: the heading says what the button will do. It used to read
	 *  "Mark this trade complete" for everyone, though only the order's owner
	 *  can complete an order — the other side (often the one who just paid)
	 *  was asked to complete a trade it could not, and said no. With a known
	 *  trade partner: "Complete & rate @peer" for the owner, "Rate @peer"
	 *  for the other side. Without one (the free-type form) the old heading. */
	const headingText = $derived(
		lockSubject && prefillSubject
			? completeOwnedOrder
				? ($_('feedback.form.heading_complete_rate', {
						values: { peer: prefillSubject }
					}) as string)
				: ($_('feedback.form.heading_rate', { values: { peer: prefillSubject } }) as string)
			: ($_('feedback.form.heading') as string)
	);

	// localStorage key — once set, we skip the Post A broadcast for
	// subsequent feedback. The flag is keyed by account so switching
	// between accounts on the same device works correctly.
	const POST_A_FLAG_KEY_PREFIX = 'morphit.syndication.firstTradeFired.';

	const reviewerAccount = getUserBlurtAccount();

	// `subject` is seeded from `prefillSubject` once on mount.
	// The form is unmounted/remounted between feedback flows;
	// there is no UI path that updates `prefillSubject` while
	// the form is rendered.
	// svelte-ignore state_referenced_locally
	let subject = $state(prefillSubject ?? '');
	// v1.5.0 — enrich the "You're reviewing" box with the counterparty's
	//  avatar, display name (@handle), and truncated posting key. Fetched from
	//  the same-origin indexer; stale results are ignored; NO reputation is
	//  shown (it mustn't bias the review).
	let subjectProfile = $state<ProfileResponse | null>(null);
	/** False until the counterparty's profile has resolved.
	 *  v1.8.13 — the review form shows WHO you are about to rate; asserting
	 *  `@account` + identicon and then rewriting it is the identity swap the maintainer
	 *  objected to, and this is a particularly bad place for it. */
	let subjectProfileResolved = $state(false);

	let subjectPostingKey = $state<string | null>(null);
	let subjectIsNewTrader = $state(false);
	/** v1.24.12: the subject's reputation line (stars, reviews, trades), as on
	 *  an order card; null until known. */
	let subjectRep = $state<{ trades: number; score: number | null; ratings: number } | null>(null);
	let subjectFetchSeq = 0;
	const subjectLabelProps = $derived(extractLabelPropsFromProfile(subjectProfile));
	$effect(() => {
		const acct = subject.trim();
		if (!acct) {
			subjectProfile = null;
			subjectPostingKey = null;
			subjectIsNewTrader = false;
			subjectRep = null;
			return;
		}
		const seq = ++subjectFetchSeq;
		void (async () => {
			try {
				const [profile, keys, rep] = await Promise.all([
					getProfileCached(acct),
					fetchAccountKeys(resolveOrigin(MORPHIT_INDEXER_ORIGIN), acct),
					getReputationReceipt(acct)
				]);
				if (seq !== subjectFetchSeq) return;
				subjectProfile = profile;
				subjectProfileResolved = true;
				subjectPostingKey = keys?.posting?.key_auths?.[0]?.[0] ?? null;
				// New-trader pill (NO reputation score): the orderbook's "< 4
				// trades" rule, from the receipt's trade count — as in
				// ConversationView. (count_total counts reviews, including ones the
				// indexer excluded as fraud.)
				subjectIsNewTrader = rep.ok ? (rep.data.summary.trade_count ?? 0) < 4 : false;
				subjectRep = rep.ok
					? {
							trades: rep.data.summary.trade_count ?? 0,
							score: rep.data.summary.reputation_score ?? null,
							ratings: rep.data.summary.count_included
						}
					: null;
			} catch {
				if (seq !== subjectFetchSeq) return;
				subjectProfile = null;
				subjectPostingKey = null;
				subjectIsNewTrader = false;
				subjectRep = null;
			}
		})();
	});
	let rating: 1 | 2 | 3 | 4 | 5 | null = $state(null);
	/** Star index (1–5) currently hovered/focused, 0 when none. Drives
	 *  the gold fill-on-hover preview; never persisted. */
	let hoverRating = $state(0);
	let comment = $state('');
	let submitting = $state(false);
	/** The completion of this order already reached the chain from this form
	 *  (its review then failed): a retry sends only the review. */
	let completionSent = false;
	let errorMessage = $state('');

	// ─── Private-key protection ────────────────────────────────────
	/** Current detector matches on `comment`. Kept in sync via the
	 *  ProtectedTextarea's onDetect callback. */
	let keyMatches: readonly PrivateKeyMatch[] = $state([]);
	/** True while the warning modal is visible. */
	let showKeyWarning = $state(false);
	/** Per-mount flag: once the user has chosen "send anyway" at
	 *  least once, we don't pester them with the modal again for
	 *  this form instance. They've acknowledged the risk; the
	 *  redaction at submit-time still applies. */
	let userAckedKeyWarning = $state(false);

	// Derived live errors for the fields. Silent (no kind=warn) until
	// the user has interacted — we don't want to scream at someone
	// who just opened the form.
	let subjectTouched = $state(false);

	const commentError = $derived.by(() => {
		// Validate once there's actual content to validate. The
		// ProtectedTextarea doesn't expose a blur hook, so we
		// can't use the "touched on blur" pattern — falling back
		// to "any content" is fine because an empty comment is
		// always valid anyway.
		if (comment.length === 0) return '';
		try {
			validateFeedback(reviewerAccount ?? 'unknown', {
				subject: subject || 'placeholder',
				rating: 5,
				comment
			});
			return '';
		} catch (err) {
			if (err instanceof FeedbackValidationError) {
				if (err.code === 'comment_too_long' || err.code === 'comment_forbidden_char') {
					return $_(`feedback.error.${err.code}`) as string;
				}
			}
			return '';
		}
	});

	const subjectError = $derived.by(() => {
		if (!subjectTouched) return '';
		if (subject.length === 0) return '';
		if (!reviewerAccount) return '';
		try {
			validateFeedback(reviewerAccount, {
				subject,
				rating: 5
			});
			return '';
		} catch (err) {
			if (err instanceof FeedbackValidationError) {
				if (err.code === 'subject_invalid' || err.code === 'self_review') {
					return $_(`feedback.error.${err.code}`) as string;
				}
			}
			return '';
		}
	});

	const canSubmit = $derived(
		reviewerAccount !== null &&
			subject.length > 0 &&
			subjectError === '' &&
			rating !== null &&
			commentError === '' &&
			!submitting
	);

	/** Key-specific flag lookup. Returns true if Post A has
	 *  already been fired for this account on this device. */
	function postAAlreadyFired(account: string): boolean {
		if (!browser) return true;
		try {
			return window.localStorage.getItem(POST_A_FLAG_KEY_PREFIX + account) === '1';
		} catch {
			// Privacy Mode or storage-denied. Safer to skip Post A
			// than to re-fire every submission.
			return true;
		}
	}

	function markPostAFired(account: string): void {
		if (!browser) return;
		try {
			window.localStorage.setItem(POST_A_FLAG_KEY_PREFIX + account, '1');
		} catch {
			// Best effort. The chain-side permlink dedup is the
			// real correctness guarantee.
		}
	}

	/** onDetect callback from ProtectedTextarea. Updates our local
	 *  match state; if matches are present AND the user hasn't
	 *  already acknowledged the warning, pop the modal next time
	 *  they try to submit. We don't pop here — that would be
	 *  jarring mid-type. The pop happens only on submit. */
	function handleKeyDetect(matches: readonly PrivateKeyMatch[]): void {
		keyMatches = matches;
		// If the user edits out all keys (matches empty), reset
		// the ack flag so the next newly-pasted key re-triggers
		// the warning.
		if (matches.length === 0) {
			userAckedKeyWarning = false;
		}
	}

	// ─── Draft persistence ─────────────────────────────────────────
	// Keyed by orderPermlink so feedback-in-progress for different
	// orders doesn't clobber each other. The user can have multiple
	// orders in /my/orders; each opens its own inline form.
	const DRAFT_KEY = $derived(`feedback.${orderPermlink}`);
	let draftSavedAt = $state<Date | null>(null);
	let draftSaveTimeout: ReturnType<typeof setTimeout> | null = null;

	interface FeedbackDraft {
		subject: string;
		rating: 1 | 2 | 3 | 4 | 5 | null;
		comment: string;
	}

	function draftHasContent(d: FeedbackDraft): boolean {
		return d.subject.length > 0 || d.rating !== null || d.comment.length > 0;
	}

	function formatDraftAge(since: Date): string {
		const diff = Date.now() - since.getTime();
		const minutes = Math.floor(diff / 60_000);
		if (minutes < 1) return '<1m';
		if (minutes < 60) return `${minutes}m`;
		const hours = Math.floor(minutes / 60);
		if (hours < 24) return `${hours}h`;
		const days = Math.floor(hours / 24);
		return `${days}d`;
	}

	function discardDraft(): void {
		clearDraft(DRAFT_KEY);
		draftSavedAt = null;
		// v1.5.0 — keep the locked/prefilled counterparty so the "You're
		// reviewing" box never dead-ends after a discard (Requirement: the box must
		// always hold a counterparty). Only the draft's rating + comment go.
		subject = prefillSubject ?? '';
		rating = null;
		comment = '';
		subjectTouched = false;
	}

	onMount(() => {
		const saved = loadDraftWithMeta<FeedbackDraft>(DRAFT_KEY);
		if (saved && draftHasContent(saved.value)) {
			subject = saved.value.subject;
			rating = saved.value.rating;
			comment = saved.value.comment;
			draftSavedAt = new Date(saved.meta.savedAt);
		} else if (resend) {
			rating = resend.rating;
			comment = resend.comment ?? '';
		}
		if (pickedStars !== null) rating = pickedStars;

		return () => {
			if (draftSaveTimeout) clearTimeout(draftSaveTimeout);
		};
	});

	$effect(() => {
		// Subscribe to every persisted field.
		void subject;
		void rating;
		void comment;
		// Don't re-save while broadcasting — we either succeed
		// (and clear) or fail (and keep the last editing snapshot).
		if (submitting) return;

		if (draftSaveTimeout) clearTimeout(draftSaveTimeout);
		draftSaveTimeout = setTimeout(() => {
			// Per Finding R7: redact private keys from the comment
			// before persisting.  A user who types or pastes a key
			// then closes the browser without submitting would
			// otherwise leave the key in localStorage indefinitely.
			// In-memory `comment` is unchanged — only the persisted
			// copy is sanitized.
			const safeComment = comment.length > 0 ? redactPrivateKeys(comment) : comment;
			const snap: FeedbackDraft = { subject, rating, comment: safeComment };
			if (draftHasContent(snap)) {
				saveDraft(DRAFT_KEY, snap);
			}
		}, 500);
	});

	async function submit(): Promise<void> {
		if (!canSubmit || rating === null || !reviewerAccount) return;

		// Private-key gate: if the comment contains a detected key
		// AND the user hasn't already chosen "send anyway" this
		// session, show the warning modal instead of broadcasting.
		if (keyMatches.length > 0 && !userAckedKeyWarning) {
			showKeyWarning = true;
			return;
		}

		submitting = true;
		errorMessage = '';
		const state = get(identity);
		if (state.state !== 'unlocked') {
			errorMessage = $_('feedback.error.locked') as string;
			submitting = false;
			return;
		}

		// Redact any private-key material before broadcast. This is
		// the final line of defense — even if the user dismissed the
		// warning or the warning somehow didn't fire, nothing
		// sensitive leaves the client.
		const outgoingComment = comment.length > 0 ? redactPrivateKeys(comment) : '';
		// Narrowed above (submit returns early when it is null); kept for the
		// closure below, where TypeScript cannot see the narrowing.
		const chosenRating: number = rating;

		try {
			// The completion goes FIRST: from the consensus activation time
			// (2026-11-01) a review citing this order is accepted only when the
			// pair traded on it, and the completion naming `subject` is that
			// proof when they chatted in another thread. See reviewAndComplete.ts.
			// A completion already sent by an earlier attempt of this form (its
			// review failed) is not sent again.
			const { review: result, completed } = await sendReviewAndCompletion(
				{
					sendCompletion: () => broadcastOrderComplete(state.live, orderPermlink, subject),
					onCompleted: () => {
						// the trade is settled WITH `subject`; tell every
						// OTHER inquirer on this order so they aren't left hanging.
						// Fire-and-forget + best-effort: the completion is already
						// on-chain, and the auto-reply must never block or fail the
						// submit. Gated to owner-completes (completeOwnedOrder), and the
						// announcer excludes `subject` (the trader we chose) itself.
						if (reviewerAccount) {
							void announceSettledElsewhere(
								runtimeSettledElsewhereDeps(reviewerAccount, () => state.live),
								{ orderPermlink, counterparty: subject, me: reviewerAccount, live: state.live }
							);
						}
					},
					onCompletionFailed: (err) =>
						console.warn('[feedback] order-complete broadcast failed:', orderPermlink, err),
					sendReview: () =>
						broadcastFeedback(state.live, {
							subject,
							rating: chosenRating,
							comment: outgoingComment.length > 0 ? outgoingComment : undefined,
							order_permlink: orderPermlink
						})
				},
				completeOwnedOrder && !completionSent
			);
			if (completed) completionSent = true;
			// Successful broadcast. Fire Post A if this is the first
			// feedback ever for this account on this device AND the
			// user hasn't disabled auto-announce in Settings.
			if (!postAAlreadyFired(reviewerAccount)) {
				markPostAFired(reviewerAccount);
				if (isFirstTradeAnnounceEnabled()) {
					// Fire-and-forget. The post is idempotent (account-
					// keyed permlink), so even a concurrent broadcast
					// from another device just becomes an edit.
					void publishFirstTradePost(state.live, { seller: subject });
				}
				// Note: when the user has disabled auto-announce, we
				// still markPostAFired to avoid re-checking on every
				// subsequent feedback they leave.  Re-enabling the
				// setting later won't retroactively post — that's the
				// right semantics (announcing a long-past first trade
				// would be weird).
			}
			// Broadcast succeeded — drop the draft. The form
			// typically gets closed by the parent via onSuccess
			// (it removes this component from the tree), but
			// belt-and-suspenders: clear first.
			clearDraft(DRAFT_KEY);
			draftSavedAt = null;
			// record the just-landed feedback optimistically so
			// the chat inbox flips this peer's card from the green "Leave feedback"
			// prompt to the ★ rating immediately, without waiting for the durable
			// /feedback-given fetch to catch up. rating + reviewerAccount are
			// non-null here (submit early-returns otherwise, line ~355).
			if (rating !== null && reviewerAccount) {
				// v1.21.17 — kept on this device too, so a reload neither loses
				// the stars nor asks for the review again while the indexers
				// have not taken it (or refused it: the chat then says so).
				rememberSentReview({
					reviewer: reviewerAccount,
					subject,
					order_permlink: orderPermlink,
					rating,
					comment: outgoingComment.length > 0 ? outgoingComment : null,
					trx_id: result.trx_id,
					sent_at: new Date().toISOString()
				});
				noteFeedbackGiven({
					id: -1,
					reviewer: reviewerAccount,
					subject,
					rating,
					comment: outgoingComment.length > 0 ? outgoingComment : null,
					order_permlink: orderPermlink,
					created_at: new Date().toISOString(),
					source_trx_id: result.trx_id,
					responses: []
				});
			}
			onSuccess?.({ trx_id: result.trx_id });
		} catch (err) {
			console.warn('[LeaveFeedbackForm] broadcast failed:', err);
			if (err instanceof FeedbackValidationError) {
				// Feedback-DOMAIN validation (user input) keeps its specific copy;
				// an unexpected code falls to the shared resolver rather than a
				// bare "broadcast failed".
				const VALIDATION_CODES = new Set([
					'subject_invalid',
					'self_review',
					'comment_too_long',
					'comment_forbidden_char'
				]);
				errorMessage = VALIDATION_CODES.has(err.code)
					? ($_(`feedback.error.${err.code}`) as string)
					: broadcastErrorMessage($_, err, getUserBlurtAccount() ?? '');
			} else {
				// Every broadcast / chain / transport / key error → the SAME
				// exhaustive, actionable copy used everywhere (common.broadcast_err),
				// so a feedback failure names the exact problem + fix, not "broadcast
				// failed, try again".
				errorMessage = broadcastErrorMessage($_, err, getUserBlurtAccount() ?? '');
			}
		} finally {
			submitting = false;
		}
	}
</script>

<div
	class="rounded-xl border-2 border-ink-200 bg-white p-3 dark:border-ink-700 dark:bg-ink-900"
	role="group"
	aria-label={$_('feedback.form.aria_label')}
>
	{#if $isPairedReadOnly}
		<!-- Paired-readonly session (ADR-0022 QR-pair, Option A).
		     Feedback ops sign with the posting key, which lives on
		     the user's phone for QR-paired sessions.  Show the
		     WriteBlocked affordance with a phone deep-link to the
		     counterparty's profile (where they can leave feedback
		     on their phone). -->
		<WriteBlockedReadOnly variant="feedback" peer={subject || prefillSubject || null} />
	{:else}
		{#if draftSavedAt}
			<!-- Compact restore line: muted prose above the heading with
			     an inline Discard link. Intentionally less prominent
			     than the /post banner — this form is itself an inline
			     disclosure inside /my/orders, so a full banner would
			     out-weight the parent card. -->
			<p
				class="mb-2 flex items-center justify-between gap-2 text-xs text-ink-600 dark:text-ink-300"
				role="status"
				aria-live="polite"
			>
				<span>
					{$_('post_order.draft.restored_banner', {
						values: { age: formatDraftAge(draftSavedAt) }
					})}
				</span>
				<button
					type="button"
					class="flex-none text-xs font-semibold text-ink-700 underline decoration-dotted underline-offset-2 hover:text-red-600 hover:no-underline focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 dark:text-ink-200"
					onclick={discardDraft}
				>
					{$_('post_order.draft.discard')}
				</button>
			</p>
		{/if}
		<p class="mb-2 font-semibold" data-testid="feedback-form-heading">{headingText}</p>
		<p class="mb-3 text-xs text-ink-600 dark:text-ink-300">
			{$_('feedback.form.subheading')}
		</p>

		<!-- Subject: counterparty account name -->
		{#if lockSubject}
			<!-- provably-derived trade partner — read-only, prominent,
		     no way to redirect the review to another account. -->
			<div class="mb-3">
				<span class="mb-1 block text-sm font-semibold">
					{$_('feedback.form.subject_locked_label')}
				</span>
				<div
					class="w-full rounded-xl border border-ink-200 bg-ink-50 px-3 py-2 text-sm font-semibold text-ink-900 dark:border-ink-700 dark:bg-ink-800/40 dark:text-ink-50"
				>
					<div class="flex flex-wrap items-center gap-x-2 gap-y-1">
						<IdentityLabel
							pending={!subjectProfileResolved}
							account={subject}
							displayName={subjectLabelProps.displayName}
							avatarSvg={subjectLabelProps.avatarSvg}
							avatarDataUri={subjectLabelProps.avatarDataUri}
							publicKeyString={subjectPostingKey ?? undefined}
						/>
						{#if subjectIsNewTrader}
							<NewTraderChip />
						{/if}
						{#if subjectRep}
							<TradeRepCluster
								tradeCount={subjectRep.trades}
								rating={subjectRep.score}
								ratingCount={subjectRep.ratings}
							/>
						{/if}
					</div>
				</div>
			</div>
		{:else}
			<label class="mb-3 block">
				<span class="mb-1 block text-sm font-semibold">
					{$_('feedback.form.subject_label')}
				</span>
				<input
					type="text"
					inputmode="text"
					autocomplete="off"
					autocorrect="off"
					autocapitalize="off"
					spellcheck="false"
					bind:value={subject}
					maxlength="16"
					onblur={() => (subjectTouched = true)}
					placeholder={$_('feedback.form.subject_placeholder') as string}
					class="w-full rounded-xl border border-ink-200 bg-white px-3 py-2 font-mono text-sm focus:outline-none dark:border-ink-700 dark:bg-ink-900"
					disabled={submitting}
				/>
			</label>
			{#if subjectError}
				<StatusLine kind="warn">{subjectError}</StatusLine>
			{/if}
		{/if}

		<!-- Rating: 5-star buttons -->
		<fieldset class="mb-3">
			<legend class="mb-1 block text-sm font-semibold">
				{$_('feedback.form.rating_label')}
			</legend>
			<div class="flex gap-2">
				{#each [1, 2, 3, 4, 5] as n}
					{@const active = (hoverRating || rating || 0) >= n}
					<button
						type="button"
						aria-label={$_('feedback.form.rating_n_stars', { values: { n } }) as string}
						aria-pressed={rating === n}
						onclick={() => (rating = n as 1 | 2 | 3 | 4 | 5)}
						onmouseenter={() => (hoverRating = n)}
						onmouseleave={() => (hoverRating = 0)}
						onfocus={() => (hoverRating = n)}
						onblur={() => (hoverRating = 0)}
						disabled={submitting}
						class="h-10 w-10 rounded-xl border-2 bg-transparent text-lg transition active:scale-[0.95] {active
							? 'border-amber-400 text-amber-400'
							: 'border-ink-200 text-ink-400 hover:border-amber-400 hover:text-amber-400 dark:border-ink-700 dark:text-ink-500'}"
					>
						{active ? '★' : '☆'}
					</button>
				{/each}
			</div>
		</fieldset>

		<!-- Comment: optional textarea with in-corner counter -->
		<label class="mb-3 block">
			<span class="mb-1 block text-sm font-semibold">{$_('feedback.form.comment_label')}</span>
			<ProtectedTextarea
				bind:value={comment}
				name="feedback-comment"
				onDetect={handleKeyDetect}
				rows={3}
				maxlength={1024}
				showCounter
				counterMode="codepoint"
				counterLimit={256}
				placeholder={$_('feedback.form.comment_placeholder') as string}
				disabled={submitting}
			/>
		</label>
		{#if commentError}
			<StatusLine kind="warn">{commentError}</StatusLine>
		{/if}

		{#if errorMessage}
			<StatusLine kind="warn">{errorMessage}</StatusLine>
		{/if}

		<!-- t155: "let's put the 'Submit feedback' and 'Cancel' buttons side by
	     side with the cancel button on the left if possible, or underneath if on
	     mobile and there isn't enough room for side by side."
	
	     DOM order is Cancel → Submit, which gives `sm:flex-row` exactly that:
	     Cancel left, Submit right. On narrow screens `flex-col-reverse` stacks
	     them with SUBMIT ON TOP — the primary action stays first under the thumb
	     and the reading order matches what was there before, so nothing jumps for
	     existing users. `sm:justify-end` keeps the pair anchored to the form's
	     right edge rather than stretched across it.
	
	     Cancel keeps its `ghost` hover fill; Submit moves primary → secondary,
	     which IS "green border with green text" plus a hover — Requirement: the 'Submit
	     feedback' button uses a green border with green text, and both buttons get a hover
	     effect. No new variant needed; both already exist. -->
		<div class="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
			<BusyButton variant="ghost" disabled={submitting} onclick={onCancel}>
				{$_('common.cancel')}
			</BusyButton>
			<BusyButton
				variant="secondary"
				busy={submitting}
				busyLabel={$_('feedback.form.submitting') as string}
				disabled={!canSubmit}
				onclick={submit}
			>
				{$_('feedback.form.submit')}
			</BusyButton>
		</div>
	{/if}
</div>

{#if showKeyWarning}
	<PrivateKeyWarningModal
		matches={keyMatches}
		onEdit={() => {
			showKeyWarning = false;
			// Don't set the ack — user chose to edit, not to
			// bypass. Next submit will re-check and re-pop if
			// the keys are still there.
		}}
		onSendAnyway={() => {
			showKeyWarning = false;
			userAckedKeyWarning = true;
			// Retry the submit path now that the gate is lifted.
			// The broadcast itself runs redactPrivateKeys() so
			// the outbound text is still sanitized.
			void submit();
		}}
	/>
{/if}
