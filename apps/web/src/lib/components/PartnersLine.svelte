<script lang="ts">
	/**
	 * PartnersLine (v1.24.13) — "3 different trading partners": how many
	 * different, independent people `account` has traded with (ADR-0055 M1:
	 * partners who also trade with someone outside this trader's own circle).
	 * It was "Traded with 1 person", which read like a sentence about the
	 * conversation it sat in ("so have I"); it now reads as a fact about the
	 * trader, with a tooltip saying what it counts and why it matters.
	 * Shown in the chat header and on the profile.
	 */
	import { _ } from 'svelte-i18n';
	import Tooltip from './Tooltip.svelte';

	interface Props {
		/** Independent partners (the caller shows nothing for 0). */
		n: number;
		/** Whose partners these are (named in the tooltip). */
		account: string;
		testid: string;
		class?: string;
	}
	let { n, account, testid, class: cls = '' }: Props = $props();
	const tipValues = $derived({ account });
	const line = $derived($_('reputation.partners_line', { values: { n } }));
</script>

<span class={cls} data-testid={testid}>
	<Tooltip textKey="reputation.partners_tip" textValues={tipValues}>
		{#snippet trigger(toggle)}
			<button
				type="button"
				class="cursor-help rounded text-start hover:text-ink-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:hover:text-ink-100"
				aria-label={`${line}. ${$_('reputation.partners_tip', { values: tipValues })}`}
				onclick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					toggle();
				}}>{line}</button
			>
		{/snippet}
	</Tooltip>
</span>
