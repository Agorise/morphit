<script lang="ts">
	/**
	 * "Step 2 of 4": where a coin-for-coin trade stands, and the one thing to
	 * do now, above the message box (v1.24.19, $lib/chat/nextStep).
	 */
	import type { Snippet } from 'svelte';
	import { _ } from 'svelte-i18n';
	import type { StepNumber } from '$lib/chat/nextStep';

	interface Props {
		step: StepNumber;
		/** Something for this reader to do: the card stands out. */
		mine: boolean;
		/** Every step is behind them. */
		done?: boolean;
		title: string;
		children?: Snippet;
	}
	let { step, mine, done = false, title, children }: Props = $props();
	const STEPS = [1, 2, 3, 4] as const;
</script>

<section
	class="mx-auto flex w-full max-w-md flex-col gap-2 rounded-2xl border bg-white px-4 py-3 dark:bg-ink-800 {mine
		? 'border-morphit-emerald'
		: 'border-ink-200 dark:border-ink-700'}"
	data-testid="trade-step"
	data-step={step}
>
	<div class="flex items-center gap-3">
		<span class="flex-none text-xs font-semibold text-ink-600 dark:text-ink-300"
			>{$_('chat.step.label', { values: { n: step } })}</span
		>
		<span class="flex flex-1 gap-1.5" aria-hidden="true">
			{#each STEPS as n (n)}
				<span
					class="h-1.5 flex-1 rounded-full {n < step || done
						? 'bg-morphit-emerald-bubble'
						: n === step
							? 'bg-morphit-lime'
							: 'bg-ink-200 dark:bg-ink-600'}"
				></span>
			{/each}
		</span>
	</div>
	<p class="text-lg font-bold leading-tight text-ink-900 dark:text-ink-50" role="status">{title}</p>
	{@render children?.()}
</section>
