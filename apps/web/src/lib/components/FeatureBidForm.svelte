<script lang="ts">
	/**
	 * FeatureBidForm — inline UI for bidding on a featured slot.
	 *
	 * Used on /my/orders as a disclosure under each live order,
	 * and on the post-order success flow as an "also feature
	 * this?" upsell. Emits a callback on success so the parent
	 * can refetch (or push a toast, or navigate).
	 *
	 * Design choices:
	 *   - Hours picker is a 4-option chip ladder (1, 6, 24, 72)
	 *     because a free-entry input would invite 168 here and
	 *     0.5 there and we don't need either edge case in the UI.
	 *     Power users can broadcast the op directly; the UI
	 *     caters to the 95% case.
	 *   - Live BLURT cost preview updates as the user picks
	 *     hours.
	 *   - Password gathered inline with the same JIT pattern as
	 *     /post — we never persist the password, and the
	 *     plaintext active key only exists inside the
	 *     useActiveKey callback.
	 *   - The bid's BLURT moves with the op whatever the indexer
	 *     decides, and a refused bid's BLURT is not returned. So
	 *     before signing the form checks the order is live and
	 *     fee-verified and how the bid ranks against the visible
	 *     slots (bidOutlook), and after broadcasting it waits for
	 *     the indexer's record of the bid (bidVerdict) before the
	 *     parent says "featured".
	 */

	import { get } from 'svelte/store';
	import { _ } from 'svelte-i18n';
	import BusyButton from '$components/BusyButton.svelte';
	import { identity, liveIdentity } from '$stores/identity';
	import { runWithActiveKey } from '$crypto/runWithActiveKey';
	import UnlockActiveKeyModal from '$components/UnlockActiveKeyModal.svelte';
	import PasswordScope from '$components/PasswordScope.svelte';
	import sodium from 'libsodium-wrappers-sumo';
	import { broadcastFeatureBid } from '$blurt/ops/featureBid';
	import {
		ChainRejectedError,
		BroadcastUnavailableError,
		PaymentNotSentError,
		PaymentUnclearError
	} from '$blurt/broadcastTransport';
	import PaymentCheckingNote from '$components/PaymentCheckingNote.svelte';
	import { classifyChainReason } from '$blurt/broadcastErrorClass';
	import { getInstanceSnapshot } from '$stores/instance';
	import { resolveFeeRecipient } from '$lib/orders/fee';
	import { getUserBlurtAccount } from '$blurt/ops/profile';
	import FeaturedBidHistory from '$components/FeaturedBidHistory.svelte';
	import StatusLine from '$components/StatusLine.svelte';
	import { findOrder, getFeaturedBidHistory, getFeaturedOrderbook } from '$lib/indexer/client';
	import {
		bidOutlook,
		bidVerdict,
		type BidOutlook,
		type BidVerdict
	} from '$lib/orders/featureBidCheck';
	/** The message for each reason a bid is not sent (literal keys, so the
	 *  dead-key gate sees them). */
	const BLOCKED_KEY = {
		not_found: 'feature_bid.blocked_not_found',
		not_live: 'feature_bid.blocked_not_live',
		fee_not_verified: 'feature_bid.blocked_fee_not_verified'
	} as const;
	import { formatDayMonthTime } from '$i18n/formatters';
	import type { FeaturedBidHistoryEntry } from '@morphit/indexer-client';
	import { onMount } from 'svelte';
	import { symbolAmountToUsd } from '$lib/prices';
	import { fetchFxRates, usdToFiat } from '$lib/orders/fx';
	import { formatFiat } from '$i18n/formatters';
	import { userPreferences } from '$stores/userPreferences';
	import { resolveOrigin, MORPHIT_INDEXER_ORIGIN } from '$net/config';
	import type { FxResponse } from '@morphit/indexer-client';
	import { MAX_FEATURED_SLOTS } from '$lib/orders/featuredSlots';
	import { chainFee } from '$stores/chainFee';
	import { watchLiquidBlurt, type LiquidBlurt } from '$lib/balance/liquidBlurt';
	import { featureBidCost, payableWith } from '$lib/balance/payable';

	interface Props {
		/** Permlink of the order to promote. Must be a live order
		 *  owned by the current signer — enforced on-chain by the
		 *  indexer handler, but the parent UI should already have
		 *  filtered to live-owned. */
		orderPermlink: string;
		/** Per-hour BLURT rate from config. Default 50 matches the
		 *  indexer's `MORPHIT_INDEXER_FEATURE_FEE_BLURT_PER_HOUR`
		 *  default. Surfacing this as a prop lets the parent
		 *  override if it has fresher config data. */
		feeBlurtPerHour?: number;
		/** Called once the bid is broadcast AND the indexer's record of it was
		 *  awaited: `verdict` says whether it shows now, starts later, waits
		 *  for a free slot, or is not recorded yet ('pending'). */
		onSuccess?: (result: { trx_id: string; blurtPaid: number; verdict: BidVerdict }) => void;
		/** Called when the user dismisses the form without bidding. */
		onCancel?: () => void;
	}

	let { orderPermlink, feeBlurtPerHour = 50, onSuccess, onCancel }: Props = $props();

	/** v1.8.15 — posting-only sessions hold no active key, so the
	 *  Morphit-password path below dead-ends. When false we render the SAME
	 *  <UnlockActiveKeyModal> the "Pay now" flow uses, so the user pastes their
	 *  Active key (WIF) — and their Morphit password if they keep it — right here. */
	const hasActiveKey = $derived(($liveIdentity?.activePublicKey ?? null) !== null);

	// The indexer enforces MIN_HOURS=6 (featureBid handler): a bid below 6h is
	// rejected on-chain, so offering 1h here just produced a confusing
	// "couldn't place your bid". Options start at the real minimum.
	const HOURS_OPTIONS = [6, 24, 72] as const;
	let selectedHours: (typeof HOURS_OPTIONS)[number] = $state(24);
	let password = $state('');
	let submitting = $state(false);
	/** Broadcast/signing error (locked, identity mismatch, generic failure).
	 *  shown in red directly UNDER the password field (was a warn
	 *  line at the card bottom, which read as disconnected from the action
	 *  that failed). */
	let errorMessage = $state('');
	/** Password-specific error (bad/empty password) — shown in red right
	 *  under the field, alongside {@link errorMessage}. */
	let passwordError = $state('');
	/** The signing account, so the label can read "Your @account password"
	 *  and the user knows exactly whose password unlocks the active key. */
	const signingAccount = getUserBlurtAccount();
	const passwordLabel = $derived(
		signingAccount
			? ($_('feature_bid.password_label_named', {
					values: { handle: '@' + signingAccount }
				}) as string)
			: ($_('feature_bid.password_label') as string)
	);
	/** Toggled to briefly replay a twice-flash red border on the
	 *  password field when the entered password is rejected. */
	let flashPassword = $state(false);
	/** USD value of 1 BLURT, fetched once; drives the fiat-equivalent
	 *  hint next to the BLURT total. null until loaded / on failure. */
	let perBlurtUsd = $state<number | null>(null);
	/** FX table for converting the USD fee into the user's default fiat. */
	let fxTable = $state<FxResponse | null>(null);

	// Current account for the FeaturedBidHistory upsell.  Null
	// when no account is on file (locked or pre-registration);
	// FeaturedBidHistory simply isn't rendered in that case.
	// Resolved once at mount — account name doesn't change
	// during a session.
	const historyAccount: string | null = getUserBlurtAccount();

	const totalBlurt = $derived(feeBlurtPerHour * selectedHours);
	// Ceil at 3 decimals to match on-chain formatting and avoid
	// an under-by-epsilon rendered vs. transferred discrepancy.
	const totalBlurtDisplay = $derived((Math.ceil(totalBlurt * 1000) / 1000).toFixed(3));
	// Fiat-equivalent hint. prefer the fiat the user set as
	// their default in Settings (`userPreferences.fiat`) when we also have the FX
	// table; otherwise fall back to the always-available USD value. Reactive to
	// the hours picker.
	const totalUsd = $derived(perBlurtUsd === null ? null : totalBlurt * perBlurtUsd);
	const totalUsdDisplay = $derived(totalUsd === null ? null : totalUsd.toFixed(2));
	/** The fee in the user's default fiat, formatted, or null → show USD. */
	const totalFiatDisplay = $derived.by(() => {
		const fiat = $userPreferences.fiat;
		if (!fiat || fiat === 'USD' || totalUsd === null || fxTable === null) return null;
		const amount = usdToFiat(fxTable, totalUsd, fiat);
		return amount === null ? null : `${formatFiat(amount, fiat)} ${fiat}`;
	});
	/** What this bid will do (checked when the form opens): null while
	 *  loading. A blocked or too-small bid is not offered for signing. */
	let outlook = $state<BidOutlook | null>(null);
	/** The account's bid history before signing, so the bid this form sends
	 *  can be told apart from earlier ones on the same order. */
	let historyBefore: readonly FeaturedBidHistoryEntry[] = [];
	/** True while waiting for the indexer to record the broadcast bid. */
	let confirming = $state(false);
	const canBid = $derived(
		outlook !== null && (outlook.kind === 'visible' || outlook.kind === 'waits')
	);

	// v1.21.17 — the wallet's live liquid BLURT, next to the cost. Nothing is
	// asked for (password, Active key) until it covers the bid AND the network
	// fee: the form used to take the password and only then learn from the
	// chain that the account could not pay.
	let liquid = $state<LiquidBlurt>({ kind: 'loading' });
	$effect(() => {
		if (!signingAccount) return;
		return watchLiquidBlurt(signingAccount).subscribe((v) => (liquid = v));
	});
	const cost = $derived(
		featureBidCost({
			account: signingAccount ?? '',
			orderPermlink,
			hours: selectedHours,
			feeBlurtPerHour,
			feeRecipient: resolveFeeRecipient(getInstanceSnapshot().fee_recipient),
			fees: $chainFee
		})
	);
	const payable = $derived(payableWith(liquid, cost.needBlurt));
	/** Asking for the key is pointless while the wallet is short (or still
	 *  being read). A balance that could not be read does not block. */
	/** The hours of a bid whose payment has no clear answer yet. If it landed,
	 *  the balance is that much lower: too low for "another" bid, but the next
	 *  try only asks about the first (payOnce.ts), so it must not be blocked. */
	let unclearHours = $state<number | null>(null);
	const askingAgain = $derived(unclearHours === selectedHours);
	const affordable = $derived(
		payable.kind === 'enough' || payable.kind === 'unknown' || askingAgain
	);
	/** From the press of "Pay and Feature" until the bid is recorded (or
	 *  fails): the key prompt and both buttons are gone, only the progress
	 *  line shows (v1.21.17 — they stayed, greyed, under "Bid sent").
	 *  `submitting` spans the wait for the indexer too (runBid awaits it). */
	const inFlight = $derived(submitting);
	const balanceDisplay = $derived(
		liquid.kind === 'ok' ? (Math.floor(liquid.liquidBlurt * 1000) / 1000).toFixed(3) : null
	);
	/** The balance in the same fiat the cost is shown in. */
	const balanceFiatDisplay = $derived.by(() => {
		if (liquid.kind !== 'ok' || perBlurtUsd === null) return null;
		const usd = liquid.liquidBlurt * perBlurtUsd;
		const fiat = $userPreferences.fiat;
		if (fiat && fiat !== 'USD' && fxTable !== null) {
			const amount = usdToFiat(fxTable, usd, fiat);
			if (amount !== null) return `~${formatFiat(amount, fiat)} ${fiat}`;
		}
		return `~$${usd.toFixed(2)} USD`;
	});

	async function checkBid(): Promise<void> {
		if (!signingAccount) {
			outlook = { kind: 'blocked', reason: 'not_found' };
			return;
		}
		const [order, featured, history] = await Promise.all([
			findOrder(signingAccount, orderPermlink),
			getFeaturedOrderbook(),
			getFeaturedBidHistory(signingAccount)
		]);
		historyBefore = history.ok ? history.data.bids : [];
		if (order === undefined) {
			// The order could not be read: do not guess either way.
			outlook = null;
			errorMessage = $_('feature_bid.error_check_failed');
			return;
		}
		outlook = bidOutlook(order, featured.ok ? featured.data : null, feeBlurtPerHour, Date.now());
	}

	/** After the broadcast: poll the account's bid history until the indexer
	 *  records this bid (it applies a block 45-63 s after it is produced), for
	 *  up to two minutes. */
	async function awaitVerdict(): Promise<BidVerdict> {
		if (!signingAccount) return { kind: 'pending' };
		const deadline = Date.now() + 120_000;
		while (Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 6_000));
			const h = await getFeaturedBidHistory(signingAccount);
			if (!h.ok) continue;
			const v = bidVerdict(historyBefore, h.data.bids, orderPermlink, Date.now());
			if (v.kind !== 'pending') return v;
		}
		return { kind: 'pending' };
	}

	onMount(async () => {
		void checkBid();
		try {
			// The indexer's live BLURT price, or no fiat hint at all.
			perBlurtUsd = (await symbolAmountToUsd(1, 'BLURT'))?.usd ?? null;
		} catch {
			perBlurtUsd = null;
		}
		try {
			const fx = await fetchFxRates(resolveOrigin(MORPHIT_INDEXER_ORIGIN));
			if (fx.kind === 'ok') fxTable = fx.table;
		} catch {
			fxTable = null;
		}
	});
	function flashPasswordBorder(): void {
		flashPassword = false;
		requestAnimationFrame(() => {
			flashPassword = true;
			setTimeout(() => (flashPassword = false), 700);
		});
	}

	/** Broadcast the feature bid with whatever produces the signed tx, then
	 *  finish. Shared by the password path (active-key envelope unlocked via
	 *  runWithActiveKey) and the posting-only path (Active-key WIF from
	 *  UnlockActiveKeyModal). Classifies signing + chain errors into the fields. */
	async function runBid(
		signCallback: (
			unsigned: import('@beblurt/dblurt').Transaction
		) => Promise<import('@beblurt/dblurt').SignedTransaction>
	): Promise<void> {
		const state = get(identity);
		if (state.state !== 'unlocked') {
			errorMessage = $_('feature_bid.error_locked');
			return;
		}
		if (!canBid) return;
		try {
			const result = await broadcastFeatureBid(
				state.live,
				signCallback,
				{
					orderPermlink,
					hoursRequested: selectedHours,
					feeBlurtPerHour
				},
				resolveFeeRecipient(getInstanceSnapshot().fee_recipient)
			);
			unclearHours = null;
			confirming = true;
			const verdict = await awaitVerdict();
			confirming = false;
			onSuccess?.({ trx_id: result.trx_id, blurtPaid: result.blurtPaid, verdict });
		} catch (err) {
			const kind = (err as Error & { kind?: string }).kind;
			// A wrong password says nothing about the earlier payment.
			if (kind === undefined)
				unclearHours = err instanceof PaymentUnclearError ? selectedHours : null;
			if (kind === 'bad_password') {
				passwordError = $_('feature_bid.error_bad_password');
				flashPasswordBorder();
			} else if (kind === 'identity_mismatch') {
				errorMessage = $_('crypto.error.identity_mismatch');
			} else if (kind === 'locked') {
				errorMessage = $_('feature_bid.error_locked');
			} else if (kind === 'password_empty') {
				passwordError = $_('feature_bid.error_password_required');
				flashPasswordBorder();
			} else if (
				err instanceof ChainRejectedError &&
				classifyChainReason(err.message) === 'low_blurt'
			) {
				errorMessage = $_('common.broadcast_err.low_blurt');
			} else if (err instanceof ChainRejectedError) {
				// the network rejected the tx. Surface the REAL reason
				// (not enough liquid BLURT for the network fee, missing
				// authority, etc. — NOT mana/RC, which is the Steem/Hive model)
				// instead of a generic message that hides what went wrong.
				errorMessage = $_('feature_bid.error_chain_rejected', {
					values: { reason: err.message }
				});
			} else if (err instanceof PaymentUnclearError) {
				errorMessage = $_('common.broadcast_err.unclear');
			} else if (err instanceof PaymentNotSentError) {
				errorMessage = $_('common.broadcast_err.not_sent');
			} else if (err instanceof BroadcastUnavailableError) {
				errorMessage = $_('feature_bid.error_unreachable');
			} else {
				console.warn('[feature_bid] unrecognized error:', err);
				errorMessage = $_('feature_bid.error_generic');
			}
		}
	}

	// Password path (session ALREADY holds an active key). The Morphit password
	// JIT-unlocks the active-key envelope; the plaintext key exists only inside
	// the useActiveKey callback. (Phase F.5 audit fix F-18.)
	async function submit(): Promise<void> {
		if (submitting || !canBid) return;
		if (get(identity).state !== 'unlocked') {
			errorMessage = $_('feature_bid.error_locked');
			return;
		}
		if (password.length === 0) {
			passwordError = $_('feature_bid.error_password_required');
			flashPasswordBorder();
			return;
		}
		submitting = true;
		errorMessage = '';
		passwordError = '';
		const signCallback = async (
			unsigned: import('@beblurt/dblurt').Transaction
		): Promise<import('@beblurt/dblurt').SignedTransaction> => {
			const r = await runWithActiveKey(password, async (activePriv) => {
				const { signOrderWithFeeWithKey } = await import('$blurt/sign');
				return signOrderWithFeeWithKey(unsigned, activePriv);
			});
			password = ''; // consumed — clear the moment runWithActiveKey returns
			if (!r.ok) {
				const err = new Error(`runWithActiveKey:${r.kind}`);
				(err as Error & { kind?: string }).kind = r.kind;
				throw err;
			}
			return r.value;
		};
		await runBid(signCallback);
		password = ''; // belt-and-suspenders: also cleared if signing never ran
		submitting = false;
	}

	// v1.8.15 — POSTING-ONLY path. UnlockActiveKeyModal has verified
	// the pasted Active-key WIF against this account's on-chain authorities and
	// hands us the raw scalar. We sign directly (no envelope to unlock) and wipe
	// it the moment signing is done — the same ephemeral pattern PayBlurtModal
	// uses. This is what lets a posting-only user place a feature bid at all.
	async function bidWithEphemeralActiveKey(activeScalar: Uint8Array): Promise<void> {
		// `affordable` again: the balance may have dropped while the Active key
		// was being checked (the window is gone then, its answer is not).
		if (submitting || !canBid || !affordable) {
			sodium.memzero(activeScalar);
			return;
		}
		submitting = true;
		errorMessage = '';
		passwordError = '';
		try {
			const signCallback = async (
				unsigned: import('@beblurt/dblurt').Transaction
			): Promise<import('@beblurt/dblurt').SignedTransaction> => {
				const { signOrderWithFeeWithKey } = await import('$blurt/sign');
				try {
					return signOrderWithFeeWithKey(unsigned, activeScalar);
				} finally {
					// Now, not after the payment is through: that can take minutes.
					sodium.memzero(activeScalar);
				}
			};
			await runBid(signCallback);
		} finally {
			sodium.memzero(activeScalar);
			submitting = false;
		}
	}
</script>

<div
	class="rounded-xl border-2 border-morphit-emerald/40 bg-gradient-to-br from-morphit-emerald/5 to-morphit-teal/5 p-4"
>
	<div class="mb-1 flex items-start justify-between gap-3">
		<p class="font-display text-lg font-bold">
			🚀 {$_('feature_bid.title')}
		</p>
		{#if historyAccount !== null}
			<FeaturedBidHistory account={historyAccount} />
		{/if}
	</div>
	<!-- the explainer names the duration the user actually picked (it
	     updates as they tap 6h / 24h / 72h) and takes the slot count from the
	     shared constant rather than hardcoding it in prose: this string used to
	     claim "Max 5 concurrent slots" while the indexer and the FAQ both said
	     3. -->
	<p class="mb-3 text-xs text-ink-600 dark:text-ink-300">
		{$_('feature_bid.explainer', {
			values: { hours: selectedHours, slots: MAX_FEATURED_SLOTS }
		})}
	</p>

	<!-- Hours picker -->
	<fieldset class="mb-3">
		<legend class="mb-2 text-xs font-semibold text-ink-700 dark:text-ink-200">
			{$_('feature_bid.hours_label')}
		</legend>
		<div class="flex flex-wrap gap-2" role="radiogroup">
			{#each HOURS_OPTIONS as h}
				<button
					type="button"
					role="radio"
					aria-checked={selectedHours === h}
					onclick={() => (selectedHours = h)}
					class="rounded-full border-2 px-3 py-1 text-sm transition hover:border-morphit-emerald/70 active:scale-[0.98] {selectedHours ===
					h
						? 'border-morphit-emerald bg-morphit-emerald/10 font-semibold'
						: 'border-ink-300 hover:bg-morphit-emerald/5 dark:border-ink-600'}"
				>
					{$_('feature_bid.hours_option', { values: { n: h } })}
				</button>
			{/each}
		</div>
	</fieldset>

	<!-- Cost preview, and on its right the wallet's live balance (v1.21.17). -->
	<div class="mb-3 rounded-lg bg-ink-50 p-3 dark:bg-ink-800" data-testid="feature-cost">
		<div class="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
			<div class="min-w-0">
				<p class="text-xs text-ink-500 dark:text-ink-400">
					{$_('feature_bid.cost_label')}
				</p>
				<p class="font-display text-lg font-bold">
					{totalBlurtDisplay} BLURT{#if totalFiatDisplay}<span
							class="ml-2 text-sm font-normal text-ink-500 dark:text-ink-400"
							>(~{totalFiatDisplay})</span
						>{:else if totalUsdDisplay}<span
							class="ml-2 text-sm font-normal text-ink-500 dark:text-ink-400"
							>(~${totalUsdDisplay} USD)</span
						>{/if}
				</p>
				<p class="text-xs text-ink-500 dark:text-ink-400">
					{$_('feature_bid.cost_detail', {
						values: { per_hour: feeBlurtPerHour, hours: selectedHours }
					})}
				</p>
			</div>
			{#if signingAccount}
				<div class="min-w-0 sm:text-end" data-testid="feature-balance" aria-live="polite">
					<p class="text-xs text-ink-500 dark:text-ink-400">
						{$_('feature_bid.balance_label')}
					</p>
					{#if balanceDisplay !== null}
						<p
							class="font-display text-lg font-bold {payable.kind === 'short'
								? 'text-red-600 dark:text-red-400'
								: ''}"
						>
							{balanceDisplay} BLURT{#if balanceFiatDisplay}<span
									class="ml-2 text-sm font-normal text-ink-500 dark:text-ink-400"
									>({balanceFiatDisplay})</span
								>{/if}
						</p>
					{:else if liquid.kind === 'loading'}
						<p class="text-sm text-ink-500 dark:text-ink-400">
							{$_('feature_bid.balance_loading')}
						</p>
					{:else}
						<p class="text-sm text-ink-500 dark:text-ink-400">
							{$_('feature_bid.balance_unknown')}
						</p>
					{/if}
				</div>
			{/if}
		</div>
		{#if payable.kind === 'short' && !askingAgain}
			<p class="mt-2 text-sm font-medium text-red-700 dark:text-red-300" role="alert">
				{$_('feature_bid.balance_short', {
					values: {
						missing: payable.missingBlurt.toFixed(3),
						fee: cost.networkFeeBlurt.toFixed(3)
					}
				})}
			</p>
		{/if}
	</div>

	<!-- What this bid will do, checked before anything is signed. -->
	{#if outlook === null && !errorMessage}
		<div class="mb-3"><StatusLine kind="loading">{$_('feature_bid.checking')}</StatusLine></div>
	{:else if outlook?.kind === 'blocked'}
		<p class="mb-3 text-sm font-medium text-red-700 dark:text-red-300" role="alert">
			{$_(BLOCKED_KEY[outlook.reason])}
		</p>
	{:else if outlook?.kind === 'too_small'}
		<p class="mb-3 text-sm font-medium text-red-700 dark:text-red-300" role="alert">
			{$_('feature_bid.too_small', {
				values: {
					rate: outlook.lowestRate,
					required: Math.ceil(outlook.required * 1000) / 1000,
					per_hour: feeBlurtPerHour
				}
			})}
		</p>
	{:else if outlook?.kind === 'waits'}
		<p
			class="mb-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
		>
			{outlook.freesAt
				? $_('feature_bid.waits_until', {
						values: { slots: MAX_FEATURED_SLOTS, when: formatDayMonthTime(outlook.freesAt) }
					})
				: $_('feature_bid.waits', { values: { slots: MAX_FEATURED_SLOTS } })}
		</p>
	{/if}
	{#if confirming}
		<div class="mb-3"><StatusLine kind="loading">{$_('feature_bid.confirming')}</StatusLine></div>
	{:else if submitting}
		<div class="mb-3" data-testid="feature-broadcasting">
			<StatusLine kind="loading">{$_('common.broadcasting')}</StatusLine>
			<PaymentCheckingNote />
		</div>
	{/if}

	{#if hasActiveKey && canBid && !inFlight}
		<!-- Password prompt (session already holds an active key). Same JIT
		     pattern as /post: never persisted, cleared after submit, and the
		     plaintext active key only exists inside the useActiveKey callback.
		     Its own form (PasswordScope), so a password manager fills nothing
		     else on the page. -->
		<PasswordScope account={signingAccount}>
			<label class="mb-3 block">
				<span class="mb-1 block text-xs font-semibold text-ink-700 dark:text-ink-200">
					{passwordLabel}
				</span>
				<input
					type="password"
					maxlength="64"
					bind:value={password}
					autocomplete="current-password"
					disabled={submitting || !affordable}
					class="w-full rounded-lg border bg-white px-3 py-2 text-sm focus:border-morphit-emerald focus:outline-none focus:ring-1 focus:ring-morphit-emerald dark:bg-ink-900 {passwordError
						? 'border-red-500 dark:border-red-500'
						: 'border-ink-300 dark:border-ink-700'}"
					class:password-flash={flashPassword}
				/>
			</label>
		</PasswordScope>
		{#if passwordError}
			<p class="-mt-2 mb-3 text-sm font-medium text-red-600 dark:text-red-400" role="alert">
				{passwordError}
			</p>
		{/if}
	{:else if canBid && affordable && !inFlight}
		<!-- v1.8.15 — POSTING-ONLY. No active-key envelope to unlock,
		     so instead of a password field that cannot work we render the SAME
		     unlock modal the "Pay now" flow uses (inline here): the user pastes
		     their Active key (WIF), plus their Morphit password if they keep it.
		     Its own CTA/Cancel replace the buttons below; it hands us the raw
		     scalar and we wipe it after signing. -->
		<div class="mb-3">
			<UnlockActiveKeyModal
				account={signingAccount ?? ''}
				canProceed={!submitting && affordable}
				onUnlocked={bidWithEphemeralActiveKey}
				onCancel={() => onCancel?.()}
			/>
		</div>
	{/if}
	{#if errorMessage}
		<p class="-mt-2 mb-3 text-sm font-medium text-red-600 dark:text-red-400" role="alert">
			{errorMessage}
		</p>
	{/if}

	{#if !inFlight && (hasActiveKey || !canBid || !affordable)}
		<div class="flex flex-col gap-2">
			{#if hasActiveKey && canBid}
				<BusyButton
					variant="primary"
					busy={submitting}
					busyLabel={$_('common.broadcasting')}
					disabled={!affordable}
					onclick={submit}
				>
					{$_('feature_bid.submit_button')}
				</BusyButton>
			{/if}
			{#if onCancel}
				<BusyButton variant="ghost" onclick={() => onCancel?.()}>
					{$_('feature_bid.cancel_button')}
				</BusyButton>
			{/if}
		</div>
	{/if}
</div>

<style>
	/* Twice-flash red border on the password field when a bad
	   password is rejected (see flashPasswordBorder). */
	@keyframes flashRedBorder {
		0%,
		50%,
		100% {
			border-color: rgb(239 68 68);
		}
		25%,
		75% {
			border-color: rgb(239 68 68 / 0.25);
		}
	}
	.password-flash {
		animation: flashRedBorder 0.7s ease-in-out;
	}
</style>
