<!--
	"≈ 9.87 USD" beside a coin amount in the chat, or "≈ 500 INR (5.90 USD)" in
	an order that is in rupees: the two agreed on rupees, so that is what the
	amount must be checked against. The price comes from this site's own indexer
	(lib/prices); nothing shows while it is not known.

	`rate`: for the coin the order trades, the order's own price, so that the
	value matches what the two agreed on instead of the market's.
	`since`: when the message was written. The coin's price THEN is not known, so
	for an older message the line says that it is today's.
-->
<script lang="ts">
	import { _ } from 'svelte-i18n';
	import { getPrice, liveUsd, priceStore, type PricedSymbol } from '$lib/prices';
	import { formatFiatCode, formatUsdValue } from '$i18n/formatters';
	import type { OrderFiat } from '$lib/chat/orderRate';

	interface Props {
		coin: string;
		amount: string | number | undefined;
		rate?: { readonly usd: number; readonly fixed: boolean } | null;
		/** The order's currency, when it is not USD. */
		fiat?: OrderFiat | null;
		since?: Date | null;
		class?: string;
	}
	let { coin, amount, rate = null, fiat = null, since = null, class: cls = '' }: Props = $props();

	const REFRESH_MS = 5 * 60_000;
	const OLD_MS = 24 * 60 * 60_000;

	const symbol = $derived(coin.toUpperCase() as PricedSymbol);
	let now = $state(Date.now());
	$effect(() => {
		const s = symbol;
		if (rate !== null) return;
		const read = () => {
			if (document.hidden) return;
			void getPrice(s)
				.catch(() => null)
				.then(() => (now = Date.now()));
		};
		read();
		const timer = setInterval(read, REFRESH_MS);
		return () => clearInterval(timer);
	});

	const usdPerCoin = $derived(rate !== null ? rate.usd : liveUsd($priceStore[symbol], now));
	const usd = $derived(usdPerCoin === null ? NaN : Number(amount) * usdPerCoin);
	const today = $derived(rate?.fixed !== true && since !== null && now - since.getTime() > OLD_MS);
	const text = $derived(
		fiat === null
			? formatUsdValue(usd)
			: `${formatFiatCode(usd * fiat.perUsd, fiat.currency)} (${formatUsdValue(usd)})`
	);
</script>

{#if Number.isFinite(usd) && usd > 0}
	<span class={cls} data-testid="usd-value"
		>{today ? $_('chat.usd_today', { values: { usd: text } }) : `≈ ${text}`}</span
	>
{/if}
