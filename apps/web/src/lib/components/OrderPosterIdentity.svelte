<script lang="ts">
	/**
	 * OrderPosterIdentity — the poster identity + reputation row shown on an
	 * order. Shared by OrderCard and the order DETAIL page's "POSTED BY" card,
	 * so both always say the same about a trader: avatar, display name ·
	 * new-trader chip, reputation line and truncated posting key. The detail
	 * page is about this one trader and draws it `large`: a bigger avatar in a
	 * green ring, a line for each, and the trader's short bio (v1.24.17). The trade specifics (side,
	 * asset, range, fiat, payment methods, terms, location, timing) live in the
	 * DETAILS card below on the detail page, so they are intentionally NOT here.
	 *
	 * All fields derive from the OrderRecord, so both call sites (OrderCard and
	 * the detail page — both fed by getOrdersByAccount) produce identical
	 * output.
	 */
	import { _ } from 'svelte-i18n';
	import type { OrderRecord } from '@morphit/indexer-client';
	import IdentityLabel from '$lib/components/IdentityLabel.svelte';
	import NewTraderChip from '$lib/components/NewTraderChip.svelte';
	import TradeRepCluster from '$lib/components/TradeRepCluster.svelte';
	import { truncatePublicKey } from '$lib/crypto/publicKeyDisplay';
	import { resolvePostingKey } from '$blurt/postingKeyResolver';

	interface Props {
		order: OrderRecord;
		/** Resolved display name (null → the @handle is shown instead). */
		displayName?: string | null;
		/** Forwarded: true while the poster's profile is still loading, so the
		 *  label waits rather than asserting @account + identicon (v1.8.13). */
		pending?: boolean;
		avatarSvg?: string | null;
		avatarDataUri?: string | null;
		/** Locale-aware href to the poster's profile. */
		profileHref: string;
		/** Optional posting key to show instead of order.posting_pubkey. The
		 *  order detail page fetches a fresh /keys value; the orderbook card
		 *  uses the record's own field. Both are truncated identically, so the
		 *  layout is unchanged either way. */
		postingKeyOverride?: string | null;
		/** The order page's own card: larger, and with the short bio. */
		large?: boolean;
		/** The trader's short bio, plain text by its writer; `large` only. */
		bio?: string | null;
	}

	let {
		order,
		displayName = null,
		pending = false,
		avatarSvg = null,
		avatarDataUri = null,
		profileHref,
		postingKeyOverride = null,
		large = false,
		bio = null
	}: Props = $props();

	const handle = $derived('@' + order.account);
	// v1.5.5 — two DIFFERENT numbers now: `ratingCount` says how many RATINGS
	// back the star average; `tradeCount` counts COMPLETED TRADES (both sides
	// credited). A trade nobody reviewed counts in the second and not the first.
	const ratingCount = $derived(order.feedback_count ?? 0);
	const tradeCount = $derived(order.trade_count ?? 0);
	const score = $derived(order.reputation_score ?? null);
	// v1.8.11 — resolve through the shared resolver instead of trusting
	// `order.posting_pubkey` alone. That column is filled by a BACKFILL JOB, so
	// for an account new to Morphit it is briefly empty and the card rendered
	// with no key while the order detail page — which does a live authority
	// lookup — showed it fine. The key is the anti-impersonation anchor, so
	// "present only once a background job has run" is the wrong contract.
	// The inline value short-circuits the resolver, so a populated column costs
	// nothing; only the gap triggers a (cached, de-duplicated) lookup.
	let resolvedKey = $state<string | null>(null);
	$effect(() => {
		const acct = order.account;
		const inline = order.posting_pubkey ?? null;
		resolvedKey = inline;
		if (inline !== null || !acct) return;
		let cancelled = false;
		void resolvePostingKey(acct, inline).then((k) => {
			// Discard if the card was re-used for a DIFFERENT order while the
			// lookup was in flight — otherwise one poster's key could land on
			// another poster's card, which is the one mistake a trust anchor
			// must never make.
			if (!cancelled && order.account === acct) resolvedKey = k;
		});
		return () => {
			cancelled = true;
		};
	});
	const postingKey = $derived(truncatePublicKey(postingKeyOverride ?? resolvedKey ?? ''));

	// v1.5.5 — the trade count moved into TradeRepCluster ("1 trade · ★5.00
	// (34)"), which owns the wording. The old "852 trades since July, 2026"
	// tail is deliberately gone from this row: the cluster is `whitespace-
	// nowrap` by contract (the chunk must never break mid-way), and a
	// "since {month}" tail makes it long enough to overflow a phone instead of
	// wrapping — the exact tightness problem the maintainer asked to fix. The first-trade
	// date remains available on the profile.
</script>

{#snippet nameLink()}
	{#if pending && !displayName}
		<!-- Profile still loading: a quiet placeholder, not the bare @handle
		     that would then swap to the display name (same rule as
		     IdentityLabel's pending state). -->
		<span
			class="inline-block h-4 w-28 animate-pulse rounded bg-ink-200 dark:bg-ink-800"
			aria-hidden="true"
		></span>
	{:else}
		<a
			href={profileHref}
			class="relative z-10 truncate font-bold text-ink-900 hover:text-morphit-emerald focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-white"
		>
			<!-- bdi: in a right-to-left language the @ stays in front. -->
			<bdi>{displayName || handle}</bdi>
		</a>
	{/if}
	{#if order.is_new_trader}
		<NewTraderChip />
	{/if}
{/snippet}
{#snippet reputation()}
	<!-- v1.5.5 — ONE cluster: "1 trade · ★5.00 (34)". Unbreakable
	     (TradeRepCluster is nowrap + flex-none): it sits at the end of its line
	     when it fits and drops WHOLE onto its own line when it doesn't. -->
	<TradeRepCluster {tradeCount} rating={score} {ratingCount} {large} />
{/snippet}
{#snippet keyLine()}
	{#if postingKey}
		<div class="mt-0.5 text-xs text-ink-500 dark:text-ink-400">
			<span class="font-mono">({postingKey})</span>
		</div>
	{/if}
{/snippet}

{#if large}
	<!-- The avatar floats, so the reputation line stands beside it when it fits
	     and goes below it, whole, when it doesn't (a narrow phone, a language
	     with a long word for "trades"). -->
	<div class="flow-root">
		<div
			class="poster-ring float-left mb-1 me-3 rounded-full bg-gradient-to-br from-morphit-emerald via-morphit-teal to-ink-300 p-[3px] dark:to-ink-700 sm:me-4 rtl:float-right"
		>
			<div
				class="h-[58px] w-[58px] rounded-full bg-white p-[3px] dark:bg-ink-900 sm:h-[70px] sm:w-[70px]"
			>
				<IdentityLabel
					account={order.account}
					{pending}
					{avatarSvg}
					{avatarDataUri}
					avatarSize={64}
					hideHandle
					class="h-full w-full"
				/>
			</div>
		</div>
		<div
			class="flex min-w-0 items-center gap-1.5 text-base leading-tight min-[380px]:gap-2 min-[380px]:text-lg sm:text-xl"
		>
			{@render nameLink()}
		</div>
		{@render keyLine()}
		<div class="mt-2 text-ink-700 dark:text-ink-200">{@render reputation()}</div>
	</div>
	{#if bio}
		<div class="mt-4 border-s-[3px] border-morphit-emerald ps-4" data-testid="poster-bio">
			<!-- The bio reads in its own direction; the lines start where the page's do. -->
			<p
				class="text-pretty leading-relaxed text-ink-700 [overflow-wrap:anywhere] dark:text-ink-200"
			>
				<bdi>{bio}</bdi>
			</p>
		</div>
	{/if}
{:else}
	<!-- Identity row: avatar tucks up under the title; name + key beside. -->
	<div class="flex items-start gap-3">
		<div class="relative z-0 flex-none">
			<IdentityLabel
				account={order.account}
				{pending}
				{avatarSvg}
				{avatarDataUri}
				avatarSize={52}
				hideHandle
			/>
		</div>
		<div class="min-w-0 flex-1 pt-1">
			<!-- Line 1: display name · new-trader · reputation line -->
			<div class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
				{@render nameLink()}
				{@render reputation()}
			</div>
			{@render keyLine()}
		</div>
	</div>
{/if}

<style>
	/* The avatar fills its ring at both sizes, whichever kind it is. */
	.poster-ring :global(img),
	.poster-ring :global(span > span) {
		width: 100% !important;
		height: 100% !important;
	}
</style>
