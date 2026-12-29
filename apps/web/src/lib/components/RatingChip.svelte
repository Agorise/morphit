<script lang="ts">
	/**
	 * RatingChip — a trader's stars: "★★★★⯪ 4.62 (23)".
	 *
	 * v1.24.12 (the owner's pick, "option A"): five small GOLD stars, the last
	 * one filled to the exact score (4.62 fills four and most of the fifth),
	 * then the score, then the number of reviews behind it. No pill: the
	 * stars are the badge. Every star on the site is gold now; the owner
	 * asked for no green stars anywhere.
	 *
	 * Two parts, two jobs:
	 *   - stars + score: a button that opens the score explainer
	 *     (TrustScoreModal). The number is a shrunk trust score, not a plain
	 *     average, and nothing on screen says so; the explainer does (v1.8.14).
	 *   - "(23)": a tooltip in plain words on what the number means (hover on
	 *     a computer, tap on a phone).
	 *
	 * Both sit above an order card's card-wide link (`relative z-10`) and stop
	 * the click there, so opening them never also opens the order (v1.8.15).
	 *
	 * The old hollow ☆ below 3 reviews (v1.5.5) is gone with the pill: the
	 * review count sits right beside the stars, and its tooltip says that more
	 * reviews make the stars more trustworthy. The 🌱 chip still marks a new
	 * trader.
	 *
	 * Renders nothing when there are no reviews.
	 */
	import { _, locale } from 'svelte-i18n';
	import { formatCountCompact, formatRating } from '$lib/i18n/formatters';
	import { isRtlLocale } from '$i18n/locales';
	import PartialStars from '$components/PartialStars.svelte';
	import Tooltip from '$components/Tooltip.svelte';
	import TrustScoreModal from '$components/TrustScoreModal.svelte';

	interface Props {
		/** Reviews behind `rating`. Zero → nothing renders. */
		count: number;
		/** The trust score 0–5, or null when there is none. */
		rating: number | null;
		/** A size up, for a card that is about this one trader. */
		large?: boolean;
	}

	const { count, rating, large = false }: Props = $props();

	let explainerOpen = $state(false);

	// 2 decimals in the reader's number format ("4,62" de, "۴٫۶۲" fa).
	const ratingStr = $derived(rating === null ? '—' : formatRating(rating));
	// `n` (raw) picks the plural form; `count` is the display string, which
	// may be compacted ("1.2K") and so can never match a plural rule itself.
	const countValues = $derived({ n: count, count: formatCountCompact(count) });
	const starsLabel = $derived(
		$_('reputation.stars_aria', { values: { rating: ratingStr } }) as string
	);
</script>

{#if count > 0 && rating !== null}
	<span
		class="rating-chip inline-flex flex-none items-center gap-1 whitespace-nowrap {large
			? 'text-[13px] sm:text-[15px]'
			: 'text-xs'}"
	>
		<button
			type="button"
			class="relative z-10 inline-flex items-center gap-1 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald"
			aria-label={starsLabel}
			onclick={(e) => {
				e.preventDefault();
				e.stopPropagation();
				explainerOpen = true;
			}}
		>
			<PartialStars
				value={rating}
				size={large ? 14 : 12}
				label={starsLabel}
				rtl={isRtlLocale($locale)}
			/>
			<span aria-hidden="true" class="font-semibold tabular-nums text-ink-900 dark:text-ink-100"
				>{ratingStr}</span
			>
		</button>
		<Tooltip textKey="reputation.reviews_tip" textValues={countValues}>
			{#snippet trigger(toggle)}
				<button
					type="button"
					data-testid="rating-review-count"
					class="relative z-10 cursor-help rounded text-ink-500 hover:text-ink-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-400 dark:hover:text-ink-100"
					aria-label={$_('reputation.reviews_tip', { values: countValues }) as string}
					onclick={(e) => {
						e.preventDefault();
						e.stopPropagation();
						toggle();
					}}>({countValues.count})</button
				>
			{/snippet}
		</Tooltip>
	</span>

	<!-- The explainer self-portals to <body> (see TrustScoreModal.svelte), so
	     it works inside the nowrap cluster and transformed ancestors. -->
	<TrustScoreModal score={rating} open={explainerOpen} onClose={() => (explainerOpen = false)} />
{/if}
