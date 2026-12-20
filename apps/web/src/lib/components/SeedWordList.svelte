<script lang="ts">
	/**
	 * The recovery words as a numbered list, with a Copy button.
	 * Used by onboarding and by Backup keys, so both copy the same way.
	 *
	 * Copy gives `word1 word2 … word12`: no numbers, no line breaks,
	 * which is what password managers and wallets take. A selection
	 * copied by hand (Ctrl+C, right-click Copy) is put in the same form:
	 * the numbers cannot be selected, and the copy handler joins whatever
	 * was selected with single spaces.
	 */
	import CopyButton from '$components/CopyButton.svelte';
	import { normalizeCopiedSeed, seedPhraseText } from '$crypto/seedClipboard';

	let { words }: { words: readonly string[] } = $props();

	let list = $state<HTMLOListElement | null>(null);

	/** The words the selection touches, in list order, when the whole
	 *  selection lies inside this list; null when it reaches outside
	 *  (then the copy is left alone: it holds other text too). */
	function selectedWords(sel: Selection): string[] | null {
		if (!list || sel.rangeCount === 0 || sel.isCollapsed) return null;
		for (let i = 0; i < sel.rangeCount; i++) {
			if (!list.contains(sel.getRangeAt(i).commonAncestorContainer)) return null;
		}
		const ranges = Array.from({ length: sel.rangeCount }, (_, i) => sel.getRangeAt(i));
		const picked: string[] = [];
		list.querySelectorAll<HTMLElement>('[data-seed-word]').forEach((span, i) => {
			if (ranges.some((r) => r.intersectsNode(span))) picked.push(words[i] ?? '');
		});
		// Only numbers selected: read the selected text (which then holds no word).
		return picked.length > 0 ? picked : normalizeCopiedSeed(sel.toString()).split(' ');
	}

	function onCopy(e: ClipboardEvent): void {
		const sel = window.getSelection?.();
		if (!sel || !e.clipboardData) return;
		const picked = selectedWords(sel);
		if (picked === null) return;
		const text = seedPhraseText(picked);
		if (text.length === 0) return;
		e.preventDefault();
		e.clipboardData.setData('text/plain', text);
	}
</script>

<ol
	class="grid grid-cols-2 gap-x-6 gap-y-2 font-mono text-base sm:grid-cols-3"
	data-testid="seed-word-list"
	bind:this={list}
	oncopy={onCopy}
>
	{#each words as word, i}
		<li class="flex items-baseline gap-2">
			<span class="w-6 select-none text-right text-xs text-ink-400" aria-hidden="true"
				>{i + 1}.</span
			>
			<span class="font-semibold" data-seed-word>{word}</span>
		</li>
	{/each}
</ol>
<div class="mt-3">
	<CopyButton
		value={seedPhraseText(words)}
		class="inline-flex items-center gap-1.5 rounded-lg border border-ink-300 bg-white px-3 py-1.5 text-sm font-medium transition hover:bg-ink-50 dark:border-ink-600 dark:bg-ink-800 dark:hover:bg-ink-700"
		idleColorClass="text-ink-700 dark:text-ink-100"
	/>
</div>
