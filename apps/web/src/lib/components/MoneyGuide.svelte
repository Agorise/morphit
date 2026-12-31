<script lang="ts">
	/**
	 * One step at a time for a coin traded for money (v1.24.19): bank, PayPal and
	 * the like, or cash face to face. The step is worked out in chat/moneyGuide.ts
	 * from what both have said in the chat; this shows it, and posts what the
	 * reader says next. Sending the coin stays the chat's own window.
	 */
	import type { Snippet } from 'svelte';
	import { _ } from 'svelte-i18n';
	import { beforeNavigate, goto } from '$app/navigation';
	import ConfirmModal from '$components/ConfirmModal.svelte';
	import MoneyDetailsModal from '$components/MoneyDetailsModal.svelte';
	import SparkleButton from '$components/SparkleButton.svelte';
	import StepStars from '$components/StepStars.svelte';
	import TradeStepCard from '$components/TradeStepCard.svelte';
	import { showToast } from '$lib/stores/toast';
	import { namesAmount, type StepNumber } from '$lib/chat/nextStep';
	import {
		agreedMessage,
		askFirstMessage,
		detailsMessage,
		firstMessage,
		isMyMoneyTurn,
		meetMessage,
		moneyArrivedMessage,
		moneySentMessage,
		moneyText,
		type MoneyFacts,
		type MoneyStep,
		type MoneyWays
	} from '$lib/chat/moneyGuide';
	import type { Stars } from '$lib/trades/tradeDone';

	interface Props {
		me: string;
		peer: string;
		iSendAsset: boolean;
		now: { readonly step: StepNumber; readonly what: MoneyStep };
		facts: MoneyFacts;
		ways: MoneyWays;
		/** In person, not from afar. */
		cash: boolean;
		meetChosen: boolean;
		/** Whose record is shorter: that one usually goes first. */
		shorter: 'me' | 'peer' | null;
		currency: string;
		min: number | null;
		max: number | null;
		/** The coin, by name. */
		coin: string;
		sendText: string;
		sendAria: string;
		sendBusy: boolean;
		shareText: string;
		shareAria: string;
		/** The review form is open in the chat. */
		rating: boolean;
		post: (text: string) => Promise<unknown>;
		onSendCoin: () => void;
		onShareAsset: () => void;
		onRate: (n: Stars) => void;
		/** The chat's own quiet links. */
		links?: Snippet;
	}
	let {
		me,
		peer,
		iSendAsset,
		now,
		facts,
		ways,
		cash,
		meetChosen = $bindable(),
		shorter,
		currency,
		min,
		max,
		coin,
		sendText,
		sendAria,
		sendBusy,
		shareText,
		shareAria,
		rating,
		post,
		onSendCoin,
		onShareAsset,
		onRate,
		links
	}: Props = $props();

	const what = $derived(now.what);
	/** "20.00 EUR"; the currency alone while no amount was named. */
	const fixedSum = $derived(min !== null && min === max && min > 0 ? min : null);
	const money = $derived(
		facts.money ?? (fixedSum !== null ? moneyText(fixedSum, currency) : currency.toUpperCase())
	);

	// ─── who goes first ──────────────────────────────────────────────
	const sellerFirst = $derived.by((): boolean => {
		if (facts.coinFirst) return true;
		const who = facts.answeredFirst ?? (facts.details === null ? shorter : null);
		return who !== null && (who === 'me') === iSendAsset;
	});
	const iGoFirst = $derived(sellerFirst === iSendAsset);
	const note = $derived.by((): string => {
		// He names me first though his record is the shorter one, and I did not
		// agree to that: said before I pay.
		if (what === 'pay_money' && !cash && !facts.coinFirst)
			return (facts.answeredFirst ?? shorter) === 'peer' ? t('note_pay_newer') : '';
		if (cash || (what !== 'share_details' && what !== 'wait_details')) return '';
		const newer = facts.answeredFirst === null && !facts.coinFirst && shorter !== null;
		const key = iGoFirst
			? newer
				? 'note_me_newer'
				: 'note_me'
			: newer
				? 'note_peer_newer'
				: 'note_peer';
		return $_(`chat.money_guide.${key}`, { values: { peer } }) as string;
	});
	const mayAsk = $derived(
		iGoFirst &&
			!cash &&
			facts.answeredFirst === null &&
			(what === 'share_details' || what === 'wait_details')
	);
	let answerOpen = $state(false);
	let answerShown = false;
	$effect(() => {
		if (what !== 'answer_first') {
			answerOpen = false;
			answerShown = false;
		} else if (!answerShown) {
			answerShown = true;
			answerOpen = true;
		}
	});

	// ─── what is said ────────────────────────────────────────────────
	let posting = $state(false);
	/** One at a time; a message that did not go out stays in the chat with its
	 *  own "Retry". */
	async function say(text: string): Promise<void> {
		if (posting) return;
		posting = true;
		try {
			await post(text);
		} catch {
			/* shown on the message itself */
		} finally {
			posting = false;
		}
	}
	const t = (key: string, values: Record<string, string> = {}): string =>
		$_(`chat.money_guide.${key}`, { values: { peer, coin, amount: money, ...values } }) as string;

	let form = $state<'details' | 'meet' | null>(null);
	async function sendForm(text: string, amount: number): Promise<void> {
		await post(
			form === 'meet'
				? meetMessage({ where: text, amount, currency })
				: detailsMessage({
						words: t('details_words'),
						details: text,
						amount,
						currency,
						first: sellerFirst ? me : peer,
						second: sellerFirst ? peer : me
					})
		);
		form = null;
	}

	// ─── paying ──────────────────────────────────────────────────────
	let wentToPay = $state(false);
	let askSentOpen = $state(false);
	function goPay(): void {
		if (facts.details === null) {
			askSentOpen = true;
			return;
		}
		wentToPay = true;
		if (!navigator.clipboard) return;
		navigator.clipboard
			.writeText(facts.details)
			.then(() => showToast($_('chat.address.pill_copied') as string, 'success'))
			.catch(() => undefined);
	}
	function backFromPaying(): void {
		if (document.visibilityState === 'visible' && wentToPay && what === 'pay_money')
			askSentOpen = true;
	}
	function sayPaid(): void {
		askSentOpen = false;
		wentToPay = false;
		void say(moneySentMessage($_('chat.step.sent_word') as string, money));
	}
	/** He wrote something himself: "Done, 20 euros". */
	export function wrote(text: string): void {
		if (
			what === 'pay_money' &&
			(wentToPay || namesAmount(text, facts.amount === null ? undefined : String(facts.amount)))
		)
			askSentOpen = true;
	}

	// ─── walking away with something owed ────────────────────────────
	const owes = $derived(what === 'send' || (what === 'pay_money' && facts.coinFirst));
	let leaveOpen = $state(false);
	let leaveAnswered = false;
	let leaveTo: { url: URL; delta?: number } | null = null;
	beforeNavigate((nav) => {
		if (leaveAnswered || !owes || nav.willUnload || nav.to === null || sendBusy) return;
		if (nav.to.url.pathname === nav.from?.url.pathname) return;
		nav.cancel();
		leaveTo = { url: nav.to.url, ...(nav.delta !== undefined ? { delta: nav.delta } : {}) };
		leaveOpen = true;
	});
	function leaveAnyway(): void {
		leaveOpen = false;
		leaveAnswered = true;
		if (leaveTo === null) return;
		if (leaveTo.delta !== undefined) window.history.go(leaveTo.delta);
		else void goto(leaveTo.url);
	}

	// ─── words ───────────────────────────────────────────────────────
	const step = (key: string, values: Record<string, string> = {}): string =>
		$_(`chat.step.${key}`, { values: { peer, coin, amount: money, ...values } }) as string;
	const where = $derived(facts.meeting?.where ?? '');
	const title = $derived.by((): string => {
		switch (what) {
			case 'answer_first':
				return t('answer_title');
			case 'share_details':
				return step('share_payment_title');
			case 'pay_money':
				return facts.coinFirst ? t('pay_title_after') : step('pay_title');
			case 'wait_money':
				return facts.coinFirst ? t('wait_money_title_after') : step('wait_title');
			case 'paid_wait':
				return step('wait_asset_title');
			case 'money_arrived':
				return t('arrived_title');
			case 'suggest_meet':
				return t('suggest_title');
			case 'answer_meet':
				return t('answer_meet_title', {
					where: [where, facts.meeting?.money].filter((p) => p).join(' · ')
				});
			case 'take_cash':
			case 'bring_cash':
				return where;
			case 'stay':
				return t('stay_title');
			case 'share_asset':
				return step('share_asset_title');
			case 'send':
				return step('send_title');
			case 'send_first':
				return t('send_first_title');
			case 'wait_asset':
				return facts.moneyIn ? t('money_there_title') : step('wait_title');
			case 'rate':
				return step('rate_title');
			case 'done':
				return step('done_title');
			default:
				return step('wait_title');
		}
	});
	const text = $derived.by((): string => {
		switch (what) {
			case 'answer_first':
				return t(iSendAsset ? 'answer_text_seller' : 'answer_text_buyer');
			case 'wait_first':
				return t('wait_first_text');
			case 'share_details':
				return t('details_text');
			case 'wait_details':
				return t('wait_details_text');
			case 'pay_money':
				return facts.details === null ? '' : t('pay_text');
			case 'wait_money':
				return t('wait_money_text');
			case 'paid_wait':
				return t('paid_text');
			case 'money_arrived':
				return t('arrived_text');
			case 'suggest_meet':
				return t('suggest_text');
			case 'wait_suggest':
				return t('wait_suggest_text');
			case 'answer_meet':
				return t('answer_meet_text');
			case 'wait_meet':
				return t('wait_meet_text');
			case 'take_cash':
				return t('cash_text');
			case 'bring_cash':
				return t('bring_text');
			case 'stay':
				return t('stay_text');
			case 'wait_asset_address':
				return $_('chat.legs.waiting_asset_address', { values: { peer, asset: coin } }) as string;
			case 'send':
				return cash ? t('send_cash_text') : step('send_text');
			case 'send_first':
				return t('send_first_text');
			case 'wait_asset':
				return step('wait_asset_text');
			case 'rate':
				return rating ? '' : step('rate_text');
			case 'done':
				return step('done_text');
			default:
				return '';
		}
	});
	const both = $derived(ways.remote && ways.inPerson);
</script>

<svelte:window onfocus={backFromPaying} />
<svelte:document onvisibilitychange={backFromPaying} />

{#snippet quiet(label: string, onclick: () => void, testid: string)}
	<button
		type="button"
		class="min-h-11 rounded px-2 py-1 text-xs text-ink-600 underline decoration-dotted underline-offset-2 hover:text-ink-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-300 dark:hover:text-ink-100 sm:min-h-0"
		data-testid={testid}
		disabled={posting}
		{onclick}>{label}</button
	>
{/snippet}

<TradeStepCard step={now.step} mine={isMyMoneyTurn(what)} done={what === 'done'} {title}>
	{#if note !== ''}
		<p
			class="text-sm font-semibold text-morphit-teal dark:text-morphit-lime"
			data-testid="money-first"
		>
			{note}
		</p>
	{/if}
	{#if text !== ''}<p class="text-sm text-ink-700 dark:text-ink-200">{text}</p>{/if}

	{#if what === 'answer_first'}
		<SparkleButton onclick={() => (answerOpen = true)}>{t('answer_button')}</SparkleButton>
	{:else if what === 'share_details'}
		<SparkleButton onclick={() => (form = 'details')} testid="money-share"
			>{t('details_button')}</SparkleButton
		>
	{:else if what === 'pay_money'}
		{#if wentToPay || facts.details === null}
			<SparkleButton onclick={sayPaid} busy={posting} testid="money-paid"
				>{step('i_sent')}</SparkleButton
			>
			{#if facts.details !== null}{@render quiet(t('copy'), goPay, 'money-pay')}{/if}
		{:else}
			<SparkleButton onclick={goPay} testid="money-pay">{t('copy')}</SparkleButton>
			{@render quiet(step('i_sent'), sayPaid, 'money-paid')}
		{/if}
	{:else if what === 'money_arrived'}
		<SparkleButton
			onclick={() => void say(moneyArrivedMessage(t('arrived_words'), money))}
			busy={posting}
			testid="money-here">{t('arrived_button')}</SparkleButton
		>
	{:else if what === 'suggest_meet'}
		<SparkleButton onclick={() => (form = 'meet')} testid="money-meet"
			>{t('suggest_button')}</SparkleButton
		>
	{:else if what === 'answer_meet'}
		<SparkleButton
			onclick={() => void say(agreedMessage(t('answer_meet_yes')))}
			busy={posting}
			testid="money-agree">{t('answer_meet_yes')}</SparkleButton
		>
	{:else if what === 'take_cash'}
		<SparkleButton
			onclick={() => void say(moneyArrivedMessage(t('cash_words'), money))}
			busy={posting}
			testid="money-here">{t('cash_button')}</SparkleButton
		>
	{:else if what === 'share_asset'}
		<SparkleButton onclick={onShareAsset} aria-label={shareAria}>{shareText}</SparkleButton>
	{:else if what === 'send' || what === 'send_first'}
		<SparkleButton onclick={onSendCoin} busy={sendBusy} aria-label={sendAria}
			>{sendText}</SparkleButton
		>
	{:else if what === 'rate' && !rating}
		<StepStars {onRate} />
	{/if}

	<div class="flex flex-wrap items-center justify-center gap-x-4 empty:hidden">
		{#if mayAsk}
			{@render quiet(
				t('ask_first_link'),
				() => void say(askFirstMessage(t('ask_first_words'))),
				'money-ask-first'
			)}
		{/if}
		{#if what === 'wait_money'}
			{@render quiet(
				t('money_here'),
				() => void say(moneyArrivedMessage(t('arrived_words'), money)),
				'money-here'
			)}
		{/if}
		{#if what === 'wait_details'}
			{@render quiet(t('already_paid'), sayPaid, 'money-paid')}
		{/if}
		{#if both && (what === 'share_details' || what === 'wait_details')}
			{@render quiet(t('meet_instead'), () => (meetChosen = true), 'money-meet-instead')}
		{/if}
		{#if what === 'wait_suggest'}
			{@render quiet(t('suggest_button'), () => (form = 'meet'), 'money-meet')}
		{/if}
		{#if what === 'answer_meet' || what === 'wait_meet' || what === 'take_cash' || what === 'bring_cash'}
			{@render quiet(t('suggest_other'), () => (form = 'meet'), 'money-meet')}
		{/if}
		{#if both && meetChosen && facts.meeting === null && (what === 'suggest_meet' || what === 'wait_suggest')}
			{@render quiet(t('pay_instead'), () => (meetChosen = false), 'money-pay-instead')}
		{/if}
		{@render links?.()}
	</div>
</TradeStepCard>

{#if form !== null}
	<MoneyDetailsModal
		mode={form}
		title={form === 'meet' ? t('suggest_title') : step('share_payment_title')}
		{currency}
		amount={(form === 'meet' ? facts.meeting?.amount : null) ?? facts.amount ?? min}
		{min}
		{max}
		onSend={sendForm}
		onCancel={() => (form = null)}
	/>
{/if}
<!-- Going first is a risk: "No" is the button that stands out. Closing the
     window answers nothing. -->
<ConfirmModal
	bind:open={answerOpen}
	title={t('answer_title')}
	body={t(iSendAsset ? 'answer_text_seller' : 'answer_text_buyer')}
	confirmLabel={t(iSendAsset ? 'answer_no_money' : 'answer_no_coin')}
	cancelLabel={t('answer_yes')}
	variant="neutral"
	focusConfirm
	onConfirm={() => {
		answerOpen = false;
		void say(firstMessage(peer, me));
	}}
	onCancel={() => {
		answerOpen = false;
		void say(firstMessage(me, peer));
	}}
	onDismiss={() => (answerOpen = false)}
/>
<ConfirmModal
	bind:open={askSentOpen}
	title={step('ask_sent_title', { coin: money })}
	body={step('ask_sent_text')}
	confirmLabel={step('ask_sent_yes')}
	cancelLabel={step('ask_sent_no')}
	variant="neutral"
	onConfirm={sayPaid}
	onCancel={() => (askSentOpen = false)}
/>
{#if leaveOpen}
	<ConfirmModal
		bind:open={leaveOpen}
		title={step('leave_title')}
		body={what === 'send' ? step('leave_text') : t('owed_text')}
		confirmLabel={what === 'send' ? sendText : t('owed_pay')}
		cancelLabel={step('leave_later')}
		variant="neutral"
		onConfirm={() => {
			leaveOpen = false;
			if (what === 'send') onSendCoin();
			else goPay();
		}}
		onCancel={leaveAnyway}
		onDismiss={() => (leaveOpen = false)}
	/>
{/if}
