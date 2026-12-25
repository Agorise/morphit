<script lang="ts">
	/**
	 * FeaturedBox — the "🎉 Featured" box above the orderbook's list: the live
	 * featured orders, and nothing else. Hidden when nothing is featured.
	 *
	 * Until v1.24.13 it also drew the featured auction's clearing-price history
	 * under the orders (a sentence, a bar chart, a 7/30/90-day selector). The
	 * owner found it unneeded there. The indexer still serves the series at
	 * /v1/orderbook/featured/clearing-price-history.
	 */
	import { _ } from 'svelte-i18n';
	import FeaturedOrders from '$components/FeaturedOrders.svelte';

	interface Props {
		/** Passed on from the embedded FeaturedOrders (v1.21.17). */
		onFeaturedKeys?: (keys: readonly string[]) => void;
		flashKeys?: ReadonlySet<string>;
	}
	let { onFeaturedKeys, flashKeys }: Props = $props();

	// How many featured orders are live, reported up by <FeaturedOrders>. The
	// <section> is display:none'd (not {#if}-removed) while there are none, so
	// <FeaturedOrders> stays mounted and can report the first one.
	let liveFeaturedCount = $state(0);
	const showCard = $derived(liveFeaturedCount > 0);
</script>

<section class="card mb-4 mt-6" class:hidden={!showCard} aria-labelledby="featured-box-heading">
	<h2 id="featured-box-heading" class="mb-3 font-display text-base font-bold">
		{$_('featured.box_heading')}
	</h2>
	<FeaturedOrders
		embedded
		variant="stack"
		oncount={(n) => (liveFeaturedCount = n)}
		onkeys={onFeaturedKeys}
		{flashKeys}
	/>
</section>
