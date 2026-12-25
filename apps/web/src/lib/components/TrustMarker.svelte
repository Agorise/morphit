<script lang="ts">
	/**
	 * TrustMarker (v1.24.11, ADR-0055 M3) — one quiet line saying how
	 * `account` sits in the viewer's own circle of trust: "You rated them
	 * ★★★★★", "You traded with them before", or "Rated 4★ or more by 3
	 * people you trust". Nothing when there is no link (or no session).
	 * `where="chat"` (v1.24.13): the chat header leaves out a good rating you
	 * gave (it would read like a promise about this trade); a poor one still
	 * shows, in amber. See lib/trust/trustCircle.ts.
	 */
	import { onMount } from 'svelte';
	import { _ } from 'svelte-i18n';
	import { getUserBlurtAccount } from '$blurt/ops/profile';
	import { ensureTrustCircle, trustCircle, trustMarkerFor } from '$lib/trust/trustCircle';

	interface Props {
		account: string;
		where?: 'card' | 'chat';
	}
	let { account, where = 'card' }: Props = $props();

	const me = getUserBlurtAccount();
	onMount(() => {
		if (me) void ensureTrustCircle(me);
	});
	const marker = $derived(trustMarkerFor($trustCircle, account, where));

	/** v1.24.12: the stars inside "You rated them ★★★★☆" are gold, like every
	 *  star on the site, while the sentence keeps its colour. The sentence is
	 *  translated with the stars in different places per language, so it is
	 *  split at a marker standing in for them. */
	const STARS_AT = '\u0000';
	const youRated = $derived.by(() => {
		if (marker === null || marker.kind !== 'you_rated') return null;
		const text = $_('trust.you_rated', { values: { stars: STARS_AT } }) as string;
		const at = text.indexOf(STARS_AT);
		const stars = '★'.repeat(marker.rating) + '☆'.repeat(5 - marker.rating);
		return at < 0
			? { before: text, stars, after: '' }
			: { before: text.slice(0, at), stars, after: text.slice(at + STARS_AT.length) };
	});
</script>

{#if marker !== null}
	<p
		class="text-xs {marker.kind === 'you_rated' && marker.poor
			? 'text-amber-700 dark:text-amber-300'
			: 'text-morphit-teal dark:text-morphit-emerald'}"
		data-testid="trust-marker"
	>
		{#if marker.kind === 'you_rated'}
			{#if youRated !== null}{youRated.before}<span class="text-amber-400">{youRated.stars}</span
				>{youRated.after}{/if}
		{:else if marker.kind === 'traded_before'}
			{$_('trust.traded_before')}
		{:else}
			{$_('trust.vouched', { values: { n: marker.n } })}
		{/if}
	</p>
{/if}
