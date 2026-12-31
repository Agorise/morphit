<script lang="ts">
	/**
	 * Where the money should go, or where the two meet (v1.24.19): one box to
	 * write in and the amount. The chat's money guide (chat/moneyGuide.ts) makes
	 * the message of it.
	 */
	import { onMount } from 'svelte';
	import { _, locale } from 'svelte-i18n';
	import { localeDecimalSeparator, parseAmountInput } from '$lib/orders/amountInput';
	import { redactPrivateKeys } from '$lib/security/privateKeyDetector';

	interface Props {
		mode: 'details' | 'meet';
		title: string;
		currency: string;
		/** Filled in: the order's amount. */
		amount: number | null;
		min: number | null;
		max: number | null;
		/** Throws when the message did not go out. */
		onSend: (text: string, amount: number) => Promise<void>;
		onCancel: () => void;
	}
	let { mode, title, currency, amount, min, max, onSend, onCancel }: Props = $props();

	const MAX_TEXT = 400;
	let text = $state('');
	// svelte-ignore state_referenced_locally
	let sum = $state(
		amount === null ? '' : String(amount).replace('.', localeDecimalSeparator($locale))
	);
	let sending = $state(false);
	let failed = $state(false);
	let box = $state<HTMLTextAreaElement | HTMLInputElement | null>(null);

	/** Typed in his own digits and with his own decimal mark; never guessed. */
	const parsed = $derived(parseAmountInput(sum, $locale));
	const value = $derived(parsed.ok ? parsed.number : NaN);
	const isKey = $derived(redactPrivateKeys(text) !== text);
	const ready = $derived(text.trim().length >= 3 && value >= 0.01 && value < 1e12 && !isKey);

	onMount(() => box?.focus());

	async function send(): Promise<void> {
		if (!ready || sending) return;
		sending = true;
		failed = false;
		try {
			await onSend(mode === 'meet' ? text.replace(/\s+/g, ' ').trim() : text.trim(), value);
		} catch {
			failed = true;
			sending = false;
		}
	}
	const FIELD =
		'mt-1 w-full rounded-lg border border-ink-200 bg-white p-3 text-base dark:border-ink-700 dark:bg-ink-950';
</script>

<div
	class="fixed inset-0 z-50 flex items-end justify-center bg-ink-950/80 backdrop-blur-sm sm:items-center sm:p-4"
	role="dialog"
	aria-modal="true"
	aria-labelledby="money-details-title"
	tabindex="-1"
	data-testid="money-details"
	onclick={(e) => {
		if (e.target === e.currentTarget) onCancel();
	}}
	onkeydown={(e) => {
		if (e.key === 'Escape') onCancel();
	}}
>
	<form
		class="flex max-h-[95dvh] w-full max-w-md flex-col gap-4 overflow-y-auto rounded-t-2xl bg-white p-5 shadow-xl dark:bg-ink-900 sm:rounded-2xl"
		onsubmit={(e) => {
			e.preventDefault();
			void send();
		}}
	>
		<h2
			id="money-details-title"
			class="font-display text-xl font-bold text-ink-900 dark:text-ink-50"
		>
			{title}
		</h2>
		<div>
			<label for="money-details-text" class="block text-sm font-semibold">
				{$_(
					mode === 'meet'
						? 'chat.money_guide.form_meet_label'
						: 'chat.money_guide.form_details_label'
				)}
			</label>
			{#if mode === 'meet'}
				<input
					id="money-details-text"
					dir="auto"
					type="text"
					class={FIELD}
					maxlength={MAX_TEXT}
					autocomplete="off"
					aria-describedby="money-details-help"
					bind:value={text}
					bind:this={box}
				/>
			{:else}
				<textarea
					id="money-details-text"
					dir="auto"
					rows="3"
					class={FIELD}
					maxlength={MAX_TEXT}
					autocomplete="off"
					aria-describedby="money-details-help"
					bind:value={text}
					bind:this={box}
				></textarea>
			{/if}
			<p id="money-details-help" class="mt-1 text-xs text-ink-600 dark:text-ink-300">
				{$_(
					mode === 'meet' ? 'chat.money_guide.form_meet_help' : 'chat.money_guide.form_details_help'
				)}
			</p>
		</div>
		<div>
			<label for="money-details-amount" class="block text-sm font-semibold">
				{$_('chat.money_guide.form_amount_label', { values: { currency } })}
			</label>
			<input
				id="money-details-amount"
				dir="ltr"
				type="text"
				inputmode="decimal"
				class={FIELD}
				maxlength="15"
				autocomplete="off"
				bind:value={sum}
			/>
			{#if min !== null && max !== null && min !== max}
				<p class="mt-1 text-xs text-ink-600 dark:text-ink-300">
					{$_('chat.money_guide.form_amount_range', { values: { min, max } })}
				</p>
			{/if}
			{#if !parsed.ok && parsed.reason === 'ambiguous' && parsed.readings}
				<p class="mt-1 text-xs text-red-700 dark:text-red-300" role="alert">
					{$_('common.amount_input.ambiguous', {
						values: { a: parsed.readings[0], b: parsed.readings[1] }
					})}
				</p>
			{:else if sum.trim() !== '' && !(value >= 0.01 && value < 1e12)}
				<p class="mt-1 text-xs text-red-700 dark:text-red-300" role="alert">
					{$_('chat.address.amount_invalid')}
				</p>
			{/if}
		</div>
		{#if isKey}
			<p class="text-sm font-semibold text-red-700 dark:text-red-300" role="alert">
				{$_('chat.money_guide.form_key')}
			</p>
		{:else if failed}
			<p class="text-sm text-red-700 dark:text-red-300" role="alert">
				{$_('chat.money_guide.form_failed')}
			</p>
		{:else}
			<p class="text-xs text-ink-600 dark:text-ink-300">{$_('chat.money_guide.form_check')}</p>
		{/if}
		<div class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
			<button
				type="button"
				class="min-h-11 rounded-lg border border-ink-200 px-4 py-2 text-sm font-semibold hover:bg-ink-50 dark:border-ink-700 dark:hover:bg-ink-800"
				onclick={onCancel}
			>
				{$_('common.cancel')}
			</button>
			<button
				type="submit"
				class="min-h-11 rounded-lg bg-morphit-btn px-4 py-2 text-sm font-semibold text-morphit-btn-text hover:brightness-110 disabled:opacity-50"
				disabled={!ready || sending}
				data-testid="money-details-send"
			>
				{sending ? $_('common.sending') : $_('chat.money_guide.form_send')}
			</button>
		</div>
	</form>
</div>
