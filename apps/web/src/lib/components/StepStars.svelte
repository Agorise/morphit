<script lang="ts">
	/** Five empty stars to tap: the last step of a trade (v1.24.19). */
	import { _ } from 'svelte-i18n';
	import type { Stars } from '$lib/trades/tradeDone';

	let { onRate }: { onRate: (n: Stars) => void } = $props();
	const ALL: readonly Stars[] = [1, 2, 3, 4, 5];
</script>

<div class="flex justify-between">
	{#each ALL as n (n)}
		<button
			type="button"
			class="flex min-h-12 min-w-12 items-center justify-center rounded-lg text-4xl leading-none text-amber-400 transition-transform hover:scale-125 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald"
			data-testid="step-star"
			aria-label={$_('chat.trade_done.stars_aria', { values: { n } }) as string}
			onclick={() => onRate(n)}>☆</button
		>
	{/each}
</div>
