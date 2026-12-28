<script lang="ts">
	/**
	 * PayBlurtModal — confirm + broadcast a BLURT transfer.
	 *
	 * Phase F.3.  Pay-now flow when the buyer wants to send the
	 * BLURT directly from their Morphit-bound account, without
	 * leaving the chat or opening another wallet.
	 *
	 * Flow:
	 *   1. Render summary: amount, recipient, and (if non-empty)
	 *      the opaque memo the seller pinned. See "Memo policy"
	 *      below.
	 *   2. Active-key password prompt.
	 *   3. On confirm → prepareUnsignedTransfer → runWithActiveKey
	 *      (signTransferWithKey) → sendOnce.
	 *      Phase F.5 audit fix (F-18): split sign+broadcast so
	 *      the active key only lives during the synchronous sign.
	 *   4. On success → onPaid(txid) so the parent can
	 *      auto-broadcast a morphit_funds_sent chat payload.
	 *   5. On failure → surface specific error (bad_password,
	 *      locked, broadcast_failed).
	 *   6. No clear answer (a phone that lost its connection) is not a
	 *      failure: the payment may be on its way. sendOnce.ts asks the
	 *      chain, and "try again" is offered only once nothing was sent
	 *      for sure, so nobody pays twice.
	 *
	 * Memo policy: opaque tokens only. The `memo` prop carries a
	 * random alphanumeric token (lowercase, 6..32 chars per
	 * `payload.ts`'s MEMO_RE) that the seller pinned to the
	 * address pill. Goes into the on-chain transfer memo so the
	 * seller can match the payment to this trade. The token is
	 * opaque — random alphanumerics, no trade-specific
	 * identifiers — so anyone scraping the public chain learns
	 * nothing about what the trade was. Both parties already
	 * saw the memo in the encrypted chat where it was generated,
	 * so its meaning is shared between them only. (Pre-Phase-F.4
	 * doc comment said "no memo" — that policy was superseded by
	 * the opaque-token design at Phase F.4 ratification; comment
	 * corrected later.)
	 *
	 * Empty memo means "seller didn't request a memo" — chain
	 * memo field is left empty in that case.
	 *
	 * Active-key requirement: BLURT transfers need active auth.
	 * `runWithActiveKey()` JIT-derives the scalar from the
	 * encrypted active envelope (set up at registration),
	 * passes it to the broadcast, then wipes from memory.  The
	 * password input is also wiped after the call.
	 */

	import { _, locale } from 'svelte-i18n';
	import { formatFiatCode } from '$i18n/formatters';
	import { get } from 'svelte/store';
	import {
		filterAmountTyping,
		formatAmountForInput,
		localeDecimalSeparator,
		parseAmountInput
	} from '$lib/orders/amountInput';
	import { untrack } from 'svelte';
	import { runWithActiveKey } from '$crypto/runWithActiveKey';
	import { liveIdentity } from '$stores/identity';
	import UnlockActiveKeyModal from '$components/UnlockActiveKeyModal.svelte';
	import PasswordScope from '$components/PasswordScope.svelte';
	import UsdValue from '$components/UsdValue.svelte';
	import type { OrderRate } from '$lib/chat/orderRate';
	import sodium from 'libsodium-wrappers-sumo';
	import {
		validateBlurtAmount,
		hasBlurtPrecision,
		MIN_BLURT
	} from '$lib/blurt/sendValidation';
	import {
		prepareUnsignedTransfer,
		signTransferWithKey
	} from '$blurt/sign';
	import { sendOnce, settle, type SendOutcome } from '$blurt/sendOnce';
	import { chatPaymentKey, unclearPayments } from '$blurt/unclearPayments';
	import type { SignedTransaction } from '@beblurt/dblurt';
	import { ChainRejectedError, BroadcastUnavailableError } from '$blurt/broadcastTransport';
	import { classifyChainReason } from '$blurt/broadcastErrorClass';
	import { getUserBlurtAccount } from '$blurt/ops/profile';
	import { formatBlurtAmount } from '$lib/orders/fee';

	interface Props {
		/** Recipient's Blurt account name (validated upstream by
		 *  the address-payload regex). */
		recipient: string;
		/** BLURT amount as a positive number, parsed from the
		 *  address payload's amount field upstream. Optional: in the
		 *  composer "Pay now" flow there is no pill, so the
		 *  amount is entered in-modal instead (see `amountEditable`). */
		amount?: number;
		/** when true, the modal was opened from the composer
		 *  "Pay now" (no pill), so it shows a validated amount INPUT and
		 *  uses that instead of the `amount` prop. The recipient is still
		 *  fixed to `@peer` (never user-editable), so only the amount is
		 *  entered; the same `canPay` guard + broadcast path apply. */
		amountEditable?: boolean;
		/** Phase F.4 — payment memo the seller pinned to the
		 *  address pill.  Goes into the on-chain transfer's memo
		 *  field so the seller can match this payment to this
		 *  trade.  Empty string means "no memo requested" — chain
		 *  memo is left empty.  Buyer cannot edit; we display
		 *  the memo prominently in the confirm summary so they
		 *  know what's about to land on chain. */
		memo: string;
		/** Called when the broadcast succeeds.  Receives the
		 *  on-chain trx_id + the amount actually broadcast so the
		 *  parent can auto-broadcast a morphit_funds_sent payload
		 *  with the correct amount (the composer flow's
		 *  amount is entered in-modal, not known to the parent). */
		onPaid: (result: { trxId: string; blockNum: number; amount: number }) => void;
		/** Called on cancel / dismiss. */
		onCancel: () => void;
		/** optional one-line caption under the amount field explaining a
		 *  pre-filled amount (e.g. "The order's minimum is 500 MXN (≈ 588 BLURT)").
		 *  Empty string renders nothing. */
		payHint?: string;
		/** (v1.23.2) What one BLURT is worth in the order's currency: shows
		 *  "BLURT (≈11 BRL)" beside the amount, following what is typed. */
		fiatPerUnit?: { readonly value: number; readonly currency: string };
		/** (v1.24.11) The amount the other side asked for in the chat. It fills
		 *  the field, which stays editable (a seller who wants to sell at the
		 *  live rate may change it); the dialog says what was asked and how far
		 *  the typed amount is from it, and warns when it is less (their screen
		 *  will show the payment as short). With an ask the order's minimum is
		 *  not a floor: the ask is what both screens check against. */
		askedAmount?: number;
		/** (v1.24.11) Where the market price behind the pre-filled amount came
		 *  from (/v1/listing-fee `blurt_price_source`): "Market price from
		 *  Cexius trades (the median of the last 24 hours)". */
		rateSource?: string;
		/** The order's own price of a BLURT in USD, when it trades BLURT. */
		orderRate?: OrderRate | null;
		/** `amount` is only a suggestion, not the least that may be sent. */
		suggested?: boolean;
		/** A word of care above the amount ('' for none). */
		notice?: string;
		/** The order it pays for: an earlier payment for it without a clear
		 *  answer is asked about first. */
		orderPermlink?: string;
	}

	let {
		recipient,
		amount = 0,
		amountEditable = false,
		memo,
		onPaid,
		onCancel,
		payHint = '',
		fiatPerUnit,
		askedAmount,
		rateSource,
		orderRate = null,
		suggested = false,
		notice = '',
		orderPermlink
	}: Props = $props();

	/** (v1.24.11) The ask, when there is a usable one. */
	const asked = $derived(
		askedAmount !== undefined && Number.isFinite(askedAmount) && askedAmount > 0 ? askedAmount : null
	);
	/** The static key for "Market price from …" (one per known source). */
	const RATE_SOURCE_KEYS: Readonly<Record<string, string>> = {
		cexius: 'chat.pay_blurt.rate_source.cexius',
		blurt_price_feed: 'chat.pay_blurt.rate_source.blurt_price_feed',
		federated: 'chat.pay_blurt.rate_source.federated',
		morphit_native: 'chat.pay_blurt.rate_source.morphit_native'
	};
	const rateSourceKey = $derived(
		rateSource === undefined || rateSource === ''
			? null
			: (RATE_SOURCE_KEYS[rateSource] ?? 'chat.pay_blurt.rate_source.other')
	);

	type Phase =
		| { kind: 'ready' }
		/** `checking`: the first answer was not clear; the chain is being asked. */
		| { kind: 'paying'; checking?: boolean }
		| { kind: 'error'; messageKey: string; detail?: string; retry?: boolean }
		/** Out of reach the whole time: ask again, never pay again. */
		| { kind: 'unclear'; signed: SignedTransaction; amount: number };

	/** Classify a broadcast/prepare failure into a specific, honest message +
	 *  the chain/transport's own words. The generic "check your balance" was
	 *  actively misleading (a transfer can fail with a full balance — e.g. the
	 *  signature doesn't match the account's on-chain active authority, or the
	 *  instance is unreachable). Blurt meters ops with a tiny BLURT fee (not
	 *  RC/mana), so balance is rarely the real cause. */
	function classifyBroadcastError(e: unknown): { messageKey: string; detail?: string } {
		if (e instanceof ChainRejectedError && classifyChainReason(e.message) === 'low_blurt') {
			return { messageKey: 'common.broadcast_err.low_blurt' };
		}
		if (e instanceof ChainRejectedError) {
			return { messageKey: 'chat.pay_blurt.error.chain_rejected', detail: e.message };
		}
		if (e instanceof BroadcastUnavailableError) {
			return { messageKey: 'chat.pay_blurt.error.instance_unreachable', detail: e.message };
		}
		return {
			messageKey: 'chat.pay_blurt.error.broadcast_failed',
			detail: e instanceof Error ? e.message : undefined
		};
	}

	let phase = $state.raw<Phase>({ kind: 'ready' });
	let passwordInput = $state('');
	let passwordError = $state('');
	/** format a seed number to a clean BLURT-precision input string
	 *  (≤3 decimals, no trailing zeros / scientific notation) so a pre-filled
	 *  value can never fail the shape check through float representation. */
	function seedToInput(n: number): string {
		// v1.20.0 G6 — written in the active locale's decimal mark so the
		// locale-aware parser reads it back exactly ("12,5" in de).
		return formatAmountForInput(Number(n.toFixed(3)), get(locale));
	}

	/** the in-modal amount for the composer flow. Ignored
	 *  when `amountEditable` is false (the pill-provided `amount` is used
	 *  verbatim, exactly as before).
	 *  pre-filled with the order-minimum seed (passed via `amount`
	 *  in the composer flow) so the field starts VALID and the user can just
	 *  confirm — or raise it. Previously it started empty, which left the
	 *  amount invalid, `canPay` false, and no Send button in sight. */
	let enteredAmount = $state(
		untrack(() =>
			amountEditable && Number.isFinite(amount) && amount > 0 ? seedToInput(amount) : ''
		)
	);

	const myAccount = getUserBlurtAccount();
	const paymentKey = untrack(() => chatPaymentKey(myAccount ?? '', recipient, orderPermlink));
	untrack(() => {
		const earlier = unclearPayments.get(paymentKey);
		if (earlier === undefined) return;
		const { signed, legs } = earlier;
		phase = { kind: 'unclear', signed, amount: Number.parseFloat(legs[0]!.amount) };
	});

	/** the amount that will actually be sent: the entered
	 *  value in composer mode, otherwise the pill-provided prop. Parsed
	 *  to a number so the SAME validation + formatting applies to both. */
	/** the field keeps what the user typed (either
	 *  decimal mark, any digit script); this reads it with the active locale's
	 *  conventions. The old sanitizer deleted every "," as it was typed, so a
	 *  German "12,5" paid 125 BLURT. Ambiguous input ("1,234" in en) is
	 *  refused, never guessed. */
	const enteredParse = $derived(parseAmountInput(enteredAmount, $locale));
	/** Canonical ASCII form of the typed amount ('' when unreadable). */
	const enteredCanonical = $derived(enteredParse.ok ? enteredParse.value : '');
	const effectiveAmount = $derived(
		amountEditable ? (enteredParse.ok ? enteredParse.number : Number.NaN) : amount
	);
	/** v1.23.2: "(≈11 BRL)" for the amount as it stands ('' when unknown). */
	const fiatEquivalent = $derived(
		fiatPerUnit !== undefined && Number.isFinite(effectiveAmount) && effectiveAmount > 0
			? formatFiatCode(effectiveAmount * fiatPerUnit.value, fiatPerUnit.currency)
			: ''
	);
	const formattedAmount = $derived(
		formatBlurtAmount(Number.isFinite(effectiveAmount) && effectiveAmount > 0 ? effectiveAmount : 0)
	);

	/** a BLURT transfer is signed with the ACTIVE key. An account
	 *  imported posting-only has no active key on this device, so the transfer
	 *  can never be signed. We used to let the user pick an amount, type their
	 *  password, and only then fail with "Could not send the transfer." The
	 *  wallet's Send button has always been gated on exactly this
	 *  (`MyBalanceCard`); the chat's Pay now was not. Same guard, same rule.
	 *
	 *  Deliberately NOT hiding the Pay-now button: a user whose account can't
	 *  pay deserves to learn WHY and what to do about it, not to watch a control
	 *  quietly vanish. */
	/** CAPABILITY, not provenance. A 'posting-active' session — a
	 *  posting-only import that chose to keep its verified Active key on this
	 *  device — CAN sign a transfer. Asking `origin === 'morphit-seed'` would
	 *  wrongly deny it. Ask whether the key is actually there. */
	const hasActiveKey = $derived(($liveIdentity?.activePublicKey ?? null) !== null);

	/** #24 — the password is REQUIRED. It was absent from `canPay`, so the Pay
	 *  button sat enabled over an empty field. Non-empty is the gate; the real
	 *  check is the Argon2id unlock at submit (too slow to run per keystroke). */
	const passwordFilled = $derived(passwordInput.length > 0);

	/** #24 — real amount validation. `formatBlurtAmount` serialises with
	 *  `toFixed(3)`, which ROUNDS: an entered `1.0006` would broadcast `1.001`
	 *  (more BLURT than the user chose) and `0.0004` would build `0.000 BLURT`.
	 *  No balance is available in this modal, so the ceiling is left to the
	 *  chain — but precision and the floor are enforced here.
	 *
	 *  A pill-provided amount is a number, not typed text; it gets the same
	 *  grid check, because rounding an amount the user didn't type is the same
	 *  bug with no field to complain in. */
	const amountCheck = $derived(
		enteredParse.ok
			? validateBlurtAmount(enteredCanonical, Number.POSITIVE_INFINITY)
			: { precisionOk: true, valid: false }
	);
	const amountPrecisionOk = $derived(amountEditable ? amountCheck.precisionOk : true);

	/** the order's minimum in BLURT (the seed passed via `amount` in
	 *  the composer flow). The user may RAISE the amount but not drop it below
	 *  this floor; too-low gets a red border + a specific message. Falls back
	 *  to the absolute MIN_BLURT when the order min couldn't be derived (seed
	 *  0), so the field is still floored at the chain minimum. */
	const orderMinBlurt = $derived(
		asked === null && !suggested && amountEditable && Number.isFinite(amount) && amount > 0
			? amount
			: MIN_BLURT
	);
	const enteredNum = $derived(enteredParse.ok ? enteredParse.number : Number.NaN);
	const aboveOrderMin = $derived(
		!amountEditable || (Number.isFinite(enteredNum) && enteredNum + 1e-9 >= orderMinBlurt)
	);

	const amountValid = $derived(
		amountEditable
			? amountCheck.valid && aboveOrderMin
			: Number.isFinite(amount) && amount >= MIN_BLURT && hasBlurtPrecision(amount)
	);

	/** Sanity guards.  These should never trip via real UI — the
	 *  pay-now button is disabled when the conditions aren't met
	 *  — but defense in depth. */
	const canPay = $derived(
		myAccount !== null &&
			myAccount !== recipient &&
			hasActiveKey &&
			amountValid &&
			passwordFilled
	);

	/** whether to show the confirm summary + credential entry.  This
	 *  MUST be independent of `passwordFilled` and `hasActiveKey`: the password
	 *  field (active-key path) AND the posting-only UnlockActiveKeyModal both
	 *  live INSIDE the summary, so gating the summary on `canPay` (which
	 *  requires those) was circular — the control needed to fill the password
	 *  sat behind a gate that required the password already filled, and the
	 *  posting-only unlock branch was unreachable entirely.  The Pay button
	 *  stays gated on `canPay` (amount + password + active key). */
	const amountReady = $derived(
		myAccount !== null && myAccount !== recipient && amountValid
	);

	/** red border when the typed amount is present but invalid (bad
	 *  numeric shape, or below the order minimum). Empty stays neutral. */
	const amountFieldInvalid = $derived(
		amountEditable && enteredAmount.trim().length > 0 && !amountValid
	);

	/** the order minimum, formatted for the below-minimum message. */
	const minBlurtDisplay = $derived(formatBlurtAmount(orderMinBlurt));

	/** (v1.24.11) How the amount being sent compares with the ask: null when
	 *  there is none or nothing usable is typed. Compared at BLURT's precision. */
	const askedDiff = $derived.by((): { kind: 'same' | 'more' | 'less'; diff: number } | null => {
		if (asked === null || !Number.isFinite(effectiveAmount) || effectiveAmount <= 0) return null;
		const milli = Math.round(effectiveAmount * 1000) - Math.round(asked * 1000);
		if (milli === 0) return { kind: 'same', diff: 0 };
		return { kind: milli > 0 ? 'more' : 'less', diff: Math.abs(milli) / 1000 };
	});

	/** / v1.20.0 G6 — drop keystrokes that can never be part of an
	 *  amount (letters, symbols). Digits of any script, both decimal marks and
	 *  grouping stay visible; `parseAmountInput` reads them and the precision
	 *  check (≤3 decimals) reports too many decimals instead of silently
	 *  truncating. The old version deleted every "," — "12,5" became "125".
	 *  Reads the DOM value (not the bound state) so it is independent of
	 *  listener ordering; reflects the cleaned value immediately. */
	function sanitizeAmount(e: Event): void {
		const el = e.currentTarget as HTMLInputElement;
		const v = filterAmountTyping(el.value);
		enteredAmount = v;
		if (el.value !== v) el.value = v;
	}

	/** Hand the signed payment in, once, and say what became of it. `paid` is
	 *  the amount that was signed. */
	async function deliver(signed: SignedTransaction, paid: number): Promise<void> {
		showOutcome(
			await sendOnce(signed, () => (phase = { kind: 'paying', checking: true })),
			signed,
			paid
		);
	}
	async function checkAgain(signed: SignedTransaction, paid: number): Promise<void> {
		phase = { kind: 'paying', checking: true };
		showOutcome(await settle(signed), signed, paid);
	}
	function showOutcome(outcome: SendOutcome, signed: SignedTransaction, paid: number): void {
		if (outcome.kind === 'unclear') {
			const amount = `${paid.toFixed(3)} BLURT`;
			unclearPayments.set(paymentKey, { signed, legs: [{ to: recipient, amount, memo }] });
		} else unclearPayments.delete(paymentKey);
		if (outcome.kind === 'sent') {
			onPaid({ trxId: outcome.trxId, blockNum: outcome.block ?? 0, amount: paid });
		} else if (outcome.kind === 'unclear') {
			phase = { kind: 'unclear', signed, amount: paid };
		} else if (outcome.kind === 'not_sent') {
			phase = { kind: 'error', messageKey: 'profile.send.error_not_sent', retry: true };
		} else {
			// Surface the CHAIN's real reason (e.g. "missing required active
			// authority") — not a misleading balance hint.
			phase = { kind: 'error', ...classifyBroadcastError(outcome.error), retry: true };
		}
	}

	/** a posting-only session unlocked its Active key just for this
	 *  payment. The scalar exists in memory for the ~10ms signing window and is
	 *  then wiped with `sodium.memzero`; it is NEVER written to the keystore.
	 *
	 *  Requirement: the user continues seamlessly, without losing their place — so this
	 *  resumes the payment with the amount already
	 *  typed, rather than closing the modal and making them start over. */
	async function payWithEphemeralActiveKey(activeScalar: Uint8Array): Promise<void> {
		if (!amountValid || myAccount === null || myAccount === recipient) return;
		phase = { kind: 'paying' };
		const paid = effectiveAmount;
		let signed;
		try {
			const unsignedTx = await prepareUnsignedTransfer(
				myAccount,
				recipient,
				formattedAmount,
				memo
			);
			signed = signTransferWithKey(unsignedTx, activeScalar);
		} catch (e) {
			phase = { kind: 'error', ...classifyBroadcastError(e), retry: true };
			return;
		} finally {
			// Wipe on every path out, including a failed prepare: the key must
			// not outlive the signature.
			sodium.memzero(activeScalar);
		}
		await deliver(signed, paid);
	}

	async function confirm(): Promise<void> {
		if (!canPay) return;
		if (passwordInput.length === 0) {
			passwordError = $_('chat.pay_blurt.error.password_required') as string;
			return;
		}
		passwordError = '';
		phase = { kind: 'paying' };

		// Phase F.5 audit fix (F-18) — split sign + broadcast so
		// the active key only lives for the ~10ms signing window,
		// not the 200-2000ms network roundtrip.
		//
		// 1. Prepare the unsigned transaction (network call for
		//    ref_block info, no key in scope).
		// 2. Sign inside runWithActiveKey — closure scope holds
		//    activePriv only for the duration of the synchronous
		//    signTransferWithKey call.
		// 3. Broadcast outside — no keys in scope.
		const paid = effectiveAmount;
		let unsignedTx;
		try {
			unsignedTx = await prepareUnsignedTransfer(
				myAccount as string,
				recipient,
				formattedAmount,
				memo // Phase F.4 — empty when seller didn't request one
			);
		} catch (e) {
			// Hygiene: clear password if we're bailing before the
			// active-key path even runs.
			passwordInput = '';
			phase = { kind: 'error', ...classifyBroadcastError(e), retry: true };
			return;
		}

		const r = await runWithActiveKey(passwordInput, async (activePriv) => {
			return signTransferWithKey(unsignedTx, activePriv);
		});
		passwordInput = '';

		if (r.ok) {
			// Active key wiped already; the signed transaction holds only signatures.
			await deliver(r.value, paid);
			return;
		}
		if (r.kind === 'bad_password') {
			phase = { kind: 'ready' };
			passwordError = $_('chat.pay_blurt.error.bad_password') as string;
		} else if (r.kind === 'identity_mismatch') {
			phase = {
				kind: 'error',
				messageKey: 'crypto.error.identity_mismatch'
			};
		} else if (r.kind === 'locked') {
			phase = {
				kind: 'error',
				messageKey: 'chat.pay_blurt.error.no_active_envelope'
			};
		} else if (r.kind === 'password_empty') {
			phase = { kind: 'ready' };
		} else {
			// Sign-time failure — the signing callback threw (malformed key or
			// crypto error). Surface it distinctly from a chain rejection, with
			// the underlying reason when the keystore exposed one.
			phase = {
				kind: 'error',
				messageKey: 'chat.pay_blurt.error.sign_failed',
				detail: r.cause instanceof Error ? r.cause.message : undefined
			};
		}
	}

	function onBackdropClick(e: MouseEvent): void {
		// Don't dismiss during paying — broadcast is in flight.
		if (phase.kind === 'paying') return;
		if (e.target === e.currentTarget) onCancel();
	}
</script>

<div
	class="fixed inset-0 z-50 flex items-center justify-center bg-ink-950/80 p-4 backdrop-blur-sm"
	role="dialog"
	aria-modal="true"
	aria-labelledby="pay-blurt-heading"
	onclick={onBackdropClick}
	onkeydown={(e) => {
		if (e.key === 'Escape' && phase.kind !== 'paying') onCancel();
	}}
	tabindex="-1"
>
	<div class="card max-h-[95dvh] overflow-y-auto overscroll-contain w-full max-w-md">
		<h2 id="pay-blurt-heading" class="font-display text-xl font-bold">
			{$_('chat.pay_blurt.title', { values: { recipient } })}
		</h2>

		{#if notice !== ''}
			<p
				class="mt-3 rounded-lg border border-amber-400 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-600 dark:bg-amber-950 dark:text-amber-200"
				data-testid="pay-blurt-notice"
			>
				{notice}
			</p>
		{/if}
		{#if amountEditable}
			<!-- composer "Pay now": the amount is entered here
			     (there is no address pill to carry it). Validated to a
			     positive BLURT number; the confirmation summary + Send
			     button below appear only once it is valid. The recipient
			     stays fixed to @peer — only the amount is user-entered. -->
			<label class="mt-5 block">
				<span class="text-sm font-semibold">{$_('chat.pay_blurt.amount_label')}</span>
				<!-- v1.23.2: field, ticker and the fiat it is worth: [2752.096] BLURT (≈11 BRL) -->
				<span class="mt-1 flex items-center gap-2">
					<input
						type="text"
						value={enteredAmount}
						oninput={sanitizeAmount}
						maxlength="20"
						inputmode="decimal"
						autocomplete="off"
						disabled={phase.kind === 'paying' || phase.kind === 'unclear'}
						placeholder={$_('chat.pay_blurt.amount_placeholder') as string}
						class="w-40 min-w-0 flex-none rounded-lg border bg-white px-3 py-2 font-mono text-sm dark:bg-ink-900 {amountFieldInvalid
							? 'border-red-500 dark:border-red-500'
							: 'border-ink-300 dark:border-ink-700'}"
					/>
					<span class="flex-none text-sm font-semibold">BLURT</span>
					{#if fiatEquivalent !== ''}
						<span class="min-w-0 truncate text-sm text-ink-600 dark:text-ink-300"
							>(≈<bdi>{fiatEquivalent}</bdi>)</span
						>
					{/if}
				</span>
				{#if fiatEquivalent === '' || fiatPerUnit?.currency.toUpperCase() !== 'USD'}
					<UsdValue
						coin="blurt"
						amount={effectiveAmount}
						rate={orderRate}
						class="mt-1 block text-sm text-ink-600 dark:text-ink-300"
					/>
				{/if}
				{#if payHint}
					<p class="mt-1 text-xs text-morphit-teal dark:text-morphit-emerald">{payHint}</p>
				{/if}
				{#if asked !== null && askedDiff !== null}
					{#if askedDiff.kind === 'less'}
						<!-- v1.24.11: sending less than asked is allowed (the seller may
						     sell at the live rate), but their screen will flag it. -->
						<p
							class="mt-1 rounded border border-amber-400 bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:border-amber-600 dark:bg-amber-950 dark:text-amber-200"
							data-testid="pay-blurt-asked-less"
						>
							{$_('chat.pay_blurt.asked_less', {
								values: {
									recipient,
									asked: formatBlurtAmount(asked),
									diff: formatBlurtAmount(askedDiff.diff)
								}
							})}
						</p>
					{:else}
						<p class="mt-1 text-xs text-ink-600 dark:text-ink-300" data-testid="pay-blurt-asked">
							{askedDiff.kind === 'more'
								? $_('chat.pay_blurt.asked_more', {
										values: {
											recipient,
											asked: formatBlurtAmount(asked),
											diff: formatBlurtAmount(askedDiff.diff)
										}
									})
								: $_('chat.pay_blurt.asked_line', {
										values: { recipient, asked: formatBlurtAmount(asked) }
									})}
						</p>
					{/if}
				{/if}
				{#if rateSourceKey !== null}
					<p class="mt-1 text-xs text-ink-500 dark:text-ink-400" data-testid="pay-blurt-rate-from">
						{$_(rateSourceKey)}
					</p>
				{/if}
				<!-- The amount error must key off the AMOUNT, not `canPay`. `canPay` now
				     also requires the password and an active key, so keying off it
				     would shout "invalid amount" at someone whose amount is fine and
				     whose password is merely still empty. -->
				{#if enteredAmount.trim().length > 0 && !enteredParse.ok}
					<p class="mt-1 text-xs text-red-600 dark:text-red-400">
						{enteredParse.reason === 'ambiguous' && enteredParse.readings
							? $_('common.amount_input.ambiguous', {
									values: { a: enteredParse.readings[0], b: enteredParse.readings[1] }
								})
							: $_('common.amount_input.invalid', {
									values: { sep: localeDecimalSeparator($locale) }
								})}
					</p>
				{:else if enteredAmount.trim().length > 0 && !amountPrecisionOk}
					<p class="mt-1 text-xs text-red-600 dark:text-red-400">
						{$_('chat.pay_blurt.error_amount_precision')}
					</p>
				{:else if enteredAmount.trim().length > 0 && amountPrecisionOk && !aboveOrderMin}
					<p class="mt-1 text-xs text-red-600 dark:text-red-400">
						{$_('chat.pay_blurt.error_below_min', { values: { min: minBlurtDisplay } })}
					</p>
				{:else if enteredAmount.trim().length > 0 && !amountValid && myAccount !== null && myAccount !== recipient}
					<p class="mt-1 text-xs text-red-600 dark:text-red-400">
						{$_('chat.pay_blurt.error.invalid_amount')}
					</p>
				{/if}
			</label>
		{/if}

		{#if !amountReady}
			{#if myAccount === null || myAccount === recipient || !amountEditable}
				<div
					class="mt-5 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:border-red-700 dark:bg-red-950 dark:text-red-200"
				>
					{#if myAccount === null}
						{$_('chat.pay_blurt.error.no_account')}
					{:else if myAccount === recipient}
						{$_('chat.pay_blurt.error.self_pay')}
					{:else}
						{$_('chat.pay_blurt.error.invalid_amount')}
					{/if}
				</div>
				<div class="mt-5 flex justify-center">
					<button
						type="button"
						class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold hover:border-ink-400 dark:border-ink-700"
						onclick={onCancel}
					>
						{$_('common.close')}
					</button>
				</div>
			{:else}
				<!-- editable + amount not entered yet: no scary
				     error (the input above guides the user); offer Cancel. -->
				<div class="mt-5 flex justify-center">
					<button
						type="button"
						class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold hover:border-ink-400 dark:border-ink-700"
						onclick={onCancel}
					>
						{$_('common.cancel')}
					</button>
				</div>
			{/if}
		{:else}
			<!-- Summary card -->
			<div class="mt-5 rounded-lg border-2 border-morphit-emerald/40 bg-morphit-emerald/5 p-4">
				<dl class="space-y-2 text-sm">
					<div class="flex justify-between gap-4">
						<dt class="font-semibold text-ink-600 dark:text-ink-300">
							{$_('chat.pay_blurt.amount_label')}
						</dt>
						<dd class="font-mono font-bold text-morphit-emerald">
							{formattedAmount}
						</dd>
					</div>
					<div class="flex justify-between gap-4">
						<dt class="font-semibold text-ink-600 dark:text-ink-300">
							{$_('chat.pay_blurt.recipient_label')}
						</dt>
						<dd class="break-all font-mono">{recipient}</dd>
					</div>
					<div class="flex justify-between gap-4">
						<dt class="font-semibold text-ink-600 dark:text-ink-300">
							{$_('chat.pay_blurt.from_label')}
						</dt>
						<dd class="break-all font-mono text-ink-500 dark:text-ink-500">{myAccount}</dd>
					</div>
					{#if memo !== ''}
						<div class="flex justify-between gap-4">
							<dt class="font-semibold text-ink-600 dark:text-ink-300">
								{$_('chat.pay_blurt.memo_label')}
							</dt>
							<dd class="break-all font-mono font-bold text-red-700 dark:text-red-300">
								{memo}
							</dd>
						</div>
					{/if}
				</dl>
			</div>

			{#if memo !== ''}
				<p class="mt-3 text-xs text-ink-500 dark:text-ink-400">
					{$_('chat.pay_blurt.with_memo_notice')}
				</p>
			{/if}

			{#if phase.kind === 'paying' && phase.checking}
				<p
					class="mt-4 rounded-lg border border-amber-300/60 bg-amber-50 p-2.5 text-sm text-amber-900 dark:border-amber-700/50 dark:bg-amber-950/40 dark:text-amber-200"
					role="status"
					data-testid="payment-checking"
				>
					{$_('profile.send.checking')}
				</p>
			{/if}

			{#if phase.kind === 'error'}
				<div
					class="mt-5 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:border-red-700 dark:bg-red-950 dark:text-red-200"
				>
					<p>{$_(phase.messageKey)}</p>
					{#if phase.detail}
						<p class="mt-1 break-words font-mono text-xs opacity-80">{phase.detail}</p>
					{/if}
				</div>
				<div class="mt-5 flex justify-center gap-2">
					<button
						type="button"
						class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold hover:border-ink-400 dark:border-ink-700"
						onclick={onCancel}
					>
						{$_('common.close')}
					</button>
					{#if phase.retry}
						<button
							type="button"
							class="rounded-lg bg-morphit-btn px-4 py-2 text-sm font-semibold text-morphit-btn-text hover:brightness-110"
							onclick={() => (phase = { kind: 'ready' })}
						>
							{$_('common.retry')}
						</button>
					{/if}
				</div>
			{:else if phase.kind === 'unclear'}
				{@const p = phase}
				<div
					class="mt-5 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
					role="status"
					data-testid="payment-unclear"
				>
					{$_('profile.send.unclear')}
				</div>
				<div class="mt-5 flex justify-center gap-2">
					<button
						type="button"
						class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold hover:border-ink-400 dark:border-ink-700"
						onclick={onCancel}
					>
						{$_('common.close')}
					</button>
					<button
						type="button"
						class="rounded-lg bg-morphit-btn px-4 py-2 text-sm font-semibold text-morphit-btn-text hover:brightness-110"
						onclick={() => checkAgain(p.signed, p.amount)}
					>
						{$_('profile.send.check_again')}
					</button>
				</div>
			{:else if !hasActiveKey}
				<!-- #25 / this account was imported posting-only, so there
				     is no active key on this device and a transfer can never be signed
				     with what we hold. Rather than a dead end (or, worse, collecting a
				     password that cannot work), unlock IN PLACE and resume: the amount
				     above stays exactly where the user typed it.
				     The CTA stays disabled while the amount is invalid — we never
				     enable a button first and explain afterwards. -->
				<UnlockActiveKeyModal
					account={myAccount ?? ''}
					canProceed={amountValid}
					onUnlocked={payWithEphemeralActiveKey}
					onCancel={onCancel}
				/>
			{:else}
				<!-- Password input, in its own form (PasswordScope): outside one, a
				     password manager writes the saved user name into a field above. -->
				<PasswordScope account={myAccount}>
					<label class="mt-5 block">
						<span class="text-sm font-semibold">
							<!-- "Active key password" / "Your password" told the user
							     nothing. Morphit stores the ACTIVE KEY encrypted; this field is
							     the password that unlocks it. One field, not two. -->
							{$_('chat.pay_blurt.password_label', { values: { account: myAccount ?? '' } })}
						</span>
						<input
							type="password"
							maxlength="64"
							bind:value={passwordInput}
							autocomplete="current-password"
							disabled={phase.kind === 'paying'}
							class="mt-1 w-full rounded-lg border border-ink-300 bg-white px-3 py-2 text-sm dark:border-ink-700 dark:bg-ink-900"
						/>
						<p class="mt-1 text-xs text-ink-500 dark:text-ink-400">
							{$_('chat.pay_blurt.password_hint')}
						</p>
						{#if passwordError}
							<p class="mt-1 text-xs text-red-600 dark:text-red-400">
								{passwordError}
							</p>
						{/if}
					</label>
				</PasswordScope>



				<div class="mt-5 flex justify-center gap-2">
					<button
						type="button"
						class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold hover:border-ink-400 dark:border-ink-700"
						onclick={onCancel}
						disabled={phase.kind === 'paying'}
					>
						{$_('common.cancel')}
					</button>
					<!-- #24 — the Pay button was gated ONLY on "not currently paying": it
					     sat enabled over an empty password and an unvalidated amount. -->
					<button
						type="button"
						class="rounded-lg bg-morphit-btn px-4 py-2 text-sm font-semibold text-morphit-btn-text hover:brightness-110 disabled:opacity-50"
						onclick={confirm}
						disabled={!canPay || phase.kind === 'paying'}
					>
						{phase.kind === 'paying' ? $_('chat.pay_blurt.paying') : $_('chat.pay_blurt.confirm')}
					</button>
				</div>
			{/if}
		{/if}
	</div>
</div>
