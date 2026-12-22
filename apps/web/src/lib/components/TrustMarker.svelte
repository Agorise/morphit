<script lang="ts">
	/**
	 * TrustMarker (v1.24.11, ADR-0055 M3) — one quiet line saying how
	 * `account` sits in the viewer's own circle of trust: "You rated them
	 * ★★★★★", "You traded with them before", or "Rated 4★ or more by 3
	 * people you trust". Nothing when there is no link (or no session).
	 * See lib/trust/trustCircle.ts.
	 */
	import { onMount } from 'svelte';
	import { _ } from 'svelte-i18n';
	import { getUserBlurtAccount } from '$blurt/ops/profile';
	import { ensureTrustCircle, trustCircle, trustMarkerFor } from '$lib/trust/trustCircle';

	interface Props {
		account: string;
	}
	let { account }: Props = $props();

	const me = getUserBlurtAccount();
	onMount(() => {
		if (me) void ensureTrustCircle(me);
	});
	const marker = $derived(trustMarkerFor($trustCircle, account));
</script>

{#if marker !== null}
	<p
		class="text-xs {marker.kind === 'you_rated' && marker.poor
			? 'text-amber-700 dark:text-amber-300'
			: 'text-morphit-teal dark:text-morphit-emerald'}"
		data-testid="trust-marker"
	>
		{#if marker.kind === 'you_rated'}
			{$_('trust.you_rated', {
				values: { stars: '★'.repeat(marker.rating) + '☆'.repeat(5 - marker.rating) }
			})}
		{:else if marker.kind === 'traded_before'}
			{$_('trust.traded_before')}
		{:else}
			{$_('trust.vouched', { values: { n: marker.n } })}
		{/if}
	</p>
{/if}
