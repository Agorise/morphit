<!--
	TradeRepCluster — "★★★★★ 5.00 (34) · 1 trade" as ONE unbreakable chunk.

	v1.24.12: the stars are five gold stars filled to the score (RatingChip),
	and the review count and the trade count each explain themselves in a
	tooltip (hover on a computer, tap on a phone). This is THE reputation line:
	order cards, the order page, the chat header, the profile and its review
	lists all draw it through this component (reputation-line-smoke).

	v1.7.5: the rating pill now comes FIRST and the trade count
	sits to its right at text-xs, matching the pill. The count is ICU-pluralised
	("1 trade" / "5 trades"), and zero trades still renders nothing at all.

	v1.5.5 (t155). Two changes ride in this component:

	  1. TRADES AND RATINGS ARE DIFFERENT NUMBERS NOW. Requirement: an order marked completed
	     (not cancelled or expired) counts as one completed trade, even when no stars were left.
	     So the trade count comes
	     from COMPLETED ORDERS (both sides credited), while the star average and
	     its "(34)" still come from RATINGS. Fusing them would make the chip
	     lie — "★5.00 (34)" has to mean 34 ratings back that 5.00, not 34
	     trades.

	  2. IT MUST NEVER BREAK. Requirement: the chunk never breaks internally (no wrap); it stays
	     together, or moves to its own line or to the end of another line where it fits better.
	     Identities and order cards stay compact on mobile and desktop.

	     So: the whole cluster is ONE inline-flex with `whitespace-nowrap` and
	     `flex-none` — it cannot break internally, and it cannot be squeezed by
	     a long display name beside it. Put it in a `flex-wrap` parent and it
	     either sits at the end of the line or drops WHOLE onto the next one.
	     Never do `flex-1`/`min-w-0` on it or a narrow phone will shrink and
	     ellipsis it, which is exactly the mid-chunk break the maintainer doesn't want.

	Renders nothing at all when there is neither a trade nor a rating, so a
	brand-new account's identity row stays tight instead of carrying "0 trades".
-->
<script lang="ts">
	import { _ } from 'svelte-i18n';
	import RatingChip from '$components/RatingChip.svelte';
	import Tooltip from '$components/Tooltip.svelte';
	import { formatCountCompact } from '$lib/i18n/formatters';

	interface Props {
		/** Completed trades (from completed ORDERS, not reviews). */
		tradeCount: number;
		/** Weighted average rating, or null when there are no ratings. */
		rating?: number | null;
		/** How many RATINGS back `rating` — never the trade count. */
		ratingCount?: number;
		/** A size up, for a card that is about this one trader. */
		large?: boolean;
	}

	let { tradeCount, rating = null, ratingCount = 0, large = false }: Props = $props();

	/**  rule 1: zero trades shows NOTHING — not "0 trades". Already the
	 *  behaviour since v1.5.5; pinned by a test so it stays. */
	const showTrades = $derived(tradeCount > 0);
	const showRating = $derived(ratingCount > 0 && rating !== null);
	/**  rules 2+3: "1 trade" singular, "5 trades" plural.
	 *
	 *  TWO values, deliberately. `n` is the RAW count and drives ICU plural
	 *  selection; `count` is the display string, which `formatCountCompact` may
	 *  have turned into "1.2K" — and a string can never match a plural rule, so
	 *  passing only the compacted value would silently pin every locale to
	 *  `other` and reintroduce "1 trades".
	 *
	 *  Doing this in ICU rather than a JS `=== 1` ternary matters beyond English:
	 *  Polish and Russian have FOUR forms (1 / 2-4 / 5-21 / fractions), so
	 *  "singular vs plural" isn't a distinction those languages actually make.
	 *  The locale file states each language's own rules. */
	const tradeValues = $derived({ n: tradeCount, count: formatCountCompact(tradeCount) });
	const tradesText = $derived($_('orderbook.card.trades_only', { values: tradeValues }) as string);
</script>

{#if showTrades || showRating}
	<span class="inline-flex flex-none items-center gap-1.5 whitespace-nowrap">
		<!-- v1.7.5 — RATING FIRST, then the trade count.
		     Requirement: that text goes to the right of the reputation pill, so the pill comes
		     first, right after the new-trader pill (or the display name when there is no
		     new-trader pill).
		     The chunk stays ONE unbreakable inline-flex (see the header) — only the
		     internal order changed, so it still sits at the end of the name line or
		     drops WHOLE onto the next. -->
		{#if showRating}
			<RatingChip count={ratingCount} {rating} {large} />
		{/if}
		{#if showTrades && showRating}
			<span aria-hidden="true" class="opacity-50">·</span>
		{/if}
		{#if showTrades}
			<!-- v1.7.5 — text-xs, matching the rating pill beside it.
			     This span had no size of its own, so it inherited the card's larger
			     body text and read a size bigger than the pill it sits against. -->
			<Tooltip textKey="reputation.trades_tip" textValues={tradeValues}>
				{#snippet trigger(toggle)}
					<button
						type="button"
						data-testid="rep-trade-count"
						class="relative z-10 cursor-help rounded {large
							? 'text-[13px] sm:text-[15px]'
							: 'text-xs'} hover:text-ink-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:hover:text-ink-100"
						aria-label={$_('reputation.trades_tip', { values: tradeValues }) as string}
						onclick={(e) => {
							e.preventDefault();
							e.stopPropagation();
							toggle();
						}}>{tradesText}</button
					>
				{/snippet}
			</Tooltip>
		{/if}
	</span>
{/if}
