<script lang="ts">
	/**
	 * "How did your BLURT trade with @bob go?" with five stars, on every page
	 * (v1.24.14), for a finished trade the reader has not rated: one tap opens
	 * that chat with the rating card and the stars already picked. "Later" puts
	 * it off until tomorrow. One trade at a time, the newest.
	 *
	 * Not in a conversation (its own card asks there) and not on My orders (the
	 * list there names every such trade).
	 */
	import { _ } from 'svelte-i18n';
	import { reviewsDue } from '$lib/trades/tradeFollowUp';
	import { putOff, tradeToRate } from '$lib/feedback/rateLater';
	import { sentReviewFor, sentReviewsTick } from '$lib/feedback/sentReviews';
	import type { ReviewDue } from '@morphit/indexer-client';

	let { account, lp }: { account: string; lp: (path: string) => string } = $props();

	let offTick = $state(0);
	const trade = $derived.by((): ReviewDue | null => {
		void $sentReviewsTick;
		void offTick;
		return tradeToRate(
			account,
			$reviewsDue,
			(d) => sentReviewFor(account, d.peer, d.order_permlink) !== null
		);
	});
	const coin = (d: ReviewDue): string => (d.asset === 'BARTER' ? '' : d.asset);
	/** Stars up to the one under the pointer or focus are filled, as on the card. */
	let lit = $state(0);
</script>

{#if trade}
	<aside
		class="border-b border-ink-200 bg-white dark:border-ink-800 dark:bg-ink-900"
		aria-label={$_('rate_bar.aria') as string}
		data-testid="rate-trader-bar"
	>
		<div
			class="mx-auto flex max-w-7xl flex-wrap items-center justify-center gap-x-4 gap-y-1 px-4 py-2 text-sm"
		>
			<p class="min-w-0 break-words text-center text-ink-800 dark:text-ink-100">
				{coin(trade) === ''
					? $_('rate_bar.question_goods', { values: { peer: trade.peer } })
					: $_('rate_bar.question', { values: { peer: trade.peer, asset: coin(trade) } })}
				<a
					href={lp(`/@${trade.order_owner}/${trade.order_permlink}`)}
					class="ms-1 whitespace-nowrap text-xs text-ink-500 underline dark:text-ink-400"
					>{$_('rate_bar.order')}</a
				>
			</p>
			<div class="flex items-center gap-3">
				<div class="flex" role="group" onmouseleave={() => (lit = 0)}>
					{#each [1, 2, 3, 4, 5] as n (n)}
						<a
							href={lp(
								`/chat/${trade.peer}?order=${encodeURIComponent(trade.order_permlink)}&rate=1&stars=${n}`
							)}
							class="px-1 py-1 text-2xl leading-none text-amber-400 focus:outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-morphit-emerald"
							aria-label={$_('rate_bar.star', { values: { n, peer: trade.peer } }) as string}
							onmouseenter={() => (lit = n)}
							onfocus={() => (lit = n)}
							onblur={() => (lit = 0)}>{n <= lit ? '★' : '☆'}</a
						>
					{/each}
				</div>
				<button
					type="button"
					class="text-xs text-ink-500 underline dark:text-ink-400"
					onclick={() => {
						if (trade) putOff(account, trade);
						offTick++;
					}}>{$_('rate_bar.later')}</button
				>
			</div>
		</div>
	</aside>
{/if}
