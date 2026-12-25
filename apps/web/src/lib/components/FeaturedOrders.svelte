<script lang="ts">
	import { localePath } from '$i18n/path';
	import { DEFAULT_LOCALE, type LocaleCode } from '$i18n/locales';
	import { page } from '$app/stores';

	// per-locale internal-link wrapper (design: every
	// internal link is locale-prefixed; bare 2-segment paths 404).
	const currentLang = $derived(($page.data?.lang ?? DEFAULT_LOCALE) as LocaleCode);
	const lp = $derived((path: string) => localePath(path, currentLang));
	/**
	 * FeaturedOrders — renders the live featured slots (up to max_slots, cap 3).
	 *
	 * each slot now renders through the SHARED OrderCard (with its
	 * `featured` frame), so a featured order reads exactly like every other
	 * orderbook card (same layout on PC + mobile) — title, poster identity,
	 * pay/accept line, terms preview, expiry pill, price model — plus the
	 * emerald border + "🎉 Featured" badge. Previously it was a bespoke 4-line
	 * card that looked nothing like the orderbook.
	 *
	 * Self-fetches /v1/orderbook/featured on mount and every 10 s (so a slot that
	 * expires or changes hands is replaced promptly). If the fetch fails the component renders nothing —
	 * featured slots are advertising, not primary navigation, and a broken
	 * request shouldn't leave an error state on the page.
	 *
	 * Layout:
	 *   - variant='grid'   — responsive grid (home showcase).
	 *   - variant='stack'  — one card per row (orderbook, matches the list).
	 *   - embedded=true    — render ONLY the <ul> of cards (no heading / section
	 *     wrapper), so it can live INSIDE the "🎉 Featured" box
	 *     (FeaturedBox). Self-hides (renders nothing) when empty.
	 */

	import { onMount, onDestroy } from 'svelte';
	import { _ } from 'svelte-i18n';
	import { getFeaturedOrderbook } from '$lib/indexer/client';
	import { getProfilesBatch } from '$lib/indexer/profileCache';
	import { extractLabelPropsFromProfile } from '$lib/indexer/profileProps';
	import { isOrderLive } from '$lib/orders/orderExpiry';
	import { orderTitleParts } from '$lib/utils/orderTitle';
	import { displayNamesForMethods } from '$lib/payments/display';
	import { formatOrderPriceModel } from '$lib/orders/priceModelDisplay';
	import type { FeaturedSlot, ProfileResponse } from '@morphit/indexer-client';
	import OrderCard from '$components/OrderCard.svelte';
	import { networkChipFor } from '$lib/orders/networkChip';
	import { recordOrderView } from '$lib/orders/views';
	import { hiddenAccounts } from '$lib/utils/hiddenAccounts';
	import { blockedAccounts } from '$lib/chat/blocks';
	import { getUserBlurtAccount } from '$blurt/ops/profile';
	import { isUnlocked } from '$stores/identity';
	import {
		pendingFeatured,
		mergeablePending,
		pendingFeaturedKey
	} from '$stores/pendingFeatured';

	interface Props {
		variant?: 'grid' | 'stack';
		/** If false, the component renders nothing when empty. If true, renders a
		 *  muted "no featured orders yet" stub (standalone use only). */
		showEmptyState?: boolean;
		/** Embedded inside the unified "🎉 Featured" card: render only the card
		 *  list, no heading/section chrome, and nothing at all when empty. */
		embedded?: boolean;
		/** reports the number of LIVE featured orders whenever it
		 *  changes. FeaturedBox hides itself while there are none. */
		oncount?: (n: number) => void;
		/** v1.21.17 — the `account/permlink` of every order shown, whenever it
		 *  changes: the orderbook leaves them out of its list (one card per
		 *  order on the page). */
		onkeys?: (keys: readonly string[]) => void;
		/** v1.21.17 — orders whose card flashes its border twice (a search on
		 *  the orderbook found them). */
		flashKeys?: ReadonlySet<string>;
	}

	let {
		variant = 'grid',
		showEmptyState = false,
		embedded = false,
		oncount,
		onkeys,
		flashKeys
	}: Props = $props();

	let slots = $state<readonly FeaturedSlot[]>([]);
	let maxSlots = $state(3);
	let loaded = $state(false);
	let abortController: AbortController | null = null;
	let pollTimer: ReturnType<typeof setInterval> | null = null;

	// A coarse now-ticker (5s) so a featured offer whose own expires_at passes
	// BETWEEN backend polls disappears immediately rather than lingering. The
	// indexer already excludes cancelled/expired/unverified orders; this client
	// filter is the immediacy win + a defensive net. `isOrderLive` treats a
	// malformed/absent expires_at as still-live (fail-safe).
	let nowMs = $state(Date.now());
	let tickTimer: ReturnType<typeof setInterval> | null = null;

	// the featured view is the indexer's confirmed slots PLUS any
	// order the current user just paid to feature (optimistic, display-only).
	// `confirmedKeys` lets us drop an optimistic entry the instant the indexer
	// serves the real slot, so there's no flicker or duplicate — the durable
	// indexer stays the source of truth; the optimistic card just fills the
	// ~50-90s gap before it confirms (and fades on its own if the bid lost).
	const confirmedKeys = $derived(new Set(slots.map((s) => pendingFeaturedKey(s.order))));
	const visibleSlots = $derived([
		...slots.filter((s) => isOrderLive(s.order, nowMs)),
		...mergeablePending($pendingFeatured, confirmedKeys, nowMs).filter((s) =>
			isOrderLive(s.order, nowMs)
		)
	]);

	// surface the live count to a parent (FeaturedBox), which hides itself
	// while nothing is featured.
	$effect(() => {
		oncount?.(visibleSlots.length);
	});
	$effect(() => {
		if (!loaded) return;
		onkeys?.(visibleSlots.map((s) => `${s.order.account}/${s.order.permlink}`));
	});

	// v1.24.13 — the Message button, under the orderbook rows' own rule: for
	// signed-out visitors too (the chat sends them through sign-in and back),
	// never on your own order, nor for someone you blocked or hid.
	const viewerAccount = $derived.by((): string | null => {
		void $isUnlocked; // re-read when a session locks or unlocks
		return getUserBlurtAccount();
	});
	function messageHrefFor(o: FeaturedSlot['order']): string | null {
		const who = o.account.toLowerCase();
		if (viewerAccount === o.account || $blockedAccounts.has(who) || $hiddenAccounts.has(who))
			return null;
		return lp(`/chat/${o.account}?order=${encodeURIComponent(o.permlink)}`);
	}

	/** Profile data for featured slots' posters. */
	let profileMap = $state<Record<string, ProfileResponse | null>>({});
	/** False until this surface's profile hydrate has completed once.
	 *  v1.8.13 — while false, identity labels render a neutral placeholder
	 *  instead of asserting @account + identicon and then rewriting themselves.
	 *  An identity that visibly changes is indistinguishable from a swap attack. */

	/** False until this surface's profile hydrate has completed once.
	 *
	 *  v1.8.13 — while false, identity labels render a neutral placeholder
	 *  instead of asserting `@account` + identicon and then rewriting themselves
	 *  once the fetch lands. Nobody trades with a counterparty whose avatar or
	 *  display name suddenly changes: an identity that visibly mutates is
	 *  indistinguishable from a swap attack. */
	let profilesHydrated = $state(false);

	async function hydrateProfiles(
		featuredSlots: readonly FeaturedSlot[],
		signal?: AbortSignal
	): Promise<void> {
		const accounts = Array.from(new Set(featuredSlots.map((s) => s.order.account)));
		if (accounts.length === 0) return;
		const fetched = await getProfilesBatch(accounts, signal);
		if (signal?.aborted) return;
		const next = { ...profileMap };
		for (const [account, profile] of fetched) {
			next[account] = profile;
		}
		profileMap = next;
		profilesHydrated = true;
	}

	// refresh() only hydrates the indexer's slots; an optimistic
	// pending order (the user's own, not yet in the indexer) needs its poster
	// profile fetched too, else the card falls back to a bare @handle. Guarded
	// by the missing-set + profileCache, so it fires once per new account.
	$effect(() => {
		const missing = visibleSlots.filter((s) => !(s.order.account in profileMap));
		if (missing.length > 0) void hydrateProfiles(missing);
	});

	/** v1.8.16 — build a ProfileResponse from the identity fields the
	 *  featured endpoint now serves inline, or null when absent (an older
	 *  instance, or an optimistic pending order from the client store — the
	 *  latter is the user's OWN order, so IdentityLabel's isSelf → selfProfile
	 *  fallback covers it). Mirrors the orderbook page's inlineProfileOf so a
	 *  featured card shows the real name + avatar on FIRST paint instead of
	 *  swapping @account + identicon for it a beat later (tester3's "delayed"
	 *  avatar). The async profileMap still WINS when present — it is fresher
	 *  (a profile edited after this page loaded). */
	function inlineProfileOf(o: FeaturedSlot['order']): ProfileResponse | null {
		if (o.display_name === undefined && o.profile_json_metadata === undefined) return null;
		if (o.display_name === null && o.profile_json_metadata == null) return null;
		return {
			account: o.account,
			display_name: o.display_name ?? null,
			json_metadata: (o.profile_json_metadata ?? {}) as Record<string, unknown>
		} as ProfileResponse;
	}

	async function refresh(): Promise<void> {
		abortController?.abort();
		abortController = new AbortController();
		const result = await getFeaturedOrderbook(abortController.signal);
		if (result.ok) {
			slots = result.data.featured;
			// surface the real cap from the API (fixes a hardcoded "/5"
			// that drifted from the backend's MAX_SLOTS=3).
			maxSlots = result.data.max_slots;
			void hydrateProfiles(result.data.featured, abortController.signal);
		}
		loaded = true;
	}

	onMount(() => {
		void refresh();
		// 10s — the person who featured sees their order instantly via the
		// optimistic pending path; this poll (matched to the backend's 10s
		// cache TTL) is how OTHER users pick up a newly-confirmed featured
		// slot. The remaining delay for them is the indexer indexing the
		// on-chain bid (~50-90s, last-irreversible), inherent to the
		// federated model and not shortenable client-side.
		pollTimer = setInterval(() => void refresh(), 10_000);
		tickTimer = setInterval(() => (nowMs = Date.now()), 5_000);
	});

	onDestroy(() => {
		// Gone from the page: whoever left these orders out of a list because
		// this card showed them must show them again.
		onkeys?.([]);
		abortController?.abort();
		if (pollTimer !== null) clearInterval(pollTimer);
		if (tickTimer !== null) clearInterval(tickTimer);
	});

	/** Simple amount formatter for titles — mirrors the orderbook's so the
	 *  featured card title reads identically to the list card. */
	function formatAmount(n: number | null): string {
		if (n === null) return '';
		return n % 1 === 0 ? String(n) : n.toFixed(2);
	}
	function cardTitle(o: FeaturedSlot['order']): string {
		// v1.9.0 — a barter order with an inline title reads "…of bananas";
		// fall back to the generic "goods/services" label when none was set.
		const goodsLabel = o.specific_barter_title || ($_('order_title.goods_services') as string);
		const tp = orderTitleParts(o, formatAmount, goodsLabel, { locale: currentLang });
		return $_(tp.key, { values: tp.values }) as string;
	}
</script>

{#snippet cards()}
	<ul
		class={variant === 'grid'
			? 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3'
			: 'space-y-3'}
	>
		{#each visibleSlots as slot (slot.order.account + '/' + slot.order.permlink)}
			{@const o = slot.order}
			<!-- v1.8.16 — prefer the INLINE profile the featured endpoint now
			     returns (like the orderbook), so the card is correct on FIRST paint.
			     The hydrated map still wins when present (fresher). `pending` is kept
			     but is harmless when inline identity is present: IdentityLabel renders
			     a supplied avatar/name regardless of pending, and only shows the
			     neutral placeholder when NEITHER inline nor async has an answer yet. -->
			{@const labelProps = extractLabelPropsFromProfile(
				profileMap[o.account] ?? inlineProfileOf(o)
			)}
			<!-- featured cards must name the network for multi-network assets
			     (USDT/USDC/DAI). Sending TRC20 to an ERC20 address loses the money;
			     the chip is not decoration. Same helper the orderbook rows use. -->
			{@const networkChip = networkChipFor(o, $_)}
			<OrderCard
				pending={!profilesHydrated}
				order={o}
				{networkChip}
				title={cardTitle(o)}
				displayName={labelProps.displayName}
				avatarSvg={labelProps.avatarSvg}
				avatarDataUri={labelProps.avatarDataUri}
				detailHref={lp(`/@${o.account}/${o.permlink}`)}
				profileHref={lp(`/@${o.account}`)}
				messageHref={messageHrefFor(o)}
				onMessageClick={() => void recordOrderView(o.account, o.permlink)}
				paymentLabels={displayNamesForMethods(o.payment_methods)}
				priceModelLabel={formatOrderPriceModel(
					o,
					$_ as unknown as Parameters<typeof formatOrderPriceModel>[1]
				)}
				featured
				class={flashKeys?.has(`${o.account}/${o.permlink}`) ? 'flash-featured' : ''}
			/>
		{/each}
	</ul>
{/snippet}

{#if embedded}
	<!-- Nested inside the unified "🎉 Featured" card: cards only, nothing when
	     empty. locale referenced so titles re-render on language switch. -->
	{#if loaded && visibleSlots.length > 0}
		{@render cards()}
	{/if}
{:else if loaded && visibleSlots.length > 0}
	<!-- the "FEATURED RIGHT NOW" eyebrow is gone from the homepage: the
	     🚀 cards announce themselves, and the label was just noise above them.
	     The heading string is retained as the section's accessible NAME, so
	     screen-reader users still get told what this group of cards is —
	     removing the visible text shouldn't cost them the context.
	     v1.20.0: that name is a visually-hidden <h2> (not an aria-label) so the
	     cards' <h3> titles sit under an <h2> and the homepage outline never jumps
	     h1 → h3 (heading-hierarchy smoke follows this component). -->
	<section aria-labelledby="featured-orders-heading" class="space-y-3">
		<h2 id="featured-orders-heading" class="sr-only">{$_('featured.heading')}</h2>
		{@render cards()}
	</section>
{:else if loaded && showEmptyState}
	<section
		class="rounded-2xl border border-dashed border-ink-300 p-4 text-center text-sm text-ink-500 dark:border-ink-700"
	>
		{$_('featured.empty_state')}
	</section>
{/if}

<style>
	/* v1.21.17 — a search on the orderbook found this featured order: two
	   pulses of the same border glow the instances page gives the footer
	   "Contact" link's ?highlight=current, in the brand colour. */
	@keyframes flash-featured-border {
		0%,
		100% {
			box-shadow: 0 0 0 0 rgb(var(--brand-primary-rgb) / 0);
		}
		50% {
			box-shadow:
				0 0 0 2px rgb(var(--brand-primary-rgb)),
				0 0 12px 2px rgb(var(--brand-primary-rgb) / 0.6);
		}
	}
	:global(.flash-featured) {
		animation: flash-featured-border 2s ease-in-out 2;
	}
</style>
