<script lang="ts">
	/**
	 * SendBlurtModal — confirm + broadcast a BLURT transfer to any Blurt
	 * account from the user's own Morphit-bound wallet.
	 *
	 * wallet security pass. Unlike the chat Pay-now flow
	 * (PayBlurtModal), the recipient here is USER-ENTERED, so it is
	 * validated in two stages before a signature is ever produced:
	 *
	 *   1. FORMAT — instant, offline: the name must match Blurt's account
	 *      grammar (isValidBlurtAccount) and must not be the sender.
	 *   2. EXISTENCE — debounced, on-chain: the indexer's balance endpoint
	 *      returns 404 for an account that doesn't exist ON CHAIN (it
	 *      checks the canonical RPC pool, not just Morphit users), so a
	 *      typo can't silently send BLURT into a void. Send stays disabled
	 *      until the recipient resolves to a real account.
	 *
	 * Signing reuses the exact hardened path (F-18): prepare unsigned →
	 * runWithActiveKey(signTransferWithKey) → broadcast, with the active
	 * key alive only for the synchronous sign and the password wiped after.
	 *
	 * Scan to pay (a shop's till, paymentQr.ts): a scanned or pasted payment
	 * code fills in the shop, the amount, the memo and the tip. They are shown
	 * to approve and cannot be edited (a changed amount or memo is a payment the
	 * shop cannot match); "Scan again" replaces them. The same
	 * checks apply, to both accounts, plus the network fee. Bill and tip go in
	 * ONE transaction. If the tip's account cannot take it, everything goes to
	 * the shop, and the screen says so before the password.
	 *
	 * After signing, sendOnce.ts finds out what became of the payment: an
	 * unclear answer is checked on chain and never offered as "try again" while
	 * the first copy could still land. The modal then says "Paid" (or "Sent")
	 * and stays, so there is something to show at the counter.
	 *
	 * Memo policy: the memo is OPTIONAL, plaintext, and PUBLIC — it lands
	 * on the public chain verbatim (this is NOT the encrypted chat). A
	 * standing warning says so; the user must not put anything private in
	 * it. Empty memo → the chain memo field is left empty.
	 */

	import { onDestroy, onMount, untrack } from 'svelte';
	import { _, locale } from 'svelte-i18n';
	import { formatFiatCode } from '$i18n/formatters';
	import {
		formatAmountForInput,
		localeDecimalSeparator,
		parseAmountInput
	} from '$lib/orders/amountInput';
	import { runWithActiveKey } from '$crypto/runWithActiveKey';
	import { liveIdentity } from '$stores/identity';
	import UnlockActiveKeyModal from '$components/UnlockActiveKeyModal.svelte';
	import PasswordScope from '$components/PasswordScope.svelte';
	import sodium from 'libsodium-wrappers-sumo';
	import {
		prepareUnsignedTransfers,
		signTransferWithKey,
		PriceEndedError,
		PRICE_END_MARGIN_MS
	} from '$blurt/sign';
	import { sendOnce, settle, type SendOutcome } from '$blurt/sendOnce';
	import { billKey, unclearPayments } from '$blurt/unclearPayments';
	import { keepPaidBill, paidBillOf } from '$blurt/paidBills';
	import { paymentLegs, readPaymentQr, type PaymentRequest, type TransferLeg } from '$blurt/paymentQr';
	import { BroadcastUnavailableError, fetchChainTime } from '$blurt/broadcastTransport';
	import { networkFeeUpperBound } from '$lib/balance/payable';
	import { chainFee } from '$stores/chainFee';
	import { morphitExplorerTxUrl } from '$lib/explorer/urls';
	import { localePath } from '$i18n/path';
	import { DEFAULT_LOCALE, type LocaleCode } from '$i18n/locales';
	import type { SignedTransaction } from '@beblurt/dblurt';
	import { classifyChainReason } from '$blurt/broadcastErrorClass';
	import { formatBlurtAmount } from '$blurt/balanceMath';
	import { fetchAccountBalance } from '$blurt/accountBalance';
	import { resolveOrigin, MORPHIT_INDEXER_ORIGIN } from '$net/config';
	import { isValidBlurtAccount } from '$lib/chat/payload';
	import LazyLoadError from '$components/LazyLoadError.svelte';
	import IdentityLabel from '$components/IdentityLabel.svelte';
	import ScanIcon from '$components/ScanIcon.svelte';
	import PriceFuse from '$components/PriceFuse.svelte';
	import { validateBlurtAmount, floorToBlurtPrecision } from '$lib/blurt/sendValidation';

	interface Props {
		/** The sending account (the wallet owner — always self). */
		account: string;
		/** Available liquid BLURT (the amount ceiling + clickable). */
		blurtBalance: number;
		/** The money is sent and the user is done looking at it → parent
		 *  refreshes the balance + closes. */
		onDone: () => void;
		/** Cancel / dismiss. */
		onCancel: () => void;
		/** Opened by "Scan to pay": start with the camera. */
		startScanning?: boolean;
		/** A bill that came from a shop's page (/pay): shown like a scanned one. */
		payment?: PaymentRequest | null;
		/** What one BLURT is worth, to show beside a shop's amount. */
		fiatPerBlurt?: { readonly value: number; readonly currency: string };
	}

	let {
		account,
		blurtBalance,
		onDone,
		onCancel,
		startScanning = false,
		payment = null,
		fiatPerBlurt
	}: Props = $props();

	type Phase =
		| { kind: 'ready' }
		/** `checking`: the first answer was not clear; the chain is being asked. */
		| { kind: 'sending'; checking?: boolean }
		/** `retry`: nothing was sent for sure, so the form may come back. */
		| { kind: 'error'; messageKey: string; reason?: string; retry?: boolean }
		/** `before`: it was sent earlier, and opened once more. */
		| {
				kind: 'sent';
				legs: readonly TransferLeg[];
				trxId: string;
				block?: number;
				before?: boolean;
		  }
		/** Out of reach the whole time: ask again, never pay again. */
		| { kind: 'unclear'; legs: readonly TransferLeg[]; signed: SignedTransaction };
	/** Recipient validation state. 'invalid' = bad name grammar; 'self' =
	 *  the sender; 'checking' = on-chain lookup in flight; 'not_found' =
	 *  no such account on chain; 'error' = the lookup itself failed. */
	type RecipientState =
		| 'idle'
		| 'invalid'
		| 'self'
		| 'checking'
		| 'valid'
		| 'not_found'
		| 'error';

	let phase = $state.raw<Phase>({ kind: 'ready' });
	let recipient = $state('');
	let recipientState = $state<RecipientState>('idle');
	let amountInput = $state('');
	let memo = $state('');
	let passwordInput = $state('');
	let passwordError = $state('');

	let debounceTimer: ReturnType<typeof setTimeout> | null = null;

	/** the recipient QR scanner is lazy-loaded (camera + qr-scanner)
	 *  and shown only when the user taps the scan icon. */
	const loadScanner = () =>
		import('$components/RecipientQrScanner.svelte').then((m) => m.default);
	let scanning = $state(untrack(() => startScanning));
	/** Opened by "Scan to pay" and nothing scanned yet: closing the camera
	 *  closes everything, there is no form behind it the user asked for. */
	let scanOnly = $state(untrack(() => startScanning));

	function openScanner(): void {
		scanning = true;
	}
	function closeScanner(): void {
		scanning = false;
		if (scanOnly) onCancel();
	}
	function onScannedRecipient(candidate: string): void {
		// The scanned value is UNTRUSTED — treat it exactly like a typed
		// name: drop it into the field and run the same two-stage validation.
		scanning = false;
		scanOnly = false;
		request = null;
		recipient = candidate;
		onRecipientInput();
	}

	// ─── A shop's payment (scanned or pasted) ──────────────────
	let request = $state.raw<PaymentRequest | null>(untrack(() => payment));
	onMount(() => {
		if (request) onScannedPayment(request);
	});
	let shopState = $state<RecipientState>('idle');
	/** 'unusable': no such account, or it is the shop or the payer. */
	let tipState = $state<'none' | 'checking' | 'usable' | 'unusable' | 'error'>('none');
	/** When the shop's price ends, on THIS device's clock (its difference from
	 *  the chain's is taken out, so a phone that is 10 minutes off is right
	 *  too). Null: the code has no limit, or the chain's time is not known yet;
	 *  building the transaction checks it against the chain anyway (sign.ts). */
	let priceEndsHere = $state<number | null>(null);
	let now = $state(Date.now());
	const priceLeft = $derived(
		priceEndsHere === null ? Infinity : priceEndsHere - PRICE_END_MARGIN_MS - now
	);
	$effect(() => {
		// While sending the clock stands still, like the fuse.
		if (priceEndsHere === null || phase.kind === 'sending') return;
		now = Date.now();
		const tick = setInterval(() => (now = Date.now()), 1_000);
		return () => clearInterval(tick);
	});
	async function readPriceEnd(r: PaymentRequest): Promise<void> {
		priceEndsHere = null;
		if (r.endsAt === undefined) return;
		for (let attempt = 0; attempt < 3; attempt++) {
			const asked = Date.now();
			const head = await fetchChainTime();
			if (request !== r) return; // another code was scanned meanwhile
			if (head !== null) {
				// The answer can take long over Tor; it was true about halfway.
				priceEndsHere = r.endsAt - head + (asked + Date.now()) / 2;
				return;
			}
			await new Promise((res) => setTimeout(res, 1_000));
		}
	}
	const priceEnded = $derived(request !== null && priceLeft <= 0 && phase.kind !== 'sending');

	function onScannedPayment(r: PaymentRequest): void {
		scanning = false;
		scanOnly = false;
		request = r;
		passwordError = '';
		sendAgain = false;
		askFirst(paymentLegs(r, false));
		void readPriceEnd(r);
		void checkRequest(r);
	}
	/** For a customer paying on the phone that shows the bill. */
	function onRecipientPaste(e: ClipboardEvent): void {
		const r = readPaymentQr(e.clipboardData?.getData('text') ?? '');
		if (r.kind !== 'payment') return;
		e.preventDefault();
		onScannedPayment(r.request);
	}

	/** Is this account on chain? A shop's network is often poor, so a look that
	 *  fails is repeated before the customer has to do anything. */
	async function lookUp(name: string): Promise<'valid' | 'not_found' | 'error'> {
		for (let attempt = 0; ; attempt++) {
			const result = await fetchAccountBalance(resolveOrigin(MORPHIT_INDEXER_ORIGIN), name).catch(
				() => null
			);
			if (result?.kind === 'ok') return 'valid';
			if (result?.kind === 'not_found') return 'not_found';
			if (attempt === 2) return 'error';
			await new Promise((r) => setTimeout(r, 1_000));
		}
	}
	async function checkRequest(r: PaymentRequest): Promise<void> {
		const tip = r.tip?.to;
		shopState = r.to === account ? 'self' : 'checking';
		tipState =
			tip === undefined ? 'none' : tip === account || tip === r.to ? 'unusable' : 'checking';
		const [shop, tipAccount] = await Promise.all([
			shopState === 'checking' ? lookUp(r.to) : null,
			tipState === 'checking' ? lookUp(tip!) : null
		]);
		if (request !== r) return; // another code was scanned meanwhile
		if (shop !== null) shopState = shop;
		if (tipAccount !== null) {
			tipState =
				tipAccount === 'valid' ? 'usable' : tipAccount === 'not_found' ? 'unusable' : 'error';
		}
	}

	const requestLegs = $derived(request ? paymentLegs(request, tipState !== 'unusable') : []);
	const requestFee = $derived(
		networkFeeUpperBound(
			requestLegs.map((l) => ['transfer', { from: account, ...l }]),
			$chainFee
		)
	);
	/** Thousandths missing for the bill and the network fee (0: enough). */
	const requestShort = $derived.by(() => {
		if (!request) return 0;
		const have = Number.isFinite(blurtBalance) ? Math.floor(blurtBalance * 1000 + 1e-6) : 0;
		return Math.max(0, Number(request.amount) + Math.round(requestFee * 1000) - have);
	});
	const requestReady = $derived(
		request !== null &&
			shopState === 'valid' &&
			(tipState === 'none' || tipState === 'usable' || tipState === 'unusable') &&
			requestShort === 0 &&
			priceLeft > 0
	);

	/** 12100007 → "12,100.007" in the reader's own digits and marks. A whole
	 *  amount has no decimals: Spanish writes 2000 without a mark, and
	 *  "2000,000" reads as two million to half its readers. */
	function showMilli(n: number | bigint): string {
		return (Number(n) / 1000).toLocaleString($locale ?? undefined, {
			minimumFractionDigits: Number(n) % 1000 === 0 ? 0 : 3,
			maximumFractionDigits: 3
		});
	}
	const showAsset = (asset: string): string => showMilli(Math.round(Number.parseFloat(asset) * 1000));
	const inFiat = (milli: number): string =>
		fiatPerBlurt ? formatFiatCode((milli / 1000) * fiatPerBlurt.value, fiatPerBlurt.currency) : '';
	const sumMilli = (legs: readonly TransferLeg[]): number =>
		legs.reduce((n, l) => n + Math.round(Number.parseFloat(l.amount) * 1000), 0);

	/** Strip a leading @, lowercase, trim — Blurt account names are
	 *  lowercase, and users habitually type the @ handle form. */
	function normalizeAccount(s: string): string {
		return s.trim().replace(/^@+/, '').toLowerCase();
	}

	const normalizedRecipient = $derived(normalizeAccount(recipient));
	/** read the typed amount with the active locale's
	 *  conventions (either decimal mark, any digit script). A German "12,5"
	 *  used to be rejected as "not a number"; an ambiguous "1,234" (en) is
	 *  refused with its own message rather than guessed. */
	const amountParse = $derived(parseAmountInput(amountInput, $locale));
	const amountNum = $derived(amountParse.ok ? amountParse.number : Number.NaN);

	/** Shape + range validation lives in `$lib/blurt/sendValidation` so it can be
	 *  unit-tested: BLURT has 3 decimals and `formatBlurtAmount` ROUNDS, so
	 *  `1.0006` would silently broadcast `1.001` and `0.0004` would build
	 *  `0.000 BLURT`. Money is never rounded up behind the user's back. */
	const amountCheck = $derived(
		amountParse.ok
			? validateBlurtAmount(amountParse.value, blurtBalance)
			: { precisionOk: true, valid: false }
	);
	const amountPrecisionOk = $derived(amountCheck.precisionOk);
	const amountValid = $derived(amountCheck.valid);

	/** The active-key password is REQUIRED — nothing can be signed without it.
	 *  It was missing from `canSend`, so "Send BLURT" sat enabled over an empty
	 *  password field and the user only learned it was needed after clicking.
	 *
	 *  Gating on "non-empty" rather than "this password actually unlocks the
	 *  key" is deliberate: verifying it means running the Argon2id KDF, which is
	 *  intentionally slow, and doing that on every keystroke would burn the
	 *  user's CPU to tell them something the submit path already tells them.
	 *  A wrong password still fails at submit with `error_bad_password`. */
	const passwordFilled = $derived(passwordInput.length > 0);

	/** a posting-only session has no active key on this device, so a
	 *  transfer can never be signed with what we hold. Rather than hiding Send (as
	 *  the wallet card used to) we offer it and unlock in place, resuming the send
	 *  with everything the user already typed. */
	/** CAPABILITY, not provenance. A 'posting-active' session — a
	 *  posting-only import that chose to keep its verified Active key on this
	 *  device — CAN sign a transfer. Asking `origin === 'morphit-seed'` would
	 *  wrongly deny it. Ask whether the key is actually there. */
	const hasActiveKey = $derived(($liveIdentity?.activePublicKey ?? null) !== null);

	/** Everything except the password: what must be true before we let a
	 *  posting-only user even reach for their Active key. */
	const formReady = $derived(
		account.length > 0 &&
			(request ? requestReady : recipientState === 'valid' && amountValid) &&
			phase.kind !== 'sending'
	);

	const canSend = $derived(formReady && passwordFilled);

	/** What gets signed: exactly what the screen shows. */
	function transfersToSend(): TransferLeg[] {
		if (request) return requestLegs;
		const to = normalizeAccount(recipient);
		return [{ to, amount: formatBlurtAmount(amountNum), memo: memo.trim() }];
	}

	function onRecipientInput(): void {
		if (debounceTimer) {
			clearTimeout(debounceTimer);
			debounceTimer = null;
		}
		const norm = normalizeAccount(recipient);
		if (norm.length === 0) {
			recipientState = 'idle';
			return;
		}
		if (!isValidBlurtAccount(norm)) {
			recipientState = 'invalid';
			return;
		}
		if (norm === account) {
			recipientState = 'self';
			return;
		}
		// Looks well-formed + isn't us — confirm it exists on chain, but
		// debounce so we don't fire a lookup on every keystroke.
		recipientState = 'checking';
		debounceTimer = setTimeout(() => {
			void validateRecipient(norm);
		}, 450);
	}

	async function validateRecipient(norm: string): Promise<void> {
		// The field may have changed since the timer was queued.
		if (normalizeAccount(recipient) !== norm) return;
		let result;
		try {
			result = await fetchAccountBalance(resolveOrigin(MORPHIT_INDEXER_ORIGIN), norm);
		} catch {
			if (normalizeAccount(recipient) === norm) recipientState = 'error';
			return;
		}
		// And may have changed during the round-trip.
		if (normalizeAccount(recipient) !== norm) return;
		if (result.kind === 'ok') recipientState = 'valid';
		else if (result.kind === 'not_found') recipientState = 'not_found';
		else recipientState = 'error';
	}

	function useFullBalance(): void {
		if (!Number.isFinite(blurtBalance) || blurtBalance <= 0) return;
		// FLOOR, never round: `toFixed(3)` on a balance with more precision than
		// the asset would fill the field with more than the user actually has,
		// and the form would then refuse to send it.
		amountInput = formatAmountForInput(Number(floorToBlurtPrecision(blurtBalance)), $locale);
	}

	/** Building the transaction reads the chain head; nothing is signed yet, so
	 *  the user may simply try again. */
	function prepareFailed(err: unknown): void {
		if (err instanceof PriceEndedError) {
			// The bill stays, saying so, with "Scan again" beside it.
			priceEndsHere = 0;
			phase = { kind: 'ready' };
			return;
		}
		// Log the raw error so an unexpected build failure is diagnosable.
		console.warn('[send] prepare failed:', err);
		phase = {
			kind: 'error',
			messageKey:
				err instanceof BroadcastUnavailableError
					? 'profile.wallet.error_unreachable'
					: 'profile.wallet.error_broadcast',
			retry: true
		};
	}

	/** "Send it again" was pressed on a shop's bill that was paid before. */
	let sendAgain = false;
	/** True when this payment must not simply be signed: it was signed before and
	 *  nobody could tell what became of it (the window was closed on "check
	 *  again"), or this shop's bill is paid, maybe in another tab. */
	function askFirst(legs: readonly TransferLeg[]): boolean {
		const earlier = unclearPayments.get(billKey(account, legs));
		if (earlier !== undefined) {
			phase = { kind: 'unclear', ...earlier };
			return true;
		}
		const paid = request && !sendAgain ? paidBillOf(account, legs) : null;
		if (paid === null) return false;
		phase = {
			kind: 'sent',
			legs: paid.legs,
			trxId: paid.trxId,
			block: paid.block,
			before: true
		};
		return true;
	}
	/** Hand the signed transaction in, once, and say what became of it. */
	async function deliver(signed: SignedTransaction, legs: readonly TransferLeg[]): Promise<void> {
		showOutcome(
			await sendOnce(signed, () => (phase = { kind: 'sending', checking: true })),
			signed,
			legs
		);
	}
	async function checkAgain(signed: SignedTransaction, legs: readonly TransferLeg[]): Promise<void> {
		phase = { kind: 'sending', checking: true };
		showOutcome(await settle(signed), signed, legs);
	}
	function showOutcome(
		outcome: SendOutcome,
		signed: SignedTransaction,
		legs: readonly TransferLeg[]
	): void {
		if (outcome.kind === 'unclear') unclearPayments.set(billKey(account, legs), { signed, legs });
		else unclearPayments.delete(billKey(account, legs));
		if (outcome.kind === 'sent') {
			sendAgain = false;
			if (request)
				keepPaidBill({ from: account, legs, trxId: outcome.trxId, block: outcome.block });
			phase = { kind: 'sent', legs, trxId: outcome.trxId, block: outcome.block };
		} else if (outcome.kind === 'unclear') {
			phase = { kind: 'unclear', legs, signed };
		} else if (outcome.kind === 'not_sent') {
			phase = { kind: 'error', messageKey: 'profile.send.error_not_sent', retry: true };
		} else {
			// Surface the chain's actual reason rather than a blank "try
			// again" that just loops. NOTE: on Blurt an op costs a small
			// fee paid from LIQUID BLURT (an operation flat fee + a
			// bandwidth fee, set by witnesses) — it is NOT gated by
			// mana/RC (that's the Hive/Steem model; Blurt's mana is only
			// voting power). So the reason here is whatever the chain
			// reports (e.g. balance/fee, authority) — we show it verbatim.
			const err = outcome.error;
			console.warn('[send] broadcast rejected:', err);
			// Out of BLURT for the amount or the fee: the maintainer's wording,
			// the same on every screen that writes to the chain.
			phase =
				classifyChainReason(err.message) === 'low_blurt'
					? { kind: 'error', messageKey: 'common.broadcast_err.low_blurt', retry: true }
					: {
							kind: 'error',
							messageKey: 'profile.wallet.error_chain_rejected',
							reason: err.message,
							retry: true
						};
		}
	}

	/** Sign with a just-unlocked Active key, then wipe it. The key exists for the
	 *  signing window only and is NEVER written to the keystore. */
	async function sendWithEphemeralActiveKey(activeScalar: Uint8Array): Promise<void> {
		let signed;
		const legs = transfersToSend();
		try {
			if (!formReady || askFirst(legs)) return;
			phase = { kind: 'sending' };
			signed = signTransferWithKey(
				await prepareUnsignedTransfers(account, legs, request?.endsAt),
				activeScalar
			);
		} catch (err) {
			prepareFailed(err);
			return;
		} finally {
			sodium.memzero(activeScalar);
		}
		await deliver(signed, legs);
	}

	async function confirm(): Promise<void> {
		if (!canSend) return;
		if (passwordInput.length === 0) {
			passwordError = $_('profile.wallet.error_password_required') as string;
			return;
		}
		passwordError = '';
		const legs = transfersToSend();
		if (askFirst(legs)) {
			passwordInput = '';
			return;
		}
		phase = { kind: 'sending' };

		let unsignedTx;
		try {
			unsignedTx = await prepareUnsignedTransfers(account, legs, request?.endsAt);
		} catch (err) {
			passwordInput = '';
			prepareFailed(err);
			return;
		}

		const r = await runWithActiveKey(passwordInput, async (activePriv) => {
			return signTransferWithKey(unsignedTx, activePriv);
		});
		passwordInput = '';

		if (r.ok) {
			await deliver(r.value, legs);
			return;
		}
		if (r.kind === 'bad_password') {
			phase = { kind: 'ready' };
			passwordError = $_('profile.wallet.error_bad_password') as string;
		} else if (r.kind === 'identity_mismatch') {
			phase = { kind: 'error', messageKey: 'crypto.error.identity_mismatch' };
		} else if (r.kind === 'locked') {
			phase = { kind: 'error', messageKey: 'profile.send.error_no_active_key' };
		} else if (r.kind === 'password_empty') {
			phase = { kind: 'ready' };
		} else {
			phase = { kind: 'error', messageKey: 'profile.wallet.error_broadcast', retry: true };
		}
	}

	/** Leaving: after a payment the wallet reloads its balance. */
	function leave(): void {
		if (phase.kind === 'sending') return;
		if (phase.kind === 'sent' || phase.kind === 'unclear') onDone();
		else onCancel();
	}

	function onBackdropClick(e: MouseEvent): void {
		if (e.target === e.currentTarget) leave();
	}

	onDestroy(() => {
		if (debounceTimer) clearTimeout(debounceTimer);
	});
</script>

<!-- v1.7.7 — the modal must FIT, and when it can't, it must SCROLL.
     Reported: on a phone the send modal was taller than the screen and could not be scrolled,
     hiding the submit button. It must size itself on load and scroll to show everything.

     What was wrong: `fixed inset-0` + `items-center` with no height cap and no
     scroller. `fixed` pins the backdrop to exactly one viewport, so there is
     nothing to scroll, and centring an over-tall flex child overflows BOTH ends
     at once — and overflow past the START edge is unreachable, no scrollbar will
     ever take you up to it. That is why the maintainer's screenshot loses the subtitle at
     the top AND the submit button at the bottom. Nothing errors. The button just
     cannot be reached, on the screen that moves money.

     Reproduced in Chromium at the maintainer's exact size (1080px @ DPR 3 = 360x800 CSS):
     card top at -22px, submit unreachable even after scrolling to the end.
     With the fix: top +20px, submit reachable.

     Not a rare case either — this modal grows. The memo warning, the "needs your
     Active key" panel, the key field and its explainer, and the "After this
     payment" summary are all conditional; the long form overflows any phone.

     WHY THIS SHAPE: it is the pattern FundsSentModal and MarkdownGuideModal
     already use — cap the card's height and let the CARD scroll. Two other
     shapes work equally well in a browser test, but a third pattern for the same
     problem is worse than a simpler one, and this needs no extra wrapper element.

     WHY dvh AND NOT vh: on a phone `vh` is the LARGE viewport — it counts the
     space behind the URL bar, so `95vh` can be taller than what is actually on
     screen, which re-creates this very bug in miniature. `dvh` tracks the
     viewport as the bar shows and hides. ConversationView reaches for `svh` for
     the same reason.

     And NO vh fallback pair here, deliberately. Tailwind emits utilities in its
     own order, not the order they appear in the class attribute, so
     `max-h-[95vh] max-h-[95dvh]` gives no control over which declaration lands
     last — and in CSS, last wins. A fallback you cannot order is not a fallback;
     it is a coin flip. `dvh` has been in every major engine since 2022, so the
     pair buys nothing and risks silently pinning the wrong one.
     (See the backlog: `app.css` body has exactly that pair, in the losing
     order — `100dvh` then `100vh` — so its dvh line has never once applied.) -->
<div
	class="fixed inset-0 z-50 flex items-center justify-center bg-ink-950/80 p-4 backdrop-blur-sm"
	role="dialog"
	aria-modal="true"
	aria-labelledby="send-blurt-heading"
	onclick={onBackdropClick}
	onkeydown={(e) => {
		if (e.key === 'Escape' && !scanning) leave();
	}}
	tabindex="-1"
>
	<div
		class="card max-h-[95dvh] w-full min-w-0 max-w-md overflow-y-auto overscroll-contain {request
			? 'animate-fade-up'
			: ''}"
	>

		<h2
			id="send-blurt-heading"
			class="font-display text-xl font-bold {request ? 'text-center' : ''}"
		>
			{phase.kind === 'sent'
				? phase.before
					? $_('profile.send.already_title')
					: request
						? $_('profile.send.paid_title')
						: $_('profile.send.sent_title')
				: request
					? $_('profile.send.pay_title')
					: $_('profile.send.title')}
		</h2>
		{#if !request && phase.kind !== 'sent'}
			<p class="mt-2 text-sm text-ink-600 dark:text-ink-300">
				{$_('profile.send.subtitle')}
			</p>
		{/if}

		{#snippet scanAgain()}
			<button
				type="button"
				class="inline-flex items-center justify-center gap-2 rounded-xl px-1 py-3 text-base font-semibold leading-tight text-morphit-teal disabled:opacity-50 sm:pointer-fine:hidden dark:text-morphit-emerald"
				onclick={openScanner}
				disabled={phase.kind === 'sending'}
			>
				<ScanIcon />
				{$_('profile.send.pay_rescan')}
			</button>
		{/snippet}

		{#snippet bill(legs: readonly TransferLeg[], paid = false)}
			{@const total = sumMilli(legs)}
			{@const fiat = inFiat(total)}
			<div data-testid="payment-bill">
				<p class="mt-3 text-center font-display text-[min(2.25rem,9.6vw)] font-bold leading-tight tabular-nums">
					{showMilli(total)} <span class="text-lg font-semibold">BLURT</span>
				</p>
				{#if fiat}
					<p class="text-center text-base text-ink-500 dark:text-ink-400">≈ {fiat}</p>
				{/if}
				<dl class="mt-7 space-y-5">
					{#each legs as leg, i (leg.to)}
						<div
							class="relative rounded-2xl border border-ink-200 bg-ink-50 px-4 py-3 dark:border-ink-800 dark:bg-ink-950/60"
						>
							<!-- Over the corner, so the words get the whole width. -->
							<span
								class="absolute -start-3 -top-4 rounded-full bg-white p-0.5 leading-none dark:bg-ink-900"
							>
								<IdentityLabel account={leg.to} hydrate hideHandle avatarSize={40} />
							</span>
							<div class="flex flex-wrap items-baseline gap-x-3 ps-5">
								<dt class="text-sm text-ink-500 dark:text-ink-400">
									{i === 0
										? paid
											? $_('profile.send.paid_to')
											: $_('profile.send.pay_to')
										: paid
											? $_('profile.send.tipped_to')
											: $_('profile.send.pay_tip')}
								</dt>
								<dd class="ms-auto whitespace-nowrap font-semibold tabular-nums">
									{showAsset(leg.amount)}
									<span class="text-xs font-normal text-ink-500 dark:text-ink-400">BLURT</span>
								</dd>
							</div>
							<!-- The account name itself, never a display name: anybody can call
							     themselves "Green Fork". The picture helps to spot a look-alike.
							     Its own line, never broken: 16 letters fit the smallest phone. -->
							<dd
								dir="ltr"
								class="mt-1 whitespace-nowrap text-lg font-semibold leading-tight rtl:text-right"
							>
								@{leg.to}
							</dd>
						</div>
					{/each}
					{#if legs[0]?.memo}
						<div class="flex items-baseline justify-between gap-3 px-4 text-sm">
							<dt class="text-ink-500 dark:text-ink-400">{$_('profile.send.pay_memo')}</dt>
							<dd class="min-w-0 break-all font-mono">{legs[0].memo}</dd>
						</div>
					{/if}
				</dl>
			</div>
		{/snippet}

		{#if phase.kind === 'error'}
			<div
				class="mt-5 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:border-red-700 dark:bg-red-950 dark:text-red-200"
			>
				{phase.reason
					? $_(phase.messageKey, { values: { reason: phase.reason } })
					: $_(phase.messageKey)}
			</div>
			<div class="mt-5 flex justify-end gap-2">
				<button
					type="button"
					class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold transition-colors hover:border-ink-400 hover:bg-ink-50 dark:border-ink-700 dark:hover:bg-ink-800"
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
		{:else if phase.kind === 'sent'}
			{@const explorerUrl = morphitExplorerTxUrl(phase.trxId, phase.block)}
			<div role="status" data-testid="payment-sent">
				<svg
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
					aria-hidden="true"
					class="paid-check mx-auto mt-4 h-24 w-24 text-morphit-emerald"
				>
					<circle cx="12" cy="12" r="10" pathLength="1" />
					<path d="m8 12.5 2.7 2.7L16 9.8" pathLength="1" />
				</svg>
				{@render bill(phase.legs, true)}
				<p class="mt-3 text-center text-sm text-ink-600 dark:text-ink-300">
					{phase.before
						? $_('profile.send.already_body')
						: request
							? $_('profile.send.paid_body')
							: $_('profile.send.sent_body')}
				</p>
				{#if explorerUrl}
					<p class="mt-2 text-center text-sm">
						<a
							href={localePath(explorerUrl, ($locale ?? DEFAULT_LOCALE) as LocaleCode)}
							class="font-semibold text-morphit-teal underline dark:text-morphit-emerald"
							data-testid="payment-explorer">{$_('chat.funds_sent.verify_independently')}</a
						>
					</p>
				{/if}
			</div>
			<div class="mt-5">
				<button
					type="button"
					class="w-full rounded-xl bg-morphit-btn px-4 py-3 text-base font-semibold text-morphit-btn-text hover:brightness-110"
					onclick={onDone}
				>
					{$_('profile.send.done')}
				</button>
				{#if phase.before}
					<!-- The other half of a shared bill can have the same amount. -->
					<button
						type="button"
						class="mt-2 min-h-11 w-full px-4 py-2 text-sm text-ink-600 underline underline-offset-2 dark:text-ink-300"
						onclick={() => {
							sendAgain = true;
							phase = { kind: 'ready' };
						}}
						data-testid="send-again"
					>
						{$_('profile.send.already_again')}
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
			{@render bill(p.legs)}
			<div class="mt-5 flex justify-end gap-2">
				<button
					type="button"
					class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold transition-colors hover:border-ink-400 hover:bg-ink-50 dark:border-ink-700 dark:hover:bg-ink-800"
					onclick={leave}
				>
					{$_('common.close')}
				</button>
				<button
					type="button"
					class="rounded-lg bg-morphit-btn px-4 py-2 text-sm font-semibold text-morphit-btn-text hover:brightness-110"
					onclick={() => checkAgain(p.signed, p.legs)}
				>
					{$_('profile.send.check_again')}
				</button>
			</div>
		{:else}
			{#if request}
				{#if priceEndsHere !== null && priceLeft < 600_000}
					<!-- Stays in view when the window scrolls (-top-6: the card's padding). -->
					<div class="sticky -top-6 z-10 mt-3 bg-white dark:bg-ink-900">
						<PriceFuse
							left={Math.max(0, Math.ceil((priceEndsHere - now) / 1000))}
							ended={priceEnded}
							lit={phase.kind !== 'sending'}
						/>
					</div>
				{/if}
				{@render bill(requestLegs)}
				<p class="mt-2 text-center text-xs text-ink-500 dark:text-ink-400">
					{$_('profile.send.pay_fee', { values: { amount: showMilli(Math.round(requestFee * 1000)) } })}
				</p>
				{#if tipState === 'unusable' && request.tip}
					<p
						class="mt-2 text-center text-sm text-ink-600 dark:text-ink-300"
						data-testid="tip-unusable"
					>
						{$_('profile.send.pay_tip_unusable', {
							values: { tip: request.tip.to, shop: request.to }
						})}
					</p>
				{/if}
				<div class="text-center text-sm" role="status">
					{#if priceEnded}
						<!-- the fuse says it -->
					{:else if shopState === 'checking' || tipState === 'checking'}
						<p class="mt-3 text-ink-500 dark:text-ink-400">
							{$_('profile.send.recipient_checking')}
						</p>
					{:else if shopState === 'not_found'}
						<p class="mt-3 text-red-600 dark:text-red-400">
							{$_('profile.send.recipient_not_found')}
						</p>
					{:else if shopState === 'self'}
						<p class="mt-3 text-red-600 dark:text-red-400">{$_('profile.send.recipient_self')}</p>
					{:else if shopState === 'error' || tipState === 'error'}
						<p class="mt-3 text-ink-600 dark:text-ink-300">
							{$_('profile.send.pay_check_failed')}
							<button
								type="button"
								class="font-semibold text-morphit-teal underline dark:text-morphit-emerald"
								onclick={() => request && checkRequest(request)}>{$_('common.retry')}</button
							>
						</p>
					{:else if requestShort > 0}
						<p class="mt-3 text-red-600 dark:text-red-400" data-testid="payment-short">
							{$_('profile.send.pay_short', { values: { amount: showMilli(requestShort) } })}
						</p>
					{/if}
				</div>
			{:else}
			<!-- Recipient (validated on-chain) -->
			<label class="mt-5 block">
				<span class="text-sm font-semibold">{$_('profile.send.recipient_label')}</span>
				<div class="mt-1 flex gap-2">
					<input
						type="text"
						bind:value={recipient}
						oninput={onRecipientInput}
						onpaste={onRecipientPaste}
						maxlength="18"
						autocapitalize="none"
						autocomplete="off"
						spellcheck="false"
						disabled={phase.kind === 'sending'}
						placeholder={$_('profile.send.recipient_placeholder') as string}
						class="w-full rounded-lg border border-ink-300 bg-white px-3 py-2 font-mono text-sm dark:border-ink-700 dark:bg-ink-900"
					/>
					<button
						type="button"
						onclick={openScanner}
						disabled={phase.kind === 'sending'}
						aria-label={$_('profile.send.qr_heading')}
						title={$_('profile.send.qr_heading')}
						class="flex-none rounded-lg border border-ink-300 px-3 text-ink-600 transition hover:border-morphit-emerald hover:text-morphit-emerald disabled:opacity-50 sm:pointer-fine:hidden dark:border-ink-700 dark:text-ink-300"
					>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							width="20"
							height="20"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
							aria-hidden="true"
							class="h-5 w-5"
						>
							<rect width="5" height="5" x="3" y="3" rx="1" />
							<rect width="5" height="5" x="16" y="3" rx="1" />
							<rect width="5" height="5" x="3" y="16" rx="1" />
							<path d="M21 16h-3a2 2 0 0 0-2 2v3" />
							<path d="M21 21v.01" />
							<path d="M12 7v3a2 2 0 0 1-2 2H7" />
							<path d="M3 12h.01" />
							<path d="M12 3h.01" />
							<path d="M12 16v.01" />
							<path d="M16 12h1" />
							<path d="M21 12v.01" />
							<path d="M12 21v-1" />
						</svg>
					</button>
				</div>
			</label>
			<div class="mt-1 min-h-[1.25rem] text-xs">
				{#if recipientState === 'checking'}
					<span class="text-ink-500 dark:text-ink-400">{$_('profile.send.recipient_checking')}</span>
				{:else if recipientState === 'valid'}
					<span class="font-semibold text-morphit-emerald"
						>✓ {$_('profile.send.recipient_valid')}</span
					>
				{:else if recipientState === 'not_found'}
					<span class="text-red-600 dark:text-red-400">{$_('profile.send.recipient_not_found')}</span
					>
				{:else if recipientState === 'invalid'}
					<span class="text-red-600 dark:text-red-400">{$_('profile.send.recipient_invalid')}</span>
				{:else if recipientState === 'self'}
					<span class="text-red-600 dark:text-red-400">{$_('profile.send.recipient_self')}</span>
				{:else if recipientState === 'error'}
					<span class="text-red-600 dark:text-red-400">{$_('profile.send.recipient_error')}</span>
				{/if}
			</div>

			<!-- Amount + clickable available balance -->
			<label class="mt-4 block">
				<span class="text-sm font-semibold">{$_('profile.wallet.amount_label')}</span>
				<input
					type="text"
					bind:value={amountInput}
					maxlength="20"
					inputmode="decimal"
					autocomplete="off"
					disabled={phase.kind === 'sending'}
					placeholder={$_('profile.send.amount_placeholder') as string}
					aria-invalid={amountInput.trim().length > 0 && !amountValid}
					class="mt-1 w-full rounded-lg border border-ink-300 bg-white px-3 py-2 font-mono text-sm dark:border-ink-700 dark:bg-ink-900"
				/>
			</label>
			<div class="mt-1.5 flex items-center justify-between gap-2 text-xs">
				<span class="text-ink-500 dark:text-ink-400">
					{$_('profile.wallet.available_blurt', { values: { amount: blurtBalance.toFixed(3) } })}
				</span>
				<button
					type="button"
					onclick={useFullBalance}
					disabled={phase.kind === 'sending' || !(blurtBalance > 0)}
					class="cursor-pointer font-semibold text-morphit-teal underline decoration-dotted underline-offset-2 hover:text-morphit-emerald hover:no-underline disabled:cursor-not-allowed disabled:opacity-50 dark:text-morphit-emerald"
				>
					{$_('profile.wallet.use_full')}
				</button>
			</div>
			{#if amountInput.trim().length > 0 && !amountParse.ok}
				<p class="mt-1 text-xs text-red-600 dark:text-red-400">
					{amountParse.reason === 'ambiguous' && amountParse.readings
						? $_('common.amount_input.ambiguous', {
								values: { a: amountParse.readings[0], b: amountParse.readings[1] }
							})
						: $_('common.amount_input.invalid', {
								values: { sep: localeDecimalSeparator($locale) }
							})}
				</p>
			{:else if amountInput.trim().length > 0 && !amountPrecisionOk}
				<!-- Precision gets its OWN message: "up to your available balance" would
				     be baffling advice for someone who typed 0.0004. -->
				<p class="mt-1 text-xs text-red-600 dark:text-red-400">
					{$_('profile.wallet.error_amount_precision')}
				</p>
			{:else if amountInput.trim().length > 0 && !amountValid}
				<p class="mt-1 text-xs text-red-600 dark:text-red-400">{$_('profile.wallet.error_amount')}</p>
			{/if}

			<!-- Memo (optional, PUBLIC + plaintext) -->
			<label class="mt-4 block">
				<span class="text-sm font-semibold">{$_('profile.send.memo_label')}</span>
				<input
					type="text"
					bind:value={memo}
					maxlength="256"
					autocomplete="off"
					disabled={phase.kind === 'sending'}
					placeholder={$_('profile.send.memo_placeholder') as string}
					class="mt-1 w-full rounded-lg border border-ink-300 bg-white px-3 py-2 text-sm dark:border-ink-700 dark:bg-ink-900"
				/>
			</label>
			<p
				class="mt-1.5 flex items-start gap-1.5 rounded-lg border border-amber-300/60 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-700/50 dark:bg-amber-950/40 dark:text-amber-200"
			>
				<span aria-hidden="true" class="flex-none">⚠</span>
				<span>{$_('profile.send.memo_privacy_warning')}</span>
			</p>

			{/if}

			{#if phase.kind === 'sending' && phase.checking}
				<p
					class="mt-4 rounded-lg border border-amber-300/60 bg-amber-50 p-2.5 text-sm text-amber-900 dark:border-amber-700/50 dark:bg-amber-950/40 dark:text-amber-200"
					role="status"
					data-testid="payment-checking"
				>
					{$_('profile.send.checking')}
				</p>
			{/if}

			<!-- a posting-only session cannot sign a transfer with what we
			     hold. Offer the Active-key unlock IN PLACE rather than a password field
			     that cannot work; recipient / amount / memo above stay exactly as typed
			     and the send resumes on success. The unlock CTA stays disabled until the
			     rest of the form is valid — never enable a button first and explain after. -->
			{#if priceEnded}
				<!-- Nothing to sign any more: the next step is the shop's new code. -->
				<button
					type="button"
					class="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-morphit-btn px-4 py-3 text-base font-semibold text-morphit-btn-text hover:brightness-110 sm:pointer-fine:hidden"
					onclick={openScanner}
				>
					<ScanIcon />
					{$_('profile.send.pay_rescan')}
				</button>
				<button
					type="button"
					class="mt-3 w-full rounded-xl border border-ink-300 px-4 py-3 text-base font-semibold hover:border-ink-400 dark:border-ink-700"
					onclick={onCancel}
				>
					{$_('common.cancel')}
				</button>
			{:else if !hasActiveKey}
				<UnlockActiveKeyModal
					{account}
					canProceed={formReady}
					onUnlocked={sendWithEphemeralActiveKey}
					onCancel={onCancel}
				/>
				{#if request}
					<div class="mt-3 grid">{@render scanAgain()}</div>
				{/if}
			{:else}
				<!-- Password (active key), in its own form with the account as its
				     user name: outside one, Firefox wrote the saved user name into
				     the memo above (PasswordScope). -->
				<!-- A shop's payment on its way: nothing left to type or press. -->
				{#if !(request && phase.kind === 'sending')}
				<PasswordScope {account}>
					<label class="mt-4 block">
						<span class="text-sm font-semibold">
							<!-- At a counter the short line: which password, nothing about keys. -->
							{request
								? $_('settings.hardware_key.current_password_label_named', { values: { account } })
								: $_('profile.wallet.password_label', { values: { account } })}
						</span>
						<input
							type="password"
							maxlength="64"
							bind:value={passwordInput}
							autocomplete="current-password"
							disabled={phase.kind === 'sending'}
							aria-invalid={passwordError.length > 0}
							class="mt-1 w-full rounded-lg border border-ink-300 bg-white px-3 py-2 text-base dark:border-ink-700 dark:bg-ink-900"
						/>
						{#if passwordError}
							<p class="mt-1 text-xs text-red-600 dark:text-red-400">{passwordError}</p>
						{/if}
					</label>
				</PasswordScope>
				{/if}
				{#if request}
					<!-- At a counter, with a thumb: the one thing to press, full width. -->
					<button
						type="button"
						class="mt-5 w-full rounded-xl bg-morphit-btn px-4 py-3.5 text-lg font-semibold text-morphit-btn-text transition hover:brightness-110 active:scale-[0.99] disabled:opacity-50"
						onclick={confirm}
						disabled={!canSend}
					>
						{phase.kind === 'sending'
							? $_('common.broadcasting')
							: $_('profile.send.pay_confirm', { values: { amount: showMilli(request.amount) } })}
					</button>
					{#if phase.kind !== 'sending'}
					<div class="mt-3 grid grid-cols-[2fr_3fr] gap-2 sm:grid-cols-1">
						<button
							type="button"
							class="rounded-xl border border-ink-300 px-3 py-3 text-base font-semibold transition-colors hover:border-ink-400 disabled:opacity-50 dark:border-ink-700"
							onclick={onCancel}
						>
							{$_('common.cancel')}
						</button>
						{@render scanAgain()}
					</div>
					{/if}
				{:else}
				<div class="mt-5 flex justify-end gap-2">
					<button
						type="button"
						class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold transition-colors hover:border-ink-400 hover:bg-ink-50 disabled:opacity-50 dark:border-ink-700 dark:hover:bg-ink-800"
						onclick={onCancel}
						disabled={phase.kind === 'sending'}
					>
						{$_('common.cancel')}
					</button>
					<button
						type="button"
						class="rounded-lg bg-morphit-btn px-4 py-2 text-sm font-semibold text-morphit-btn-text hover:brightness-110 disabled:opacity-50"
						onclick={confirm}
						disabled={!canSend}
					>
						{phase.kind === 'sending' ? $_('common.broadcasting') : $_('profile.send.confirm')}
					</button>
				</div>
				{/if}
			{/if}
		{/if}
	</div>
</div>

{#if scanning}
	{#await loadScanner() then RecipientQrScanner}
		<RecipientQrScanner
			onScanned={onScannedRecipient}
			onPayment={onScannedPayment}
			onClose={closeScanner}
			onShopOpened={onCancel}
			toPay={scanOnly || request !== null}
		/>
	{:catch}
		<LazyLoadError />
	{/await}
{/if}

<style>
	/* The check draws itself once: circle, then tick. */
	.paid-check circle,
	.paid-check path {
		stroke-dasharray: 1;
		animation: paid-draw 420ms ease-out both;
	}
	.paid-check path {
		animation-delay: 340ms;
		animation-duration: 260ms;
	}
	@keyframes paid-draw {
		from {
			stroke-dashoffset: 1;
		}
		to {
			stroke-dashoffset: 0;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.paid-check circle,
		.paid-check path {
			animation: none;
		}
	}
</style>
