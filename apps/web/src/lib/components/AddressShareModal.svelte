<script lang="ts">
	/**
	 * AddressShareModal — share a receiving address through the
	 * chat for any tradable asset (BTC, XMR, BLURT, USDT, USDC,
	 * DAI, BCH, LTC, DASH, DOGE, ZEC, ARRR, DCR, SOL, ETH, XRP, ECX,
	 * HIVE, STEEM, BTS —
	 * every tradable coin).
	 *
	 * This modal builds a structured payload (`morphit_addr` v1) and
	 * sends it through the same chat-send path as a normal text
	 * message.  The recipient's ChatMessage component decodes the
	 * JSON payload and renders an address pill instead of plaintext.
	 *
	 * Validation happens at three layers:
	 *
	 *   1. Inline as the user types — the Send button stays disabled
	 *      until isValidAddress(method, address) returns true.
	 *
	 *   2. encodeAddressPayload, which throws if anything fails
	 *      validation — defense in depth in case the inline check
	 *      missed a state transition.
	 *
	 *   3. The recipient's decodePayload, which falls back to
	 *      plaintext if anything is off — protects against a buggy
	 *      future sender or a tampered indexer.
	 *
	 * The sender's wallet does the final crypto-checksum verify
	 * when they actually broadcast funds — see payload.ts module
	 * header for why we don't do checksum verification here.
	 */

	import { untrack } from 'svelte';
	import { getUserBlurtAccount } from '$blurt/ops/profile';
	import { _, locale } from 'svelte-i18n';
	import {
		filterAmountTyping,
		formatAmountForInput,
		parseAmountInput
	} from '$lib/orders/amountInput';
	import { coinAmountForFiat } from '$lib/orders/coinValue';
	import { getAsset } from '$lib/assets/registry';
	import { formatFiatCode } from '$i18n/formatters';
	import { get } from 'svelte/store';
	import {
		encodeAddressPayload,
		parsePayjoinInput,
		fitsChatMessage,
		generateBlurtMemo,
		isAccountNameCoin,
		isValidAddress,
		jitterAmountForAsset,
		PAYLOAD_CONSTANTS,
		type AddressPayload,
		type ChatAssetTicker
	} from '$lib/chat/payload';
	import {
		validateUsdtAddress,
		type UsdtNetwork,
		validateUsdcAddress,
		type UsdcNetwork,
		validateDaiAddress,
		type DaiNetwork
	} from '$lib/assets/networks';
	import { fetchAccountKeys } from '$blurt/accountKeys';
	import { resolveOrigin, MORPHIT_INDEXER_ORIGIN } from '$net/config';
	import PrivacyWarningChip from './PrivacyWarningChip.svelte';
	import AssetChoiceSelect from './AssetChoiceSelect.svelte';
	import UsdValue from './UsdValue.svelte';
	import { rateFor, type OrderRate } from '$lib/chat/orderRate';
	import UsdtNetworkPicker from './UsdtNetworkPicker.svelte';
	import UsdcNetworkPicker from './UsdcNetworkPicker.svelte';
	import DaiNetworkPicker from './DaiNetworkPicker.svelte';
	import { wasSharedBefore, shareAddress } from '$lib/privacy/addressHistory';

	/** 3 pulses × 2 s, cleared a hair after the last (as on the Instances page). */
	const ADDRESS_FLASH_MS = 6200;
	/** How much of the address field must be on screen for its flash to start. */
	const ADDRESS_IN_VIEW = 0.9;

	interface Props {
		/** Pre-filled order permlink — when the modal was opened
		 *  from an order page (or via ?order= query param), this is
		 *  passed through and rendered as "For order:" so the user
		 *  sees what trade they're sharing the address for. */
		orderPermlink?: string;
		/** Called with the encoded JSON payload string ready to be
		 *  sent through the normal chat-send path.  The parent
		 *  (ConversationView) wraps controller.sendMessage. */
		onShare: (payload: string) => Promise<void> | void;
		/** Called when the user cancels.  Modal closes; no message
		 *  sent. */
		onCancel: () => void;
		/** when set, the method tabs are RESTRICTED to this list
		 *  (used for a BARTER order: the seller may only share an address for
		 *  a crypto they actually accept, i.e. the order's accepted_assets).
		 *  Undefined → all methods offered (the normal crypto-trade case). */
		allowedMethods?: readonly ChatAssetTicker[];
		/** v1.21.17 — the amount must be given: the address is where the
		 *  seller of a crypto-for-crypto trade is paid, and the payment check
		 *  compares what arrives with what he asked. */
		requireAmount?: boolean;
		/** (v1.23.2) What the trade is worth (the order's amount and currency):
		 *  the amount asked is filled in for the chosen coin, so nobody has to
		 *  ask "how much BTC is 11 BRL?". */
		orderValue?: { readonly amount: number; readonly currency: string };
		/** (v1.23.2) What one coin is worth in `orderValue.currency` right now
		 *  (null when unknown): the order's own price for the order's coin,
		 *  the live market price for a payment coin. */
		coinValue?: (coin: ChatAssetTicker) => Promise<number | null>;
		/** The order's own price in USD for the coin it trades (UsdValue). */
		orderRate?: OrderRate | null;
	}

	let {
		orderPermlink,
		onShare,
		onCancel,
		allowedMethods,
		requireAmount = false,
		orderValue,
		coinValue,
		orderRate = null
	}: Props = $props();

	/** every method tab in on-screen order. `visibleMethods` filters
	 *  this to `allowedMethods` when the modal is restricted (barter). */
	const ALL_METHODS: readonly ChatAssetTicker[] = [
		'btc',
		'xmr',
		'blurt',
		'usdt',
		'usdc',
		'dai',
		'bch',
		'ltc',
		'dash',
		'doge',
		'zec',
		'arrr',
		'dcr',
		'sol',
		'eth',
		'xrp',
		'ecx',
		'hive',
		'steem',
		'bts'
	];
	const visibleMethods = $derived(
		allowedMethods && allowedMethods.length > 0
			? ALL_METHODS.filter((m) => allowedMethods.includes(m))
			: ALL_METHODS
	);

	/** Selected payment method.  Tab UI; default BTC because
	 *  Morphit's expected most-common pair is BLURT↔BTC. */
	let method = $state<ChatAssetTicker>('btc');
	// keep the selection inside the allowed set: a restricted barter
	// modal must never sit on a coin the seller doesn't accept (default 'btc'
	// may not be in accepted_assets).
	$effect(() => {
		const first = visibleMethods[0];
		if (first !== undefined && !visibleMethods.includes(method)) {
			method = first;
		}
	});
	let address = $state('');
	/** v1.23.4: the address field's border flashes 3 times — the same pulse
	 *  as the Instances page's ?highlight=current — so the eye goes straight to
	 *  where the receiving address is pasted. It starts the moment the field is
	 *  on screen: as the modal opens for most coins; for USDT, USDC and DAI,
	 *  whose warning and network picker sit above it on purpose (seen and
	 *  chosen before an address is pasted), once the person scrolls down to it.
	 *  Picking another coin arms it again (what sits above the field changes
	 *  with the coin) until something has been typed or pasted there. Typing,
	 *  pasting or focusing the field ends it (review: the pulse hid the focus
	 *  ring), and it never glows around a field shown as invalid. */
	let addressInput = $state<HTMLInputElement | null>(null);
	let flashAddress = $state(false);
	/** Something was typed or pasted into the field: no flash from then on. */
	let addressTyped = false;
	/** This coin's flash may still start (not once the field was focused; the
	 *  observer is let go once it has started). */
	let addressFlashArmed = false;
	let addressFlashTimer: ReturnType<typeof setTimeout> | undefined;
	function startAddressFlash(): void {
		if (!addressFlashArmed || addressTyped) return;
		flashAddress = true;
		addressFlashTimer = setTimeout(() => (flashAddress = false), ADDRESS_FLASH_MS);
	}
	function endAddressFlash(): void {
		addressFlashArmed = false;
		clearTimeout(addressFlashTimer);
		flashAddress = false;
	}
	function onAddressInput(): void {
		addressTyped = true;
		endAddressFlash();
	}
	$effect(() => {
		const el = addressInput;
		// Read so that picking another coin arms the flash again.
		void method;
		if (!el) return;
		addressFlashArmed = true;
		let io: IntersectionObserver | undefined;
		if (typeof IntersectionObserver === 'undefined') {
			startAddressFlash();
		} else {
			io = new IntersectionObserver(
				(entries) => {
					if (entries.some((e) => e.isIntersecting && e.intersectionRatio >= ADDRESS_IN_VIEW)) {
						io?.disconnect();
						startAddressFlash();
					}
				},
				// 0 as well: a field scrolled in from off-screen reports again on
				// reaching ADDRESS_IN_VIEW.
				{ threshold: [0, ADDRESS_IN_VIEW] }
			);
			io.observe(el);
		}
		return () => {
			io?.disconnect();
			endAddressFlash();
		};
	});
	// v1.21.17 — BLURT is paid to an account: start from the user's own (he
	// can still type another). Only when the field is empty as he switches to
	// BLURT, so clearing it by hand is not undone.
	$effect(() => {
		if (method !== 'blurt') return;
		untrack(() => {
			if (address !== '') return;
			try {
				const own = getUserBlurtAccount();
				if (own) address = own;
			} catch {
				/* no session: he types it */
			}
		});
	});
	let amount = $state('');
	/** the requested amount is read with the active
	 *  locale's conventions (either decimal mark, native digits) and SENT in
	 *  canonical ASCII; an ambiguous "1,234" (en) is refused, not guessed.
	 *  `canonicalAmount` is '' when blank, the raw text when unreadable (so
	 *  the shape checks below still fail it). */
	const amountParse = $derived(parseAmountInput(amount, $locale));
	const canonicalAmount = $derived(amountParse.ok ? amountParse.value : amount.trim());
	/** v1.23.2: the note starts as "For order: order-…" (it used to sit in a box
	 *  of its own above the address); it travels in the encrypted address
	 *  message, so both partners can read it there, later too. */
	let note = $state(
		untrack(() =>
			orderPermlink ? `${get(_)('chat.address.pill_for_order')}: ${orderPermlink}` : ''
		)
	);

	/** v1.23.2: what one of the chosen coin is worth in the order's currency
	 *  (null: unknown), and whether the person has typed an amount of their
	 *  own (then it is never overwritten — for that coin: picking another coin
	 *  fills in that coin's amount, since a figure typed for BTC is no amount
	 *  of XMR). */
	let fiatPerOne = $state<number | null>(null);
	let amountTouched = $state(false);
	let filledFor: string | null = null;
	$effect(() => {
		const coin = method;
		const valueOf = coinValue;
		const value = orderValue;
		if (filledFor !== null && filledFor !== coin) amountTouched = false;
		filledFor = coin;
		fiatPerOne = null;
		if (!untrack(() => amountTouched)) amount = '';
		if (!valueOf) return;
		let current = true;
		void valueOf(coin)
			.catch(() => null)
			.then((per) => {
				if (!current) return;
				fiatPerOne = per;
				if (untrack(() => amountTouched) || !value || per === null) return;
				// At most 8 decimals, like the Send pre-fill: 0.003233107016 XMR is
				// exact but no one's idea of an amount to ask.
				const n = coinAmountForFiat(value.amount, per, Math.min(getAsset(coin).decimals, 8));
				if (n !== null) amount = formatAmountForInput(n, get(locale));
			});
		return () => {
			current = false;
		};
	});
	/** Numbers only (either decimal mark, native digits): a typed amount is
	 *  the person's own from then on. */
	function onAmountInput(e: Event): void {
		const el = e.currentTarget as HTMLInputElement;
		const v = filterAmountTyping(el.value);
		amount = v;
		amountTouched = true;
		if (el.value !== v) el.value = v;
	}
	/** "(≈11 BRL)" for the amount as it stands ('' when unknown). */
	const fiatEquivalent = $derived(
		fiatPerOne !== null && orderValue !== undefined && amountParse.ok && amountParse.number > 0
			? formatFiatCode(amountParse.number * fiatPerOne, orderValue.currency)
			: ''
	);
	/** USDT sub-network (ERC-20/TRC-20/SPL/BEP-20).
	 *  Null when method !== 'usdt' OR when user hasn't picked
	 *  yet.  When method === 'usdt', the form REQUIRES a non-null
	 *  network before canSubmit goes true.  Per-network address
	 *  validation runs against the specific network's regex
	 *  (TRC-20 starts with T, ERC-20/BEP-20 are 0x+40-hex, SPL
	 *  is base58 32-44 chars). */
	let usdtNetwork = $state<UsdtNetwork | null>(null);
	/** USDC sub-network (ERC-20/SPL/Base/Polygon).
	 *  Same shape as usdtNetwork above: null when method !== 'usdc',
	 *  required pre-submit otherwise.  Note ERC-20, Base, and
	 *  Polygon all share the EVM 0x[40-hex] address format, so
	 *  per-network shape validation is mostly a no-op for choosing
	 *  among those three (validateUsdcAddress returns true for all
	 *  of them given a 0x... value); the picker exists to tell
	 *  the SENDER which chain to broadcast on, since the same
	 *  address can receive USDC on any of the three EVM chains
	 *  but the wallet has to send on the matching chain. */
	let usdcNetwork = $state<UsdcNetwork | null>(null);
	/** selected DAI network for multi-network
	 *  trades.  4 EVM networks (ERC-20/Polygon/Base/Arbitrum),
	 *  ALL visually identical at the address-format level —
	 *  highest cross-network-confusion surface on Morphit.  The
	 *  picker is the only thing that disambiguates which chain
	 *  the sender's wallet should broadcast on.  Same modal-state
	 *  shape as usdcNetwork. */
	let daiNetwork = $state<DaiNetwork | null>(null);
	/** Phase F.4 — BLURT payment memo.  Auto-generated when the
	 *  seller opens the modal with the BLURT tab selected (or
	 *  switches to it).  Lets them match incoming transfers to
	 *  this specific trade even if other unrelated transfers
	 *  arrive at the same time.  Random and opaque — leaks no
	 *  trade-identifying info to public-chain observers. */
	let memo = $state('');
	/** Whether to include the memo in the shared payload.  Default
	 *  ON; off lets the seller opt out for trades where they
	 *  explicitly don't want matching support. */
	let useMemo = $state(true);

	/** BTC PayJoin (BIP-78) endpoint URL.  Optional, BTC-
	 *  only.  When non-empty, the generated bitcoin: URI gains
	 *  a `pj=<url>` parameter and the wire payload carries
	 *  `payjoin_endpoint`.  Wallets that support PayJoin will
	 *  switch to the BIP-78 PSBT exchange flow with this URL;
	 *  wallets without support ignore the parameter and fall
	 *  back to a normal payment (zero footgun).
	 *
	 *  Morphit doesn't host the endpoint — the seller supplies
	 *  it from their own wallet/BTCPayServer/equivalent.
	 *
	 *  v1.24.12: PayJoin v2 (BIP 77) too, and the whole `bitcoin:` link her
	 *  wallet shows (the `pj` is taken from it; its address must be the one
	 *  being shared). The URL must be https, or http on a .onion — what BIP 78
	 *  senders accept; a wallet refuses anything else, so it is refused here,
	 *  before it is shared. */
	let payjoinEndpoint = $state('');
	const payjoin = $derived(
		method === 'btc' && payjoinEndpoint.trim() !== ''
			? parsePayjoinInput(payjoinEndpoint, address)
			: null
	);

	/** Q5 — privacy: randomize amount for transparent chains.
	 *  Default ON for XMR AND all transparent assets
	 *  (BTC/BCH/LTC/BLURT).  XMR uses 6 trailing
	 *  decimals of jitter to defeat amount-correlation on the
	 *  Monero chain (see jitterMoneroAmount).  All 9 UTXO assets
	 *  (BTC/BCH/LTC/DASH/DOGE/ZEC/ARRR/DCR/ECX) use satoshi-precision
	 *  jitter (up to 999 sat ≈ $0.001-$0.50 trivial cost — see
	 *  jitterUtxoAmount).  BLURT uses milliblurt-precision jitter
	 *  (see jitterBlurtAmount), HIVE and STEEM the same 0.001 steps
	 *  (jitterHiveSteemAmount) and BTS 0.00001 steps (jitterBtsAmount,
	 *  v1.24.0).  SOL/ETH/XRP use their own
	 *  per-asset jitter (jitterSolAmount/jitterEthAmount/
	 *  jitterXrpAmount — calibrated to lamport / wei / drop
	 *  precision respectively).  USDT, USDC, and DAI (a later change
	 *  reversed the USDT-no-jitter decision per ADR-0028
	 *  Decision 2): 6-decimal precision, 0-999 microunit jitter
	 *  ≈ $0.001 (jitterStablecoinAmount).
	 *  The rationale "centralization is the issue, not
	 *  amount-correlation" correctly observed that jitter doesn't
	 *  help against Circle/Tether freezes, but did NOT refute the
	 *  SEPARATE amount-correlation linkability threat.  Both
	 *  threats are real and independent; jitter addresses one.
	 *  See jitterAmountForAsset in payload.ts for the dispatcher. */
	let jitterAmount = $state(true);
	/** Memoized jittered amount.  Recomputed each time the user
	 *  edits the amount, switches asset, or toggles jitter; held
	 *  stable so re-rendering the preview doesn't re-roll the
	 *  random low-order digits (which would be confusing — the
	 *  user expects the number they see to be the number that
	 *  gets sent). */
	let jitteredAmount = $state<string | null>(null);
	/** Returns true when amount-jitter is available for the
	 *  currently-selected asset.  Every tradable asset is jitter-
	 *  eligible (USDT was excluded but the
	 *  exclusion was reverted; see jitterAmount comment
	 *  above for the design rationale). */
	const jitterEligible = $derived(true);
	$effect(() => {
		if (
			!jitterEligible ||
			!jitterAmount ||
			canonicalAmount === '' ||
			!/^\d{1,12}(?:\.\d{1,12})?$/.test(canonicalAmount)
		) {
			jitteredAmount = null;
			return;
		}
		try {
			jitteredAmount = jitterAmountForAsset(method, canonicalAmount);
		} catch {
			jitteredAmount = null;
		}
	});

	// back-compat aliases for any existing references to the
	// XMR-specific names; remove once all sites use the generic ones.
	const jitterXmr = $derived(jitterAmount);
	const xmrJitteredAmount = $derived(method === 'xmr' ? jitteredAmount : null);

	/** Auto-generate the memo the first time the user lands on
	 *  the BLURT tab with useMemo enabled and no memo yet.  Don't
	 *  regenerate automatically on subsequent triggers — once a
	 *  user sees a specific token, regenerating mid-flow would
	 *  be confusing.  A "Regenerate" button is provided for the
	 *  rare case where they want a fresh one. */
	$effect(() => {
		// v1.24.0: every account-name coin (BLURT, HIVE, STEEM, BTS). The
		// account is the same in every trade, so the memo is what ties a
		// payment to THIS trade.
		if (isAccountNameCoin(method) && useMemo && memo === '') {
			memo = generateBlurtMemo();
		}
	});

	function regenerateMemo(): void {
		memo = generateBlurtMemo();
	}
	let sending = $state(false);
	let sendError = $state<string | null>(null);

	const trimmedAddress = $derived(address.trim());
	const trimmedAmount = $derived(canonicalAmount);
	const trimmedNote = $derived(note.trim());

	/** v1.5.0 — real-time BLURT account-existence check. A BLURT receiving
	 *  address IS an account name; verify it exists on chain — via the
	 *  SAME-ORIGIN indexer (privacy: never a direct-RPC probe) — and flag a
	 *  missing account with a red border + error, like our other account-name
	 *  inputs. Debounced; stale results ignored; fails OPEN on lookup error. */
	let blurtAccountState = $state<'idle' | 'checking' | 'found' | 'missing'>('idle');
	let blurtLookupSeq = 0;
	$effect(() => {
		const acct = trimmedAddress;
		if (method !== 'blurt' || !isValidAddress('blurt', acct)) {
			blurtAccountState = 'idle';
			return;
		}
		blurtAccountState = 'checking';
		const seq = ++blurtLookupSeq;
		const timer = setTimeout(() => {
			void (async () => {
				try {
					const keys = await fetchAccountKeys(resolveOrigin(MORPHIT_INDEXER_ORIGIN), acct);
					if (seq !== blurtLookupSeq) return;
					blurtAccountState = keys ? 'found' : 'missing';
				} catch {
					if (seq !== blurtLookupSeq) return;
					blurtAccountState = 'idle';
				}
			})();
		}, 400);
		return () => clearTimeout(timer);
	});

	const addressLooksValid = $derived(
		trimmedAddress.length > 0 &&
			(method === 'usdt'
				? usdtNetwork !== null && validateUsdtAddress(usdtNetwork, trimmedAddress)
				: method === 'usdc'
					? usdcNetwork !== null && validateUsdcAddress(usdcNetwork, trimmedAddress)
					: method === 'dai'
						? daiNetwork !== null && validateDaiAddress(daiNetwork, trimmedAddress)
						: isValidAddress(method, trimmedAddress) &&
							(method !== 'blurt' || blurtAccountState !== 'missing'))
	);
	/** Address-reuse detection. Asks the local-only, hashed address
	 *  history (lib/privacy/addressHistory.ts) whether this address was
	 *  shared from this device before, and surfaces a warning chip if so.
	 *  Reuse links trades on the public chain and builds a counterparty
	 *  graph against the same address over time. */
	let sharedBefore = $state(false);
	/** The address the reuse check last answered for (null: none yet). A
	 *  payment address must not be shared before that answer is in. */
	let reuseCheckedFor = $state<string | null>(null);
	$effect(() => {
		const asset = method.toUpperCase();
		const address = trimmedAddress;
		if (!addressLooksValid) {
			sharedBefore = false;
			return;
		}
		let current = true;
		void wasSharedBefore(asset, address).then((seen) => {
			if (!current) return;
			sharedBefore = seen;
			reuseCheckedFor = `${asset}\u0000${address}`;
		});
		return () => {
			current = false;
		};
	});
	/** Amount is OPTIONAL (unless `requireAmount`).  Empty is fine.
	 *  Non-empty must be a valid positive decimal. */
	const amountLooksValid = $derived(
		trimmedAmount.length === 0
			? !requireAmount
			: /^\d{1,12}(?:\.\d{1,12})?$/.test(trimmedAmount) && /[1-9]/.test(trimmedAmount)
	);
	const noteLooksValid = $derived(trimmedNote.length <= PAYLOAD_CONSTANTS.MAX_NOTE_LEN);

	/** USDT-specific gate: network MUST be picked.  No default
	 *  network — cross-network sends lose funds, so the form
	 *  refuses to submit until the user explicitly chooses. */
	const usdtNetworkPicked = $derived(method !== 'usdt' || usdtNetwork !== null);
	/** USDC-specific gate (mirror of USDT): network MUST be
	 *  picked before submit, no default — especially important
	 *  here because ERC-20 / Base / Polygon look identical at the
	 *  address-format level (all 0x[40 hex]). */
	const usdcNetworkPicked = $derived(method !== 'usdc' || usdcNetwork !== null);
	/** DAI-specific gate (mirror of USDC): network MUST be
	 *  picked before submit, no default — ESPECIALLY important
	 *  here because ALL FOUR DAI networks (ERC-20 / Polygon /
	 *  Base / Arbitrum) look identical at the address-format
	 *  level (all 0x[40 hex]).  Highest cross-network-confusion
	 *  surface on Morphit. */
	const daiNetworkPicked = $derived(method !== 'dai' || daiNetwork !== null);

	/** Where a crypto-for-crypto seller is paid, a fresh address is best: a
	 *  payment to a reused one is harder to tell apart from an earlier one.
	 *  v1.21.17 REFUSED a reused address here; v1.24.12 only SUGGESTS a fresh
	 *  one (the owner: "the suggestion to use a fresh address is great, but do
	 *  not FORCE the user to use a fresh one"). Sharing it again is safe
	 *  enough because the chat's payment check still flags a payment mined
	 *  before the address was shared in this chat ('old') and a transaction
	 *  already cited for another order ('reused'), and the note asks the seller
	 *  to check his wallet before sending his side.
	 *  What remains is a short wait for the local reuse check to answer, so
	 *  the note is on screen before the address can go. Account-name coins
	 *  (BLURT, HIVE, STEEM, BTS) skip it: the account IS the address, the same
	 *  in every trade (v1.24.0), and their own note says how the payment is
	 *  checked. */
	const reuseUnchecked = $derived(
		requireAmount &&
			!isAccountNameCoin(method) &&
			reuseCheckedFor !== `${method.toUpperCase()}\u0000${trimmedAddress}`
	);
	/** …and an account-name coin's ask (BLURT, HIVE, STEEM, BTS) carries its
	 *  memo (see the memo block below). */
	const memoMissing = $derived(
		requireAmount && isAccountNameCoin(method) && (!useMemo || memo === '')
	);
	const canSubmit = $derived(
		addressLooksValid &&
			!reuseUnchecked &&
			!memoMissing &&
			(payjoin === null || payjoin.ok) &&
			amountLooksValid &&
			noteLooksValid &&
			usdtNetworkPicked &&
			usdcNetworkPicked &&
			daiNetworkPicked &&
			!sending
	);

	/** Address-error inline message.  Empty when the address looks
	 *  valid OR is empty.  Showing an error pre-emptively (before
	 *  the user has typed enough chars) is jarring, so only flag
	 *  invalid AFTER they've typed something substantial.  Account
	 *  names (BLURT, HIVE, STEEM, BTS) are short, so the threshold is
	 *  3 characters for them and 10 for every other coin. */
	const addressErrorKey = $derived.by(() => {
		if (trimmedAddress.length === 0) return null;
		// Method-aware "still typing" threshold.
		const minTyped = isAccountNameCoin(method) ? 3 : 10;
		if (trimmedAddress.length < minTyped) return null;
		if (addressLooksValid) return null;
		// v1.5.0 — BLURT: format-valid but the account doesn't exist on chain.
		if (
			method === 'blurt' &&
			isValidAddress('blurt', trimmedAddress) &&
			blurtAccountState === 'missing'
		) {
			return 'chat.address.blurt_account_not_found';
		}
		// Each coin's own message (per-asset-mandatory-family smoke:
		// chat.address.address_invalid_<coin> in every locale). The fallback used
		// to be BLURT's message, so a coin missing from a hand-written list was
		// told its address was not a valid Blurt account name.
		return `chat.address.address_invalid_${method}`;
	});

	/** v1.5.0 — red border on the address input whenever it's invalid
	 *  (format OR, for BLURT, a non-existent account). */
	const addressBorderClass = $derived(
		addressErrorKey ? 'border-red-400 dark:border-red-500' : 'border-ink-300 dark:border-ink-700'
	);

	/** Phase F.3 — soft subaddress nudge.  XMR addresses starting
	 *  with `4` (standard or integrated) reuse the same view-key
	 *  anchor across receipts; subaddresses (`8...`) break that
	 *  link.  We display a non-blocking tip when the user pastes a
	 *  valid `4...` XMR address, encouraging them to use a
	 *  subaddress instead.  Hard-blocking would be paternalistic
	 *  and break legitimate use cases (e.g. integrated addresses
	 *  for businesses that legitimately want correlatable receipts
	 *  per customer). */
	const showSubaddressTip = $derived(
		method === 'xmr' && addressLooksValid && trimmedAddress.startsWith('4')
	);

	function selectMethod(m: ChatAssetTicker): void {
		method = m;
		// Don't clear address — user may have pasted XMR while BTC
		// was selected, the validator will catch the mismatch.
		// when leaving a multi-network asset
		// (USDT, USDC, or DAI), drop the pinned network so a future
		// re-pick forces a fresh explicit choice (no stale value).
		// Each multi-network trade gets a deliberate network commit.
		if (m !== 'usdt') usdtNetwork = null;
		if (m !== 'usdc') usdcNetwork = null;
		if (m !== 'dai') daiNetwork = null;
	}

	async function handleSubmit(): Promise<void> {
		if (!canSubmit) return;
		sending = true;
		sendError = null;
		try {
			// if amount jitter is enabled for an eligible asset
			// and we have a valid jittered amount, send that as
			// payload.amount; the buyer's wallet will pre-fill it from
			// the QR/payload and the on-chain transfer carries the
			// jittered value.  We use the memoized $state rather than
			// re-calling jitterAmountForAsset so the preview the user
			// saw IS the amount that gets sent (no re-roll between
			// preview and submit).  Every tradable asset is eligible.
			const finalAmount =
				jitterEligible && jitterAmount && jitteredAmount !== null
					? jitteredAmount
					: trimmedAmount.length > 0
						? trimmedAmount
						: undefined;
			const payload: AddressPayload = {
				v: 1,
				kind: 'morphit_addr',
				method,
				address: trimmedAddress,
				...(finalAmount !== undefined ? { amount: finalAmount } : {}),
				...(orderPermlink !== undefined ? { orderPermlink } : {}),
				...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
				// Phase F.4 — BLURT-only memo for matching incoming
				// transfers.  Only attach when method is blurt AND
				// the user hasn't toggled it off.  The memo is
				// generated client-side; encodeAddressPayload validates
				// the shape one more time as defense in depth.
				// v1.24.0: and the other account-name coins (HIVE, STEEM, BTS).
				...(isAccountNameCoin(method) && useMemo && memo !== '' ? { memo } : {}),
				// pin the USDT network on the message
				// itself.  The receiver renders "Tron (TRC-20) USDT
				// address:" as the bold header so cross-network
				// confusion is impossible.  Validated above by the
				// addressLooksValid + usdtNetworkPicked gates.
				...(method === 'usdt' && usdtNetwork !== null ? { network: usdtNetwork } : {}),
				// pin the USDC network the same way.
				// Especially critical because ERC-20 / Base / Polygon
				// all use the EVM 0x[40 hex] address shape, so without
				// the network field the receiver couldn't tell which
				// chain to expect.
				...(method === 'usdc' && usdcNetwork !== null ? { network: usdcNetwork } : {}),
				// pin the DAI network the same way.
				// MOST critical of the three stablecoins because ALL
				// FOUR DAI networks use the EVM 0x[40 hex] shape (no
				// SPL branch to disambiguate); without the network
				// field the receiver couldn't tell which of ERC-20 /
				// Polygon / Base / Arbitrum to expect.
				...(method === 'dai' && daiNetwork !== null ? { network: daiNetwork } : {}),
				// BTC PayJoin (BIP-78) endpoint URL.  Only
				// propagates when method is btc AND the seller
				// supplied a non-empty endpoint.  Encoder enforces
				// the BTC-only invariant as defense in depth.
				...(method === 'btc' && payjoin !== null && payjoin.ok
					? { payjoinEndpoint: payjoin.pj }
					: {})
			};
			const wire = encodeAddressPayload(payload);
			// v1.21.14 full chat audit, W-M5: too long to travel as one chat
			// message (a long PayJoin link does it): say so BEFORE anything is
			// signed — the indexer would refuse it after the fee was paid.
			if (!fitsChatMessage(wire)) {
				sendError = $_('chat.address.too_long_to_send');
				sending = false;
				return;
			}
			// Send, then remember (hashed) that this address was shared, so a
			// later share of the same address surfaces the reuse warning. A
			// failed send is not remembered.
			await shareAddress(method.toUpperCase(), trimmedAddress, async () => {
				await onShare(wire);
			});
		} catch (err) {
			console.warn('[AddressShareModal] send failed:', err);
			sendError = $_('chat.address.send_failed');
			sending = false;
		}
	}

	// dismiss UX parity with PayBlurtModal — Escape and
	// backdrop-click both close.  Pre-fix the modal could only be
	// dismissed via the explicit Cancel button.
	function onBackdropClick(e: MouseEvent): void {
		if (sending) return;
		if (e.target === e.currentTarget) onCancel();
	}

	function onModalKeydown(e: KeyboardEvent): void {
		if (e.key === 'Escape' && !sending) onCancel();
	}
</script>

<div
	class="fixed inset-0 z-50 flex items-center justify-center bg-ink-950/80 p-4 backdrop-blur-sm"
	role="dialog"
	aria-modal="true"
	aria-labelledby="address-share-heading"
	onclick={onBackdropClick}
	onkeydown={onModalKeydown}
	tabindex="-1"
>
	<!-- v1.5.0: the card had NO max-height and NO overflow, so on a
	     phone the content (coin picker + privacy warnings + address + amount +
	     QR) ran past the viewport with no way to scroll to the Send button.
	     Matches the sibling chat modals (MailingAddressModal / ShipmentModal):
	     cap at 95vh and scroll inside. -->
	<div class="card max-h-[95dvh] w-full max-w-md overflow-y-auto overscroll-contain">
		<h2 id="address-share-heading" class="font-display text-xl font-bold">
			{$_('chat.address.modal_title')}
		</h2>
		<p class="mt-2 text-sm text-ink-600 dark:text-ink-300">
			{$_('chat.address.modal_subtitle')}
		</p>

		<!-- v1.5.0: coin SELECT (with logos), replacing the old
		     one-tab-per-asset row. 16 `flex-1` tab buttons wrapped into a wall
		     of blocks that was the main reason this modal didn't fit a phone. -->
		<div class="mt-5">
			<label for="address-share-asset" class="mb-1 block text-sm font-semibold">
				{$_('chat.address.asset_label')}
			</label>
			<div id="address-share-asset">
				<AssetChoiceSelect
					options={visibleMethods}
					value={method}
					disabled={sending}
					ariaLabel={$_('chat.address.asset_label') as string}
					onSelect={selectMethod}
				/>
			</div>
		</div>

		<!-- USDT privacy warning + network picker.
		     Renders only when USDT is the active tab.  Sits ABOVE
		     the address input so users see the warning + commit
		     to a network before pasting an address (form
		     validates against the picked network's regex). -->
		{#if method === 'usdt'}
			<div class="mt-4">
				<PrivacyWarningChip privacyWarningKey="usdt_centralized" />
				<div class="mt-3">
					<UsdtNetworkPicker bind:network={usdtNetwork} disabled={sending} />
				</div>
			</div>
		{/if}

		<!-- USDC privacy warning + network picker.
		     Same shape as USDT: privacy chip above the picker, picker
		     enforces network commit before submit.  Extra emphasis
		     on the cross-network warning because ERC-20 / Base /
		     Polygon all use the EVM 0x[40 hex] address shape —
		     visually indistinguishable, only the picker tells the
		     sender's wallet which chain to broadcast on. -->
		{#if method === 'usdc'}
			<div class="mt-4">
				<PrivacyWarningChip privacyWarningKey="usdc_centralized" />
				<div class="mt-3">
					<UsdcNetworkPicker bind:network={usdcNetwork} disabled={sending} />
				</div>
			</div>
		{/if}

		<!-- DAI multi-network picker.  Same
		     pattern as USDC; the privacy warning copy is
		     DIFFERENT (dai_partly_centralized acknowledges DAI's
		     decentralization at the contract level while being
		     honest about the PSM/USDC backing dependency).
		     Cross-network warning is the strongest of any picker
		     because ALL FOUR DAI networks share the EVM 0x address
		     format — no SPL branch to provide visual cue. -->
		{#if method === 'dai'}
			<div class="mt-4">
				<PrivacyWarningChip privacyWarningKey="dai_partly_centralized" />
				<div class="mt-3">
					<DaiNetworkPicker bind:network={daiNetwork} disabled={sending} />
				</div>
			</div>
		{/if}

		<!-- Address input -->
		<label class="mt-5 block">
			<span class="text-sm font-semibold">{$_('chat.address.address_label')}</span>
			<input
				type="text"
				bind:value={address}
				maxlength="256"
				placeholder={$_(`chat.address.address_placeholder_${method}`) as string}
				autocomplete="off"
				autocapitalize="none"
				autocorrect="off"
				spellcheck="false"
				data-testid="address-share-address"
				bind:this={addressInput}
				oninput={onAddressInput}
				onfocus={endAddressFlash}
				class="mt-1 w-full rounded-lg border {addressBorderClass} bg-white px-3 py-2 font-mono text-sm dark:bg-ink-900 {flashAddress &&
				!addressErrorKey
					? 'flash-address'
					: ''}"
			/>
			{#if addressErrorKey}
				<p class="mt-1 text-xs text-red-600 dark:text-red-400">
					{$_(addressErrorKey)}
				</p>
			{/if}
			{#if showSubaddressTip}
				<div
					class="mt-2 rounded-lg border border-red-300 bg-red-50 p-2 text-xs text-red-900 dark:border-red-700 dark:bg-red-950 dark:text-red-100"
				>
					{$_('chat.address.subaddress_tip_modal')}
				</div>
			{/if}
			<!-- Address-reuse warning.  Surfaced when the user is about
			     to share an address they've shared from this device
			     before.  Renders BELOW the error row (errors take
			     priority) but ABOVE the optional subaddress tip.
			     Local-only, hashed, never transmitted. -->
			{#if isAccountNameCoin(method) && method !== 'blurt'}
				<!-- Only where this account is how the sharer is PAID in a
				     crypto-for-crypto trade (requireAmount): the chat's check
				     runs there.  A buyer sharing his receiving account, or a
				     barter or one-leg seller, is told nothing about it. -->
				{#if requireAmount && !addressErrorKey && addressLooksValid}
					<!-- Hive / Steem / BitShares (v1.24.0): the account is the
					     address, the same in every trade, so a payment to it
					     cannot be told apart from an earlier one by where it
					     went. Not blocked (a new account costs a fee). HIVE and
					     STEEM payments are checked by transaction id and block
					     time (paymentChecks.ts); for BTS the seller is told to
					     check the payment in the wallet. -->
					<p
						class="mt-2 rounded-lg border border-amber-400/40 bg-amber-400/5 p-2 text-xs text-amber-900 dark:text-amber-200"
						role="note"
					>
						{method === 'hive' || method === 'steem'
							? $_('chat.address.reuse_account_checked_body')
							: $_('chat.address.reuse_account_body')}
					</p>
				{/if}
			{:else if sharedBefore && !addressErrorKey}
				<!-- v1.24.12: a suggestion, not a block, so amber rather than red. -->
				<div
					class="mt-2 rounded-lg border border-amber-400/40 bg-amber-400/5 p-2 text-xs"
					role="note"
					data-testid="address-reuse-note"
				>
					<div class="font-semibold text-amber-900 dark:text-amber-200">
						{$_('chat.address.reuse_warning_heading')}
					</div>
					<p class="mt-1 text-amber-900 dark:text-amber-200">
						{requireAmount
							? $_('chat.address.reuse_suggest_body')
							: $_('chat.address.reuse_warning_body')}
					</p>
				</div>
			{/if}
		</label>

		<!-- BTC PayJoin (BIP-78) endpoint URL.  Optional
		     advanced field — most sellers won't use this.  Surfaces
		     only on the BTC tab.  When the seller's wallet supports
		     PayJoin (BIP-78), they paste the endpoint URL here; the
		     buyer's wallet (if it also supports PayJoin) will use
		     the URL to negotiate a cooperative PSBT that defeats
		     the common-input-ownership heuristic.  No effect on
		     wallets without PayJoin support — they fall back to a
		     normal payment. -->
		{#if method === 'btc'}
			<details
				class="mt-3 rounded-lg border border-ink-200 bg-ink-50 p-2 text-sm dark:border-ink-700 dark:bg-ink-900"
			>
				<summary class="cursor-pointer font-semibold text-ink-700 dark:text-ink-200">
					🔐 {$_('chat.address.payjoin_summary')}
				</summary>
				<div class="mt-2">
					<label class="block">
						<span class="text-xs font-semibold">{$_('chat.address.payjoin_label')}</span>
						<input
							type="url"
							bind:value={payjoinEndpoint}
							maxlength="512"
							placeholder="bitcoin:bc1q…?pj=… / https://…"
							autocomplete="off"
							autocapitalize="none"
							autocorrect="off"
							spellcheck="false"
							class="mt-1 w-full rounded-lg border border-ink-300 bg-white px-2 py-1.5 font-mono text-xs dark:border-ink-700 dark:bg-ink-950"
						/>
						{#if payjoin !== null && !payjoin.ok}
							<p
								class="mt-1 text-xs font-semibold text-red-700 dark:text-red-300"
								role="alert"
								data-testid="payjoin-problem"
							>
								{payjoin.reason === 'address_mismatch'
									? $_('chat.address.payjoin_address_mismatch')
									: $_('chat.address.payjoin_invalid')}
							</p>
						{:else if payjoin !== null && payjoin.ok && payjoin.v2}
							<p
								class="mt-1 text-xs text-morphit-teal dark:text-morphit-emerald"
								data-testid="payjoin-v2"
							>
								✓ {$_('chat.address.payjoin_v2_ok')}
							</p>
						{/if}
						<p class="mt-1 text-[11px] text-ink-600 dark:text-ink-400">
							{$_('chat.address.payjoin_explain')}
						</p>
					</label>
				</div>
			</details>
		{/if}

		{#if isAccountNameCoin(method)}
			<!-- Phase F.4 — BLURT payment memo (v1.24.0: also HIVE, STEEM, BTS).  Auto-generated for
			     this trade so the seller can match incoming transfers
			     even if other unrelated BLURT lands in their account
			     at the same time.  Random + opaque — does NOT leak
			     trade-identifying info to public-chain observers. -->
			<div class="mt-4 rounded-lg border border-morphit-emerald/40 bg-morphit-emerald/5 p-3">
				<div class="flex items-baseline justify-between gap-2">
					<span class="text-sm font-semibold">
						{$_('chat.address.memo_label')}
					</span>
					{#if useMemo}
						<button
							type="button"
							class="text-xs font-semibold text-morphit-emerald hover:underline"
							onclick={regenerateMemo}
						>
							{$_('chat.address.memo_regenerate')}
						</button>
					{/if}
				</div>
				{#if useMemo}
					<code
						class="mt-2 block rounded-md bg-black/10 px-3 py-2 text-center font-mono text-base tracking-widest dark:bg-black/30"
					>
						{memo}
					</code>
					<p class="mt-2 text-xs text-ink-600 dark:text-ink-300">
						{$_('chat.address.memo_explain', { values: { coin: method.toUpperCase() } })}
					</p>
				{/if}
				<!-- A crypto-for-crypto seller's BLURT ask keeps its memo: it is what
				     ties the payment to THIS ask (an earlier transfer from the same
				     payer does not carry it). -->
				{#if !requireAmount}
					<label class="mt-2 flex items-center gap-2 text-xs">
						<input
							type="checkbox"
							checked={!useMemo}
							onchange={(e) => {
								useMemo = !(e.currentTarget as HTMLInputElement).checked;
							}}
							class="h-3.5 w-3.5"
						/>
						<span class="text-ink-600 dark:text-ink-300">
							{$_('chat.address.memo_skip')}
						</span>
					</label>
				{/if}
			</div>
		{/if}

		<!-- Amount input (optional) -->
		<label class="mt-4 block">
			<span class="text-sm font-semibold"
				>{requireAmount
					? $_('chat.address.amount_label_required')
					: $_('chat.address.amount_label')}</span
			>
			<!-- v1.23.2: field, ticker and the fiat it is worth: [0.0000266] BTC (≈11 BRL) -->
			<span class="mt-1 flex items-center gap-2">
				<input
					type="text"
					value={amount}
					oninput={onAmountInput}
					maxlength="32"
					inputmode="decimal"
					autocomplete="off"
					class="w-44 min-w-0 flex-none rounded-lg border border-ink-300 bg-white px-3 py-2 font-mono text-sm dark:border-ink-700 dark:bg-ink-900"
				/>
				<span class="flex-none text-sm font-semibold">{method.toUpperCase()}</span>
				{#if fiatEquivalent !== ''}
					<span class="min-w-0 truncate text-sm text-ink-600 dark:text-ink-300"
						>(≈<bdi>{fiatEquivalent}</bdi>)</span
					>
				{/if}
			</span>
			{#if amountParse.ok && (fiatEquivalent === '' || orderValue?.currency.toUpperCase() !== 'USD')}
				<UsdValue
					coin={method}
					amount={amountParse.number}
					rate={rateFor(orderRate, method, orderRate?.permlink)}
					class="mt-1 block text-sm text-ink-600 dark:text-ink-300"
				/>
			{/if}
			{#if !amountParse.ok && amountParse.reason === 'ambiguous' && amountParse.readings}
				<p class="mt-1 text-xs text-red-600 dark:text-red-400">
					{$_('common.amount_input.ambiguous', {
						values: { a: amountParse.readings[0], b: amountParse.readings[1] }
					})}
				</p>
			{:else if !amountLooksValid && trimmedAmount.length > 0}
				<p class="mt-1 text-xs text-red-600 dark:text-red-400">
					{$_('chat.address.amount_invalid')}
				</p>
			{/if}
		</label>

		<!-- Q5 — Amount-jitter toggle.  Defeats amount-correlation
		     attacks on transparent chains (any 3rd party can match
		     order book + chain to identify the trade).  XMR shipped
		     this with deep Monero-specific copy
		     (Sally finding L13 — explicit ON/OFF state
		     copy).  A later change extended to BTC/BCH/LTC (satoshi precision)
		     and BLURT (milliblurt precision); every tradable asset,
		     USDT included, is now eligible (jitterEligible). -->
		{#if jitterEligible && trimmedAmount.length > 0 && amountLooksValid}
			{@const unit = method.toUpperCase()}
			{@const labelKey =
				method === 'xmr' ? 'chat.address.xmr_jitter_label' : 'chat.address.amount_jitter_label'}
			{@const explainKey =
				method === 'xmr' ? 'chat.address.xmr_jitter_explain' : 'chat.address.amount_jitter_explain'}
			{@const willSendKey =
				method === 'xmr'
					? 'chat.address.xmr_jitter_will_send'
					: 'chat.address.amount_jitter_will_send'}
			{@const sendExactKey =
				method === 'xmr'
					? 'chat.address.xmr_jitter_send_exact_hint'
					: 'chat.address.amount_jitter_send_exact_hint'}
			{@const offHeadingKey =
				method === 'xmr'
					? 'chat.address.xmr_jitter_off_warning_heading'
					: 'chat.address.amount_jitter_off_warning_heading'}
			{@const offBodyKey =
				method === 'xmr'
					? 'chat.address.xmr_jitter_off_warning_body'
					: 'chat.address.amount_jitter_off_warning_body'}
			<div class="mt-2 rounded-lg border border-morphit-emerald/40 bg-morphit-emerald/5 p-3">
				<label class="flex items-start gap-2 text-sm">
					<input type="checkbox" bind:checked={jitterAmount} class="mt-0.5 h-4 w-4" />
					<span class="flex-1">
						<span class="font-semibold">
							🔐 {$_(labelKey)}
						</span>
						<span class="block text-xs text-ink-600 dark:text-ink-300">
							{$_(explainKey)}
						</span>
					</span>
				</label>
				{#if jitterAmount && jitteredAmount !== null}
					<div
						class="mt-2 rounded-md border border-morphit-emerald/30 bg-white p-2 dark:bg-ink-950"
					>
						<div class="text-xs font-semibold text-morphit-emerald">
							✓ {$_(willSendKey)}
						</div>
						<code class="mt-1 block break-all font-mono text-sm font-bold">
							{jitteredAmount}
							{unit}
						</code>
						<p class="mt-1 text-[11px] text-ink-500 dark:text-ink-500">
							{$_(sendExactKey)}
						</p>
					</div>
				{:else if !jitterAmount}
					<div
						class="mt-2 rounded-md border border-red-300 bg-red-50 p-2 dark:border-red-700 dark:bg-red-950"
					>
						<div class="text-xs font-semibold text-red-900 dark:text-red-200">
							⚠ {$_(offHeadingKey)}
						</div>
						<p class="mt-1 text-[11px] text-red-800 dark:text-red-300">
							{$_(offBodyKey)}
						</p>
					</div>
				{/if}
			</div>
		{/if}

		<!-- Note input (optional) -->
		<label class="mt-4 block">
			<span class="text-sm font-semibold">{$_('chat.address.note_label')}</span>
			<input
				type="text"
				bind:value={note}
				placeholder={$_('chat.address.note_placeholder') as string}
				maxlength={PAYLOAD_CONSTANTS.MAX_NOTE_LEN + 1}
				class="mt-1 w-full rounded-lg border border-ink-300 bg-white px-3 py-2 text-sm dark:border-ink-700 dark:bg-ink-900"
			/>
			{#if !noteLooksValid}
				<p class="mt-1 text-xs text-red-600 dark:text-red-400">
					{$_('chat.address.note_too_long')}
				</p>
			{/if}
		</label>

		<!-- Verify warning -->
		<div
			class="mt-5 rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-900 dark:border-red-700 dark:bg-red-950 dark:text-red-100"
		>
			{$_('chat.address.verify_warning')}
		</div>

		{#if sendError}
			<p class="mt-3 text-sm text-red-600 dark:text-red-400">{sendError}</p>
		{/if}

		<div class="mt-5 flex justify-end gap-2">
			<button
				type="button"
				class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold hover:border-ink-400 dark:border-ink-700"
				onclick={onCancel}
				disabled={sending}
			>
				{$_('common.cancel')}
			</button>
			<button
				type="button"
				class="rounded-lg bg-morphit-btn px-4 py-2 text-sm font-semibold text-morphit-btn-text hover:brightness-110 disabled:opacity-50"
				onclick={handleSubmit}
				disabled={!canSubmit}
			>
				{$_('chat.address.send')}
			</button>
		</div>
	</div>
</div>

<style>
	/* v1.23.4: the Instances page's ?highlight=current pulse (brand emerald,
	   3 × 2 s), on the address field, so the eye finds it at once. Reduced
	   motion: app.css shortens every animation to nothing. */
	@keyframes flash-address-border {
		0%,
		100% {
			box-shadow: 0 0 0 0 rgb(var(--brand-primary-rgb) / 0);
		}
		50% {
			box-shadow:
				0 0 0 2px rgb(var(--brand-primary-rgb)),
				0 0 12px 2px rgb(var(--brand-primary-rgb) / 0.6);
		}
	}
	.flash-address {
		animation: flash-address-border 2s ease-in-out 3;
	}
</style>
