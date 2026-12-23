<!--
	Morphit block explorer — landing / search page.

	Public.  No login required, lazy-loaded as a separate route
	chunk.  The user types a search term (Blurt account, trx_id, or
	block number) and gets routed to the appropriate detail page.

	This page is the frontmost surface of the explorer.  Tone is
	functional, not flashy — explorers are tools, not entertainment.
-->
<script lang="ts">
	import { page } from '$app/stores';
	import { localePath } from '$i18n/path';
	import { DEFAULT_LOCALE, type LocaleCode } from '$i18n/locales';
	import { _ } from 'svelte-i18n';
	import { goto } from '$app/navigation';
	import { parseSearchInput, type ParsedSearchTarget } from '$lib/explorer/search';
	import {
		morphitExplorerAccountUrl,
		morphitExplorerTxUrl,
		morphitExplorerBlockUrl
	} from '$lib/explorer/urls';
	import Head from '$components/Head.svelte';
	import { onMount } from 'svelte';
	import { currentPageNetwork } from '$lib/explorer/hiddenExplorers';
	import { resolveOrigin, MORPHIT_INDEXER_ORIGIN } from '$net/config';
	import { fetchBlockAtTime, fetchExplorerMarket, type ExplorerMarket } from '$lib/explorer/market';
	import { formatBlurt, formatDayMonthTime, formatSignificant } from '$lib/i18n/formatters';

	// v1.21.15 — blocks.blurtwallet.com is a clearnet site: offer it only on a
	// clearnet page. Decided after mount (this page is prerendered once for
	// every host), so a hidden page never carries the link, not even briefly.
	let showClearnetFallback = $state(false);
	// v1.24.12: the price and fee cards — one snapshot every 4 hours, taken by
	// this instance's indexer (api/explorerMarket.ts).
	let market = $state<ExplorerMarket | null>(null);
	let marketLoaded = $state(false);
	onMount(() => {
		showClearnetFallback = currentPageNetwork() === 'clearnet';
	});
	onMount(() => {
		void fetchExplorerMarket(resolveOrigin(MORPHIT_INDEXER_ORIGIN)).then((m) => {
			market = m;
			marketLoaded = true;
		});
	});
	const priceValue = $derived(market?.price.value ?? null);
	const feeValue = $derived(market?.fees.value ?? null);

	let searching = $state(false);

	let raw = $state('');
	let lastError = $state<string | null>(null);

	function submit(): void {
		if (searching) return;
		lastError = null;
		const parsed: ParsedSearchTarget = parseSearchInput(raw);
		switch (parsed.kind) {
			case 'time': {
				// v1.24.12: the first block at or after that time, found by the
				// indexer from the head in a few block-header reads.
				searching = true;
				void fetchBlockAtTime(resolveOrigin(MORPHIT_INDEXER_ORIGIN), parsed.seconds)
					.then((n) => {
						const url = n === null ? null : morphitExplorerBlockUrl(n);
						if (url) void goto(lp(url));
						else lastError = $_('explorer.search.error_time');
					})
					.finally(() => {
						searching = false;
					});
				return;
			}
			case 'account': {
				const url = morphitExplorerAccountUrl(parsed.account);
				if (url) void goto(lp(url));
				else lastError = $_('explorer.search.error_invalid');
				return;
			}
			case 'txid': {
				const url = morphitExplorerTxUrl(parsed.txid);
				if (url) void goto(lp(url));
				else lastError = $_('explorer.search.error_invalid');
				return;
			}
			case 'block': {
				const url = morphitExplorerBlockUrl(parsed.blockNumber);
				if (url) void goto(lp(url));
				else lastError = $_('explorer.search.error_invalid');
				return;
			}
			case 'unknown':
				lastError = $_('explorer.search.error_unknown');
				return;
		}
	}

	function onKeydown(e: KeyboardEvent): void {
		if (e.key === 'Enter') submit();
	}

	// per-locale internal-link wrapper.  See
	// $i18n/path.localePath() + the analogous helper in
	// [lang]/+layout.svelte for design rationale.
	const currentLang = $derived(($page.data?.lang ?? DEFAULT_LOCALE) as LocaleCode);
	const lp = $derived((path: string) => localePath(path, currentLang));
</script>

<Head routeKey="explorer_search" />

<section class="mx-auto max-w-3xl px-4 py-12">
	<header class="mb-8">
		<h1 class="font-display text-3xl font-bold">
			<span class="brand-gradient-text">{$_('explorer.search.heading')}</span>
		</h1>
		<p class="mt-2 text-ink-600 dark:text-ink-300">
			{$_('explorer.search.subheading')}
		</p>
	</header>

	<div class="card">
		<label for="search" class="mb-2 block text-sm font-semibold">
			{$_('explorer.search.label')}
		</label>
		<div class="flex gap-2">
			<input
				id="search"
				type="text"
				bind:value={raw}
				maxlength="128"
				onkeydown={onKeydown}
				placeholder={$_('explorer.search.placeholder')}
				class="flex-1 rounded-lg border border-ink-300 bg-white px-3 py-2 font-mono text-sm focus:outline-none dark:border-ink-700 dark:bg-ink-900"
				autocomplete="off"
				autocapitalize="off"
				autocorrect="off"
				spellcheck="false"
			/>
			<button
				type="button"
				onclick={submit}
				disabled={searching}
				class="rounded-lg bg-morphit-btn px-4 py-2 text-sm font-semibold text-morphit-btn-text transition hover:brightness-110 active:scale-[0.98] disabled:opacity-60"
			>
				{$_('explorer.search.submit')}
			</button>
		</div>
		<p class="mt-2 text-xs text-ink-500 dark:text-ink-400">
			{$_('explorer.search.hint')}
		</p>
		<p class="mt-2 text-xs text-ink-500 dark:text-ink-400">
			{$_('explorer.search.delay_notice')}
		</p>

		{#if lastError}
			<p class="mt-3 text-sm text-red-700 dark:text-red-300">
				{lastError}
			</p>
		{/if}
	</div>

	<!-- v1.24.12: BLURT's price and Blurt's network fees, one snapshot every
	     4 hours (the owner: "updated once every 4 hours and say so"). -->
	<div class="mt-4 grid gap-4 sm:grid-cols-2" data-testid="explorer-market">
		<div class="card" data-testid="explorer-price-card">
			<h2 class="font-display text-base font-bold">{$_('explorer.market.price_title')}</h2>
			{#if !marketLoaded}
				<p class="mt-2 text-sm text-ink-500 dark:text-ink-400">{$_('explorer.market.loading')}</p>
			{:else if priceValue === null}
				<p class="mt-2 text-sm text-ink-500 dark:text-ink-400">
					{$_('explorer.market.unavailable')}
				</p>
			{:else}
				<dl class="mt-2 space-y-1 text-sm">
					{#if priceValue.usd !== null}
						<div class="flex justify-between gap-3">
							<dt class="text-ink-500 dark:text-ink-400">{$_('explorer.market.usd_label')}</dt>
							<dd class="font-mono tabular-nums">${formatSignificant(priceValue.usd)}</dd>
						</div>
					{/if}
					{#if priceValue.btc !== null}
						<div class="flex justify-between gap-3">
							<dt class="text-ink-500 dark:text-ink-400">{$_('explorer.market.btc_label')}</dt>
							<dd class="font-mono tabular-nums">{formatSignificant(priceValue.btc)} BTC</dd>
						</div>
					{/if}
					{#if priceValue.xmr !== null}
						<div class="flex justify-between gap-3">
							<dt class="text-ink-500 dark:text-ink-400">{$_('explorer.market.xmr_label')}</dt>
							<dd class="font-mono tabular-nums">{formatSignificant(priceValue.xmr)} XMR</dd>
						</div>
					{/if}
				</dl>
			{/if}
			{#if market}
				<p class="mt-3 text-xs text-ink-500 dark:text-ink-400" data-testid="explorer-price-updated">
					{$_('explorer.market.updated', {
						values: { hours: market.every_hours, time: formatDayMonthTime(market.price.updated_at) }
					})}
				</p>
			{/if}
		</div>
		<div class="card" data-testid="explorer-fees-card">
			<h2 class="font-display text-base font-bold">{$_('explorer.market.fees_title')}</h2>
			{#if !marketLoaded}
				<p class="mt-2 text-sm text-ink-500 dark:text-ink-400">{$_('explorer.market.loading')}</p>
			{:else if feeValue === null}
				<p class="mt-2 text-sm text-ink-500 dark:text-ink-400">
					{$_('explorer.market.unavailable')}
				</p>
			{:else}
				<dl class="mt-2 space-y-1 text-sm">
					<div class="flex justify-between gap-3">
						<dt class="text-ink-500 dark:text-ink-400">{$_('explorer.market.flat_fee_label')}</dt>
						<dd class="font-mono tabular-nums">
							{feeValue.operation_flat_fee_blurt === null
								? '—'
								: `${formatBlurt(feeValue.operation_flat_fee_blurt)} BLURT`}
						</dd>
					</div>
					<div class="flex justify-between gap-3">
						<dt class="text-ink-500 dark:text-ink-400">{$_('explorer.market.kb_fee_label')}</dt>
						<dd class="font-mono tabular-nums">
							{feeValue.bandwidth_kbytes_fee_blurt === null
								? '—'
								: `${formatBlurt(feeValue.bandwidth_kbytes_fee_blurt)} BLURT`}
						</dd>
					</div>
				</dl>
				<p class="mt-2 text-xs text-ink-500 dark:text-ink-400">
					{$_('explorer.market.fees_explain')}
				</p>
			{/if}
			{#if market}
				<p class="mt-3 text-xs text-ink-500 dark:text-ink-400" data-testid="explorer-fees-updated">
					{$_('explorer.market.updated', {
						values: { hours: market.every_hours, time: formatDayMonthTime(market.fees.updated_at) }
					})}
				</p>
			{/if}
		</div>
	</div>

	<aside class="mt-8 grid gap-4 sm:grid-cols-2">
		<a
			href={lp('/explorer/activity')}
			class="card transition hover:-translate-y-1 hover:border-morphit-emerald hover:shadow-lg active:translate-y-0 active:scale-[0.99]"
		>
			<h2 class="font-display text-base font-bold">
				{$_('explorer.nav.activity_title')}
			</h2>
			<p class="mt-1 text-xs text-ink-500 dark:text-ink-400">
				{$_('explorer.nav.activity_description')}
			</p>
		</a>
		{#if showClearnetFallback}
			<a
				href="https://blocks.blurtwallet.com"
				target="_blank"
				rel="noopener noreferrer"
				class="card transition hover:-translate-y-1 hover:border-morphit-emerald hover:shadow-lg active:translate-y-0 active:scale-[0.99]"
			>
				<h2 class="font-display text-base font-bold">
					{$_('explorer.nav.fallback_title')} ↗
				</h2>
				<p class="mt-1 text-xs text-ink-500 dark:text-ink-400">
					{$_('explorer.nav.fallback_description')}
				</p>
			</a>
		{/if}
	</aside>
</section>
