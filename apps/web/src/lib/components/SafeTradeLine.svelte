<script lang="ts">
	/**
	 * SafeTradeLine (v1.24.11, ADR-0055 M4) — the first time two people
	 * trade, a short note at the top of the chat: who usually sends first,
	 * splitting a large trade, a new trader, and that Morphit holds no escrow.
	 * "Got it" hides it for that order (kept on this device).
	 * See lib/trades/safeTradePlan.ts.
	 */
	import { onMount } from 'svelte';
	import { _ } from 'svelte-i18n';
	import { getReputationReceipt } from '$lib/indexer/client';
	import { ensureTrustCircle, trustCircle } from '$lib/trust/trustCircle';
	import { planSafeTrade, SPLIT_FROM_USD } from '$lib/trades/safeTradePlan';
	import { formatFiat } from '$lib/i18n/formatters';
	import { safeLocal } from '$lib/utils/safeStorage';

	interface Props {
		me: string;
		peer: string;
		orderPermlink: string;
		/** The peer's completed trades and score (null: none yet), or null
		 *  while unknown. */
		peerTrades: number | null;
		peerScore: number | null;
		/** What the trade can be worth in USD, or null. */
		orderUsd: number | null;
		/** The chat's step card says who goes first (v1.24.19). */
		guided?: boolean;
	}
	let {
		me,
		peer,
		orderPermlink,
		peerTrades,
		peerScore,
		orderUsd,
		guided = false
	}: Props = $props();

	const KEY = 'morphit.safeTradePlan.dismissed';
	const dismissKey = $derived(`${me}|${peer}|${orderPermlink}`);
	function readDismissed(): string[] {
		try {
			const raw = safeLocal.get(KEY);
			const v = raw ? (JSON.parse(raw) as unknown) : [];
			return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
		} catch {
			return [];
		}
	}
	let dismissed = $state(false);
	let myRecord = $state<{ trades: number; score: number | null } | null>(null);

	onMount(() => {
		dismissed = readDismissed().includes(dismissKey);
		if (dismissed || !me) return;
		void ensureTrustCircle(me);
		void Promise.resolve()
			.then(() => getReputationReceipt(me))
			.then((r) => {
				if (r.ok) {
					myRecord = {
						trades: r.data.summary.trade_count ?? 0,
						score: r.data.summary.reputation_score ?? null
					};
				}
			})
			.catch(() => undefined);
	});

	function gotIt(): void {
		dismissed = true;
		const all = readDismissed();
		if (!all.includes(dismissKey)) all.push(dismissKey);
		// Kept for this visit only when the device refuses storage.
		safeLocal.set(KEY, JSON.stringify(all.slice(-200)));
	}

	const plan = $derived(
		dismissed || myRecord === null || peerTrades === null
			? null
			: planSafeTrade({
					firstTrade:
						$trustCircle === null || $trustCircle.me !== me ? null : !$trustCircle.mine.has(peer),
					myTrades: myRecord.trades,
					myScore: myRecord.score,
					peerTrades,
					peerScore,
					orderUsd
				})
	);
</script>

{#if plan !== null}
	<section
		class="mb-3 rounded-xl border border-morphit-teal/50 bg-white p-3 text-sm dark:bg-ink-900"
		aria-label={$_('safe_trade.title', { values: { peer } }) as string}
		data-testid="safe-trade-plan"
	>
		<p class="font-semibold">{$_('safe_trade.title', { values: { peer } })}</p>
		<ul class="mt-1 list-disc space-y-0.5 ps-5 text-ink-700 dark:text-ink-200">
			{#if !guided}
				<li data-testid="safe-trade-first">
					{#if plan.firstSender === 'me'}
						{$_('safe_trade.you_first', { values: { peer } })}
					{:else if plan.firstSender === 'peer'}
						{$_('safe_trade.peer_first', { values: { peer } })}
					{:else}
						{$_('safe_trade.either', { values: { peer } })}
					{/if}
				</li>
			{/if}
			{#if plan.peerNew}
				<li data-testid="safe-trade-new">{$_('safe_trade.peer_new', { values: { peer } })}</li>
			{/if}
			{#if plan.split}
				<li data-testid="safe-trade-split">
					{$_('safe_trade.split', { values: { usd: formatFiat(SPLIT_FROM_USD, 'USD') } })}
				</li>
			{/if}
			<li>{$_('safe_trade.no_escrow')}</li>
		</ul>
		<button
			type="button"
			class="mt-2 rounded-lg border border-ink-300 px-3 py-1 text-xs font-semibold hover:bg-ink-100 dark:border-ink-600 dark:hover:bg-ink-800"
			onclick={gotIt}
			data-testid="safe-trade-got-it"
		>
			{$_('safe_trade.got_it')}
		</button>
	</section>
{/if}
