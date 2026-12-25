<script lang="ts">
	/**
	 * FeaturedBadge — the "🎉 Featured" pill on a featured order's card.
	 *
	 * v1.24.13 (owner's pick, mockup J "Breathing glow and glints"): a soft glow
	 * swells and fades behind the pill while small sparkles light up around its
	 * rim, four during the glow and three after it; then it rests, and starts
	 * again. Decoration only: the word is the badge, everything else is hidden
	 * from screen readers. With "reduce motion" on nothing moves: a faint steady
	 * glow and two still sparkles.
	 *
	 * Only opacity and transform change, so the browser moves ready-made layers
	 * and does not repaint. pointer-events: none lets a click on the pill reach
	 * the card's own link under it.
	 */
	import { _ } from 'svelte-i18n';

	const STAR = 'M12 0c1 8 4 11 12 12-8 1-11 4-12 12-1-8-4-11-12-12 8-1 11-4 12-12z';
	/** Size (px), place on the rim, when in the loop it lights up; `still`
	 *  ones stay, without moving, under reduced motion. */
	const GLINTS: readonly { size: number; at: string; delay: number; gold?: true; still?: true }[] =
		[
			{ size: 13, at: 'top:-8px;right:0', delay: 0.75, still: true },
			{ size: 9, at: 'bottom:-5px;left:11%', delay: 1.1, gold: true, still: true },
			{ size: 8, at: 'top:-6px;left:42%', delay: 1.6 },
			{ size: 11, at: 'bottom:-6px;right:17%', delay: 2.1 },
			{ size: 11, at: 'top:-7px;left:4px', delay: 2.85, gold: true },
			{ size: 9, at: 'bottom:-5px;left:46%', delay: 3.35 },
			{ size: 10, at: 'top:3px;right:-6px', delay: 3.85, gold: true }
		];
</script>

<span class="pointer-events-none relative inline-flex" data-testid="featured-badge">
	<span
		aria-hidden="true"
		class="halo absolute rounded-full bg-gradient-to-r from-morphit-emerald to-morphit-teal"
	></span>
	<span
		class="relative inline-flex items-center gap-1 rounded-full bg-gradient-to-r from-morphit-emerald to-morphit-teal px-2.5 py-0.5 text-xs font-bold text-ink-950"
	>
		🎉 {$_('featured.badge')}
	</span>
	{#each GLINTS as g (g.delay)}
		<svg
			aria-hidden="true"
			focusable="false"
			viewBox="0 0 24 24"
			width={g.size}
			height={g.size}
			class="glint absolute {g.gold ? 'fill-amber-200' : 'fill-white'}"
			class:still={g.still}
			style="{g.at};animation-delay:{g.delay}s"><path d={STAR} /></svg
		>
	{/each}
</span>

<style>
	.halo {
		inset: -3px;
		filter: blur(7px);
		opacity: 0.35;
		animation: halo 5.6s ease-in-out infinite;
	}
	.glint {
		animation: glint 5.6s ease-in-out infinite backwards;
	}
	@keyframes halo {
		0%,
		56%,
		100% {
			opacity: 0.18;
			transform: scale(0.97);
		}
		27% {
			opacity: 0.95;
			transform: scale(1.05);
		}
	}
	@keyframes glint {
		0% {
			opacity: 0;
			transform: scale(0) rotate(-45deg);
		}
		7% {
			opacity: 1;
			transform: scale(1);
		}
		17%,
		100% {
			opacity: 0;
			transform: scale(0) rotate(45deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.halo,
		.glint {
			animation: none;
		}
		.glint:not(.still) {
			display: none;
		}
	}
</style>
