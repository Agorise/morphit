<script lang="ts">
	/**
	 * The button to press now (v1.24.19): stars twinkle round it, a shine
	 * crosses it and it hops a little every few seconds. Owner: "glowing might
	 * not catch the eye. there needs to be some sort of sparkle or subtle
	 * movement". One on a screen, never two. It holds still for whoever asked
	 * his device for less motion.
	 */
	import type { Snippet } from 'svelte';

	interface Props {
		onclick: () => void;
		busy?: boolean;
		testid?: string;
		'aria-label'?: string;
		children: Snippet;
	}
	let {
		onclick,
		busy = false,
		testid,
		'aria-label': ariaLabel = undefined,
		children
	}: Props = $props();
	const STAR = 'M12 0c1 7 5 11 12 12-7 1-11 5-12 12-1-7-5-11-12-12 7-1 11-5 12-12z';
</script>

<div class="relative w-full" class:hop={!busy}>
	<button
		type="button"
		class="relative min-h-[3.25rem] w-full overflow-hidden rounded-2xl bg-morphit-emerald px-4 py-2 text-lg font-bold text-ink-950 hover:brightness-110 focus:outline-none focus-visible:ring-4 focus-visible:ring-morphit-lime disabled:cursor-wait disabled:opacity-70"
		data-testid={testid}
		aria-label={ariaLabel}
		aria-busy={busy}
		disabled={busy}
		{onclick}
	>
		{@render children()}
		{#if !busy}
			<span class="shine" aria-hidden="true"></span>
		{/if}
	</button>
	{#if !busy}
		<svg class="star one text-amber-200" viewBox="0 0 24 24" aria-hidden="true"
			><path fill="currentColor" d={STAR} /></svg
		>
		<svg class="star two text-morphit-lime" viewBox="0 0 24 24" aria-hidden="true"
			><path fill="currentColor" d={STAR} /></svg
		>
		<svg class="star three text-white" viewBox="0 0 24 24" aria-hidden="true"
			><path fill="currentColor" d={STAR} /></svg
		>
	{/if}
</div>

<style>
	.shine {
		position: absolute;
		inset-block: 0;
		left: 0;
		width: 26%;
		background: rgb(255 255 255 / 0.5);
		transform: translateX(-130%) skewX(-20deg);
		animation: shine 3.2s ease-in-out infinite;
	}
	.hop {
		animation: hop 3.2s ease-in-out infinite;
	}
	.star {
		position: absolute;
		pointer-events: none;
		transform: scale(0);
		animation: twinkle 1.9s ease-in-out infinite;
	}
	.one {
		inset-inline-end: -0.4rem;
		top: -0.75rem;
		width: 1.6rem;
	}
	.two {
		inset-inline-start: -0.4rem;
		top: -0.5rem;
		width: 1.1rem;
		animation-delay: 0.6s;
	}
	.three {
		inset-inline-end: 1.75rem;
		bottom: -0.5rem;
		width: 1rem;
		animation-delay: 1.2s;
	}
	@keyframes shine {
		0%,
		55% {
			transform: translateX(-130%) skewX(-20deg);
		}
		85%,
		100% {
			transform: translateX(420%) skewX(-20deg);
		}
	}
	@keyframes hop {
		0%,
		72%,
		84%,
		94%,
		100% {
			transform: translateY(0);
		}
		78% {
			transform: translateY(-6px);
		}
		89% {
			transform: translateY(-3px);
		}
	}
	@keyframes twinkle {
		0%,
		100% {
			transform: scale(0) rotate(0deg);
		}
		50% {
			transform: scale(1) rotate(90deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.hop,
		.shine,
		.star {
			animation: none;
		}
	}
</style>
