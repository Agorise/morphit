<script lang="ts">
	/**
	 * Morphit — edit order page.
	 *
	 * Flow:
	 *   1. Fetch the order by (signer's blurt account, :permlink)
	 *      via GET /v1/orders/:account/:permlink (or this browser's
	 *      staged copy of an order it just posted).
	 *   2. If not found OR not alive OR window expired, show the
	 *      corresponding error card with a clear explanation.
	 *   3. Otherwise render the form pre-filled with the current
	 *      values. All fields visible at once (no progressive
	 *      disclosure — the user has a baseline to edit).
	 *   4. On save, call broadcastOrderReplace. Uses the signer's
	 *      posting key only — no fee, no active-key prompt. The
	 *      session is already unlocked; we just pass the live
	 *      identity to the broadcaster.
	 *   5. Show a countdown of time remaining in the 15-minute
	 *      window. When it hits zero, disable the save button and
	 *      show an expired card.
	 *
	 * Indexer propagation race: a user who posts an order and
	 * immediately clicks "Edit" may race ahead of the indexer, which
	 * applies blocks only once irreversible (45-63 s behind head).
	 * This browser's staged copy of the order (pendingOrders) covers
	 * that window when the post came from here; otherwise a quiet
	 * auto-retry (every 2 s for up to 75 s) runs before the not-found
	 * card.
	 */

	import { topOnChange } from '$lib/ui/pageTop';
	import { onDestroy, onMount } from 'svelte';
	import LazyLoadError from '$components/LazyLoadError.svelte';
	import { _ } from 'svelte-i18n';
	import { gotoLocale } from '$i18n/navigate';
	import { get } from 'svelte/store';
	import { page } from '$app/stores';

	import Head from '$components/Head.svelte';
	import BusyButton from '$components/BusyButton.svelte';
	import StatusLine from '$components/StatusLine.svelte';
	import PaymentMethodsPicker from '$components/PaymentMethodsPicker.svelte';
	import { instanceAdditions } from '$lib/stores/instanceAdditions';
	import ProtectedTextarea from '$components/ProtectedTextarea.svelte';
	// lazy below (rare leak-detection path)
	// import PrivateKeyWarningModal from '$components/PrivateKeyWarningModal.svelte';
	import WriteBlockedReadOnly from '$components/WriteBlockedReadOnly.svelte';
	import RequireLiveSession from '$components/RequireLiveSession.svelte';

	import { identity, isUnlocked, isPairedReadOnly } from '$stores/identity';
	import { getUserBlurtAccount } from '$blurt/ops/profile';
	import { broadcastOrderReplace, BroadcastError } from '$blurt/ops/order';
	import { ChainRejectedError } from '$blurt/broadcastTransport';
	import { broadcastErrorMessage } from '$blurt/broadcastErrorClass';
	import { KeystoreError } from '$crypto/keystore';
	import { getOrder, getReputationReceipt } from '$lib/indexer/client';
	import { overNewTraderCap } from '$lib/orders/newTraderCap';
	import { fetchFxRates, usdToFiat } from '$lib/orders/fx';
	import { formatFiat } from '$lib/i18n/formatters';
	import { MORPHIT_INDEXER_ORIGIN, resolveOrigin } from '$net/config';
	import type { FxResponse } from '@morphit/indexer-client';
	import { pendingOrders, mergePendingOrders } from '$lib/stores/pendingOrders';
	import type { OrderFormInput } from '$lib/orders/payload';
	import { makeExpiryFlooredUtcDay } from '$lib/orders/payload';
	import { SUPPORTED_LOCALES, DEFAULT_LOCALE, type LocaleCode } from '$i18n/locales';
	import {
		filterAmountTyping,
		formatAmountForInput,
		localeDecimalSeparator,
		parseAmountInput,
		type AmountParse
	} from '$lib/orders/amountInput';
	import { resolvePostDefaultLang, noteUsedPostLang, readLocalPreferredLangs } from '$lib/stores/preferredLangs';
	import { termsHasForbiddenChar } from '$lib/orders/termsForbiddenChars';
	import type { OrderRecord } from '@morphit/indexer-client';
	import type { PrivateKeyMatch } from '$lib/security/privateKeyDetector';
	import { isAssetTicker, isGoodsAsset, type AssetTicker } from '@morphit/asset-registry';
	import {
		type UsdtNetwork,
		type UsdcNetwork,
		type DaiNetwork,
		isUsdtNetwork,
		isUsdcNetwork,
		isDaiNetwork
	} from '$lib/assets/networks';

	type Asset = AssetTicker;
	type Side = 'buy' | 'sell';

	// ─── Routing ───────────────────────────────────────────────────
	const permlink = $derived($page.params.permlink ?? '');
	const blurtAccount = getUserBlurtAccount();
	/** v1.24.11 (ADR-0055 M6): my completed trades and the FX table, for the
	 *  new-account size cap (none applied while unknown). */
	let myTradeCount = $state<number | null>(null);
	let fxTable = $state<FxResponse | null>(null);
	onMount(() => {
		if (!blurtAccount) return;
		void getReputationReceipt(blurtAccount)
			.then((r) => {
				if (r.ok) myTradeCount = r.data.summary.trade_count ?? 0;
			})
			.catch(() => undefined);
		void fetchFxRates(resolveOrigin(MORPHIT_INDEXER_ORIGIN), fetch)
			.then((res) => {
				if (res.kind === 'ok') fxTable = res.table;
			})
			.catch(() => undefined);
	});

	// ─── Phase ─────────────────────────────────────────────────────
	type Phase =
		| 'loading'
		| 'retrying_indexer'
		| 'ready'
		| 'saving'
		| 'saved'
		| 'not_found'
		| 'not_yours'
		| 'not_live'
		| 'window_expired'
		| 'load_error'
		| 'save_error';
	let phase = $state<Phase>('loading');
	// Each screen opens at its top (the content is swapped, not navigated).
	// 'saving' is the form's own screen (its Save button turns busy), so
	// pressing Save does not jump the page.
	const phaseTop = topOnChange<Phase>({ quietFrom: ['loading', 'retrying_indexer'] });
	$effect(() => phaseTop(phase === 'saving' ? 'ready' : phase));
	let errorMessage = $state('');

	// lazy-load
	const loadPrivateKeyWarningModal = () =>
		import('$components/PrivateKeyWarningModal.svelte').then((m) => m.default);

	// ─── The order we're editing ───────────────────────────────────
	let order = $state<OrderRecord | null>(null);
	/** ms timestamp at which the replace window closes. */
	let windowExpiresAt = $state(0);
	/** Reactive "time remaining" in ms; ticks via setInterval. */
	let remainingMs = $state(0);
	let tickTimer: ReturnType<typeof setInterval> | null = null;

	// ─── Form state — populated after load ─────────────────────────
	let side = $state<Side>('buy');
	let asset = $state<Asset>('BTC');
	let fiat = $state('');
	let amountMin = $state(''); // kept as string so empty distinguishes
	let amountMax = $state('');
	let paymentMethods: string[] = $state([]);
	// for a BARTER order the accepted-crypto set is prefilled
	// from the order's on-chain accepted_assets and rendered READ-ONLY here:
	// it is locked on replace (the indexer rejects a change), like
	// side/asset/currency. To change what you accept, post a new order.
	let acceptedAssets: AssetTicker[] = $state([]);
	let region = $state('');
	let terms = $state('');
	// v1.9.0 — preserve (and allow editing of) a barter order's inline goods
	// label through an edit; without this, saving an edit would wipe the title.
	let specificBarterTitle = $state('');
	let expiresDays = $state(14);
	// v1.15.0 — the language this post is written in. Prefilled from the existing
	// order below; else post-default (last-used → primary → UI locale).
	let postLang = $state('');
	const currentLangEdit = $derived((($page.data?.lang as string | undefined) ?? DEFAULT_LOCALE) as LocaleCode);
	$effect(() => { if (!postLang) postLang = resolvePostDefaultLang(null, currentLangEdit); });
	// Price model — split state mirroring /post's picker.  On load
	// we derive these from the on-chain `price_model` record
	// (defensive about unknown shapes, falling back to the canonical
	// 'spread 0' default — same posture as /my/orders' `relistOrder`
	// helper).  On save we reassemble the `{kind, percent|price}`
	// record from the picker selection.  of the
	// older "future iteration" gap noted in the prior state
	// declaration.
	type PriceModelKind = 'spread' | 'fixed';
	let priceModelKind = $state<PriceModelKind>('spread');
	let spreadPercent = $state('0');
	let fixedPrice = $state('');

	// ─── Multi-network asset state ─────────────────────────────────
	// USDT, USDC, and DAI carry an `asset_network` discriminator
	// (schema v32-v33). The edit form must surface the
	// same picker UI as /post, hydrate from the existing order's
	// asset_network on load, reset when the user switches asset
	// off the multi-network class, and re-emit asset_network in
	// the OrderFormInput so broadcastOrderReplace's underlying
	// buildOrderPayload can include it. Without this wiring, the
	// indexer's orderReplace handler returns
	// `asset_network_required_for_<asset>` for USDT/USDC/DAI
	// replaces.
	//
	// Note: the orderReplace handler ADDITIONALLY enforces that
	// the network cannot CHANGE during a replace (replace must
	// preserve the original asset_network — see
	// `replace_asset_network_change_forbidden` in
	// orderReplace.ts). That's a downstream rejection the user
	// will see if they fiddle with the picker on a multi-network
	// asset whose original network they shouldn't touch; the
	// form lets them try, the chain says no. Long-term we may
	// want to surface a UI lock in this form, but that's a
	// follow-up — the indexer-side enforcement is the
	// load-bearing correctness guarantee.
	let usdtNetwork = $state<UsdtNetwork | null>(null);
	let usdcNetwork = $state<UsdcNetwork | null>(null);
	let daiNetwork = $state<DaiNetwork | null>(null);

	// ─── Private-key protection for the terms field ────────────────
	// Same defense stack as the /post screen: visual highlight via
	// ProtectedTextarea + warning modal on save + silent redaction
	// in buildOrderPayload. The region field relies on the payload
	// redaction alone (too short for most keys).
	let termsKeyMatches: readonly PrivateKeyMatch[] = $state([]);
	let showTermsKeyWarning = $state(false);
	let userAckedTermsKeyWarning = $state(false);

	function handleTermsKeyDetect(matches: readonly PrivateKeyMatch[]): void {
		termsKeyMatches = matches;
		if (matches.length === 0) userAckedTermsKeyWarning = false;
	}

	// ─── Load the order ────────────────────────────────────────────
	async function loadOnce(): Promise<'found' | 'not_found' | 'err'> {
		if (!blurtAccount) return 'err';
		// The order itself (a search of the newest page of the account's
		// orders missed older live ones).
		const result = await getOrder(blurtAccount, permlink);
		if (!result.ok && result.code !== 'not_found') {
			console.warn('[post/edit] load order failed:', result.message);
			errorMessage = $_('edit_order.error_load_failed');
			return 'err';
		}
		// The indexer's row wins; this browser's staged copy covers an order it
		// posted moments ago that the indexer has not applied yet.
		const found =
			mergePendingOrders(result.ok ? [result.data.item] : [], get(pendingOrders), Date.now()).find(
				(o) => o.account === blurtAccount && o.permlink === permlink
			) ?? null;
		if (!found) return 'not_found';

		order = found;
		return 'found';
	}

	async function load(): Promise<void> {
		// Auto-retry for up to 75 s (the indexer applies a block 45-63 s
		// after it is produced) if the user hit "Edit" right after posting
		// from another device.
		const deadline = Date.now() + 75_000;
		let firstTry = true;
		while (Date.now() < deadline) {
			phase = firstTry ? 'loading' : 'retrying_indexer';
			const result = await loadOnce();
			if (result === 'err') {
				phase = 'load_error';
				return;
			}
			if (result === 'found') {
				hydrateFormFromOrder();
				return;
			}
			firstTry = false;
			await new Promise((r) => setTimeout(r, 2_000));
		}
		phase = 'not_found';
	}

	function hydrateFormFromOrder(): void {
		if (!order) return;

		// Check ownership — defensive, since the loaded list is
		// already filtered to the signer's account.
		if (order.account !== blurtAccount) {
			phase = 'not_yours';
			return;
		}

		// Check liveness.
		if (order.status && order.status !== 'live') {
			phase = 'not_live';
			return;
		}

		// Check the 15-minute window. created_at is ISO-8601 from the
		// indexer; we compute an absolute expiry timestamp once and
		// let the tick timer compute remaining.
		const createdMs = new Date(order.created_at).getTime();
		windowExpiresAt = createdMs + 15 * 60 * 1000;
		remainingMs = windowExpiresAt - Date.now();

		if (remainingMs <= 0) {
			phase = 'window_expired';
			return;
		}

		// Hydrate form.
		side = order.side;
		asset = order.asset;
		fiat = order.fiat_currency;
		amountMin = order.amount_min === null ? '' : formatAmountForInput(order.amount_min, currentLangEdit);
		amountMax = order.amount_max === null ? '' : formatAmountForInput(order.amount_max, currentLangEdit);
		paymentMethods = [...order.payment_methods];
		// prefill the accepted-crypto set for a barter order (null/
		// absent on crypto orders → empty). The accept-picker below renders it.
		acceptedAssets = order.accepted_assets
			? order.accepted_assets.filter((t): t is AssetTicker => isAssetTicker(t))
			: [];
		region = order.location_region ?? '';
		if (order.lang) postLang = order.lang; // prefill the post's existing language
		terms = order.terms ?? '';
		specificBarterTitle = order.specific_barter_title ?? '';
		// Expiry: derive days from expires_at - created_at, rounded
		// to the nearest supported value. If no expires_at, keep
		// the default.
		if (order.expires_at) {
			const expiresMs = new Date(order.expires_at).getTime();
			const daysFromCreated = Math.round((expiresMs - createdMs) / 86_400_000);
			expiresDays = clampToSupportedDays(daysFromCreated);
		}
		// Derive picker state from on-chain price_model.  Defensive
		// about wire shape — same posture as /my/orders'
		// relistOrder helper.  Unknown shapes fall back to the
		// canonical 'spread 0' default; the user can then edit
		// explicitly if they want to change pricing.  We MUST NOT
		// silently drop the user's prior intent for any well-known
		// shape.  The picker (split state) is the source of truth
		// from this point onward; the on-chain record is recomposed
		// at save time.
		const pm = order.price_model;
		if (pm && typeof pm === 'object') {
			const obj = pm as Record<string, unknown>;
			if (obj.kind === 'spread' && typeof obj.percent === 'number') {
				priceModelKind = 'spread';
				spreadPercent = formatAmountForInput(obj.percent, currentLangEdit);
			} else if (obj.kind === 'fixed' && typeof obj.price === 'number') {
				priceModelKind = 'fixed';
				fixedPrice = formatAmountForInput(obj.price, currentLangEdit);
			} else {
				// Unknown / legacy shape — default to 'spread 0'.
				priceModelKind = 'spread';
				spreadPercent = '0';
			}
		} else {
			// Missing or null — default to 'spread 0'.
			priceModelKind = 'spread';
			spreadPercent = '0';
		}

		// hydrate the multi-network picker from
		// `order.asset_network`. The defensive typeguards
		// (`isUsdtNetwork` etc.) catch the case where the indexer
		// returns a network value we don't recognize (forward-
		// compat with future network additions, or a malformed
		// older row that somehow survived migration).  On
		// mismatch we leave the picker null so the canSave gate
		// forces the user to re-pick — failing closed rather
		// than silently broadcasting a stale value.
		const netRaw = order.asset_network;
		if (order.asset === 'USDT' && typeof netRaw === 'string' && isUsdtNetwork(netRaw)) {
			usdtNetwork = netRaw;
		} else if (order.asset === 'USDC' && typeof netRaw === 'string' && isUsdcNetwork(netRaw)) {
			usdcNetwork = netRaw;
		} else if (order.asset === 'DAI' && typeof netRaw === 'string' && isDaiNetwork(netRaw)) {
			daiNetwork = netRaw;
		}

		// Kick off the countdown (one timer: a reload must not stack another).
		if (tickTimer) clearInterval(tickTimer);
		tickTimer = setInterval(() => {
			remainingMs = windowExpiresAt - Date.now();
			if (remainingMs <= 0 && phase === 'ready') {
				phase = 'window_expired';
				if (tickTimer) clearInterval(tickTimer);
				tickTimer = null;
			}
		}, 500);

		phase = 'ready';
	}

	function clampToSupportedDays(n: number): number {
		const supported = [1, 3, 7, 14, 30, 60, 90];
		return supported.reduce((prev, cur) => (Math.abs(cur - n) < Math.abs(prev - n) ? cur : prev));
	}

	// The order is read once a session exists: the page shows the unlock card
	// while locked, and a remembered account name alone does not name the
	// account to the operator.
	let loadStarted = false;
	$effect(() => {
		if (!blurtAccount) {
			phase = 'not_yours'; // user has no account at all — treat as not-yours
			return;
		}
		if (!$isUnlocked || loadStarted) return;
		loadStarted = true;
		void load();
	});

	onDestroy(() => {
		if (tickTimer) clearInterval(tickTimer);
	});

	// ─── Validation (lightweight — handler re-validates) ───────────
	// fields keep what the user typed and are parsed
	// with the active locale's conventions (shared with /post). The old
	// keepDecimal() dropped every "," as typed ("12,50" → "1250").
	const amountMinParse = $derived(parseAmountInput(amountMin, currentLangEdit));
	const amountMaxParse = $derived(parseAmountInput(amountMax, currentLangEdit));
	const spreadParse = $derived(parseAmountInput(spreadPercent, currentLangEdit, { signed: true }));
	const fixedPriceParse = $derived(parseAmountInput(fixedPrice, currentLangEdit));
	function parsedOrNull(raw: string, p: AmountParse): number | null {
		if (raw.trim() === '') return null;
		return p.ok ? p.number : Number.NaN;
	}
	function amountParseMessage(p: AmountParse): string {
		if (p.ok || p.reason === 'empty') return '';
		if (p.reason === 'ambiguous' && p.readings) {
			return $_('common.amount_input.ambiguous', {
				values: { a: p.readings[0], b: p.readings[1] }
			}) as string;
		}
		return $_('common.amount_input.invalid', {
			values: { sep: localeDecimalSeparator(currentLangEdit) }
		}) as string;
	}
	const amountMinNum = $derived(parsedOrNull(amountMin, amountMinParse));
	const amountMaxNum = $derived(parsedOrNull(amountMax, amountMaxParse));

	// The order's sub-network (USDT/USDC/DAI only), shown read-only in the
	// locked-substance chip. Immutable in a replace, like side/asset/fiat.
	const assetNetworkDisplay = $derived(
		asset === 'USDT'
			? usdtNetwork
			: asset === 'USDC'
				? usdcNetwork
				: asset === 'DAI'
					? daiNetwork
					: null
	);

	/** Sanity cap.  Mirror of /post and the indexer's MAX_AMOUNT. */
	const MAX_AMOUNT = 1e12;

	const amountError = $derived.by(() => {
		const unreadable = amountParseMessage(amountMinParse) || amountParseMessage(amountMaxParse);
		if (unreadable) return unreadable;
		if (amountMinNum !== null) {
			if (!Number.isFinite(amountMinNum) || amountMinNum < 0) {
				return $_('post_order.errors.amount_min_negative');
			}
			if (amountMinNum > MAX_AMOUNT) {
				return $_('post_order.errors.amount_min_too_large');
			}
		}
		if (amountMaxNum !== null) {
			if (!Number.isFinite(amountMaxNum) || amountMaxNum < 0) {
				return $_('post_order.errors.amount_max_negative');
			}
			if (amountMaxNum > MAX_AMOUNT) {
				return $_('post_order.errors.amount_max_too_large');
			}
		}
		if (amountMinNum !== null && amountMaxNum !== null && amountMinNum > amountMaxNum) {
			return $_('post_order.errors.amount_min_exceeds_max');
		}
		// v1.24.11 (ADR-0055 M6): a new account's order is capped until it has
		// completed 5 trades ($100, $250, $500); an honest first trade is never
		// in the way.
		{
			const over = overNewTraderCap(
				{ amount_min: amountMinNum, amount_max: amountMaxNum, fiat_currency: fiat || 'USD' },
				myTradeCount,
				fxTable
			);
			if (over !== null) {
				const inFiat =
					fiat && fiat.toUpperCase() !== 'USD' ? usdToFiat(fxTable, over.capUsd, fiat) : null;
				return $_('post_order.errors.new_trader_cap', {
					values: {
						cap: inFiat !== null ? formatFiat(inFiat, fiat) : formatFiat(over.capUsd, 'USD'),
						trades: over.trades
					}
				});
			}
		}
		return '';
	});

	// barter (goods/services) asset: the accepted-crypto set. On the
	// EDIT page it is LOCKED (rendered read-only), like side/asset/currency, so
	// there's no toggle handler here.
	const isBarter = $derived(isGoodsAsset(asset));

	const pmError = $derived.by(() => {
		// Barter validates the accepted-crypto set instead of payment methods.
		if (isBarter) {
			return acceptedAssets.length === 0 ? $_('post_order.errors.payment_methods_empty') : '';
		}
		if (paymentMethods.length === 0) return $_('post_order.errors.payment_methods_empty');
		if (paymentMethods.length > 12) return $_('post_order.errors.payment_methods_too_many');
		return '';
	});

	/** Price-model validation — mirrors /post's `priceModelError`.
	 *  Spread: must be a finite number in [-50, +50].  Empty input
	 *  treated as valid (the user clears the field and we'll fall
	 *  through to 0 at submit, same posture as /post).
	 *  Fixed: must be a finite, strictly positive number not
	 *  exceeding MAX_AMOUNT (mirrors the post-form's sanity cap on
	 *  fixed prices to avoid pathological floats reaching the
	 *  indexer). */
	const priceModelError = $derived.by(() => {
		// barter is valued directly in fiat (no crypto rate); the
		// price-model UI is hidden and an inert model is shipped, so skip.
		if (isBarter) return '';
		if (priceModelKind === 'spread') {
			if (spreadPercent.trim() === '') return '';
			if (!spreadParse.ok) {
				return amountParseMessage(spreadParse) || $_('post_order.errors.spread_not_a_number');
			}
			const n = spreadParse.number;
			if (n < -50 || n > 50) return $_('post_order.errors.spread_out_of_range');
			return '';
		}
		// 'fixed'
		if (fixedPrice.trim() === '') {
			return $_('post_order.errors.fixed_price_required');
		}
		if (!fixedPriceParse.ok) {
			return amountParseMessage(fixedPriceParse) || $_('post_order.errors.fixed_price_invalid');
		}
		const n = fixedPriceParse.number;
		if (!Number.isFinite(n) || n <= 0) {
			return $_('post_order.errors.fixed_price_invalid');
		}
		if (n > MAX_AMOUNT) {
			return $_('post_order.errors.fixed_price_too_large');
		}
		return '';
	});

	const fiatError = $derived.by(() => {
		const trimmed = fiat.trim().toUpperCase();
		if (trimmed.length === 0) return $_('post_order.errors.fiat_empty');
		if (trimmed.length > 8) return $_('post_order.errors.fiat_too_long');
		if (!/^[A-Z]+$/.test(trimmed)) return $_('post_order.errors.fiat_bad_chars');
		return '';
	});

	// ── Number-input hygiene: keystrokes that can never be part of an
	//    amount (letters, symbols) are dropped by filterAmountTyping; digits
	//    of any script, both decimal marks and grouping stay visible and are
	//    read by parseAmountInput (v1.20.0 G6 — shared with /post).
	//    syncCleaned forces currentTarget.value so a rejected keystroke can't
	//    linger on screen under one-way value={…} binding. ─────────────
	function syncCleaned(el: HTMLInputElement, clean: string): void {
		if (el.value !== clean) el.value = clean;
	}
	function handleAmountMinInput(e: Event & { currentTarget: HTMLInputElement }): void {
		const clean = filterAmountTyping(e.currentTarget.value);
		syncCleaned(e.currentTarget, clean);
		amountMin = clean;
	}
	function handleAmountMaxInput(e: Event & { currentTarget: HTMLInputElement }): void {
		const clean = filterAmountTyping(e.currentTarget.value);
		syncCleaned(e.currentTarget, clean);
		amountMax = clean;
	}
	function handleSpreadInput(e: Event & { currentTarget: HTMLInputElement }): void {
		const clean = filterAmountTyping(e.currentTarget.value, { signed: true });
		syncCleaned(e.currentTarget, clean);
		spreadPercent = clean;
	}
	function handleFixedPriceInput(e: Event & { currentTarget: HTMLInputElement }): void {
		const clean = filterAmountTyping(e.currentTarget.value);
		syncCleaned(e.currentTarget, clean);
		fixedPrice = clean;
	}

	// fail-closed on terms the indexer would reject (control / bidi /
	// zero-width). Terms is multi-line markdown so TAB/LF/CR are fine. Same
	// posture as the network gate below — better a disabled Save than a
	// silent post-broadcast `terms_forbidden_char` rejection.
	const termsForbidden = $derived(termsHasForbiddenChar(terms));

	const canSave = $derived(
		phase === 'ready' &&
			!amountError &&
			!pmError &&
			!fiatError &&
			!priceModelError &&
			!termsForbidden &&
			remainingMs > 0 &&
			// multi-network assets require a picked
			// network. Without this gate the user can save with an
			// empty picker; the indexer rejects with
			// `asset_network_required_for_<asset>` after broadcast,
			// which is a poor UX. Fail-closed on the client side.
			(asset !== 'USDT' || usdtNetwork !== null) &&
			(asset !== 'USDC' || usdcNetwork !== null) &&
			(asset !== 'DAI' || daiNetwork !== null) &&
			// a barter (goods/services) order requires Terms describing
			// the wares (≥3 chars), same rule as /post.
			(!isBarter || terms.trim().length >= 3)
	);

	// ─── Save ──────────────────────────────────────────────────────
	async function save(): Promise<void> {
		// Private-key gate: if terms contains a detected key and the
		// user hasn't acknowledged the warning, show the modal. The
		// silent redaction in buildOrderPayload runs regardless on
		// the actual broadcast path.
		if (termsKeyMatches.length > 0 && !userAckedTermsKeyWarning) {
			showTermsKeyWarning = true;
			return;
		}

		const state = get(identity);
		if (state.state !== 'unlocked') {
			phase = 'save_error';
			errorMessage = $_('post_order.broadcast_error.body_locked');
			return;
		}
		if (!blurtAccount) {
			phase = 'save_error';
			errorMessage = $_('post_order.no_account.body');
			return;
		}

		phase = 'saving';

		// Reassemble the on-chain price_model record from the picker
		// state.  Mirrors /post's submission logic so both surfaces
		// emit the same canonical shape.  Spread defaults to 0 when
		// the field is empty (treated as 'market rate').
		const priceModel: Record<string, unknown> = isBarter
			? // barter has no crypto-vs-fiat rate; ship an inert, VALID
				// model (spread 0%; a 'fixed' price of 0 fails the indexer's
				// positive-price check). Value is the fiat amount range.
				{ kind: 'spread', percent: 0 }
			: priceModelKind === 'spread'
				? { kind: 'spread', percent: spreadParse.ok ? spreadParse.number : 0 }
				: { kind: 'fixed', price: fixedPriceParse.ok ? fixedPriceParse.number : Number.NaN };

		const input: OrderFormInput = {
			side,
			asset,
			fiatCurrency: fiat.trim().toUpperCase(),
			amountMin: amountMinNum,
			amountMax: amountMaxNum,
			priceModel,
			locationRegion: region.trim() || null,
			// a barter order's payment_methods are the `pay_<crypto>`
			// rails for its accepted cryptos (so the orderbook filter shows the
			// accepted coins); the on-chain acceptedAssets set carries the
			// tickers. Crypto orders keep the user's payment methods.
			paymentMethods: isBarter
				? acceptedAssets.map((a) => `pay_${a.toLowerCase()}`)
				: paymentMethods,
			acceptedAssets: isBarter && acceptedAssets.length > 0 ? acceptedAssets : undefined,
			// v1.9.0 — carry the barter goods label through the edit (builder +
			// indexer re-sanitize; omitted/blank for crypto).
			specificBarterTitle: isBarter ? specificBarterTitle : undefined,
			terms: terms.trim() || null,
			// Expires_at is an absolute ISO string in the payload;
			// we re-anchor it off NOW so the user's "make it last 14d
			// from now" intent is respected, not "14d from the original
			// post time."
			expiresAt: makeExpiryFlooredUtcDay(expiresDays),
			lang: postLang || undefined,
			// emit the active multi-network asset's
			// network in the replace payload. buildOrderPayload (in
			// $lib/orders/payload.ts) reads this and writes the wire-
			// shape `asset_network` field; the indexer's orderReplace
			// handler requires it for USDT/USDC/DAI. canSubmit gates
			// already enforced that the picker has a value when the
			// asset is multi-network.
			assetNetwork:
				asset === 'USDT' && usdtNetwork !== null
					? usdtNetwork
					: asset === 'USDC' && usdcNetwork !== null
						? usdcNetwork
						: asset === 'DAI' && daiNetwork !== null
							? daiNetwork
							: undefined
		};

		try {
			await broadcastOrderReplace(state.live, permlink, input);
			// v1.15.0 — remember this post language + widen the local preferred set.
			noteUsedPostLang(postLang, readLocalPreferredLangs() ?? [postLang]);
			phase = 'saved';
		} catch (err) {
			console.warn('[post/edit] replace broadcast failed:', err);
			if (err instanceof BroadcastError && err.code === 'locked') {
				errorMessage = $_('post_order.broadcast_error.body_locked');
			} else if (err instanceof KeystoreError && err.kind === 'bad_password') {
				errorMessage = $_('post_order.broadcast_error.body_bad_password');
			} else if (err instanceof KeystoreError && err.kind === 'identity_mismatch') {
				errorMessage = $_('crypto.error.identity_mismatch');
			} else if (err instanceof ChainRejectedError) {
				// The chain's reason, in the words every chain-write screen uses
				// (out of BLURT: "Broadcast rejected due to insufficient funds…").
				errorMessage = broadcastErrorMessage($_, err, blurtAccount ?? '');
			} else {
				errorMessage = $_('post_order.broadcast_error.body_generic');
			}
			phase = 'save_error';
		}
	}

	// ─── Countdown display ─────────────────────────────────────────
	const remainingLabel = $derived.by(() => {
		if (remainingMs <= 0) return $_('edit_order.time_remaining_expired');
		const totalSec = Math.ceil(remainingMs / 1000);
		const min = Math.floor(totalSec / 60);
		const sec = totalSec % 60;
		return `${min}:${sec.toString().padStart(2, '0')}`;
	});
</script>

<Head routeKey="edit_order" noindex />

<div class="mx-auto max-w-3xl px-4 py-10 md:py-14">
	<RequireLiveSession />
	<header class="mb-6">
		<h1 class="font-display text-3xl font-extrabold">
			<span class="brand-gradient-text">{$_('edit_order.heading')}</span>
		</h1>
		<p class="mt-2 text-ink-700 dark:text-ink-200">
			{$_('edit_order.subtitle')}
		</p>
	</header>

	{#if $isPairedReadOnly}
		<!-- paired-readonly users get an explicit affordance
		     pointing them at their phone, with the order's permlink
		     preserved in the deep link so the phone opens the same
		     edit form pre-loaded.  Without this branch the user hit
		     a misleading "session locked, unlock to continue" CTA
		     they can't satisfy. -->
		<WriteBlockedReadOnly variant="post_order" orderPermlink={permlink} />
	{:else if !$isUnlocked}
		<section class="card">
			<h2 class="font-display text-xl font-bold">{$_('post_order.locked.title')}</h2>
			<p class="mt-2 text-ink-600 dark:text-ink-300">{$_('post_order.locked.body')}</p>
			<div class="mt-4">
				<BusyButton variant="primary" onclick={() => gotoLocale('/login?next=' + encodeURIComponent($page.url.pathname + $page.url.search))}>
					{$_('common.unlock')}
				</BusyButton>
			</div>
		</section>
	{:else if phase === 'loading' || phase === 'retrying_indexer'}
		<section class="card">
			<StatusLine kind="loading">{$_('edit_order.loading')}</StatusLine>
		</section>
	{:else if phase === 'not_found'}
		<section class="card">
			<h2 class="font-display text-lg font-bold">{$_('edit_order.not_found_title')}</h2>
			<p class="mt-2 text-ink-600 dark:text-ink-300">{$_('edit_order.not_found_body')}</p>
			<div class="mt-4">
				<BusyButton variant="secondary" onclick={() => gotoLocale('/orderbook')}>
					<span class="nav-arrow nav-arrow-left" aria-hidden="true">⇦</span>
					{$_('post_order.back_to_orderbook')}
				</BusyButton>
			</div>
		</section>
	{:else if phase === 'not_yours'}
		<section class="card">
			<h2 class="font-display text-lg font-bold">{$_('edit_order.not_yours_title')}</h2>
			<p class="mt-2 text-ink-600 dark:text-ink-300">{$_('edit_order.not_yours_body')}</p>
			<div class="mt-4">
				<BusyButton variant="secondary" onclick={() => gotoLocale('/orderbook')}>
					<span class="nav-arrow nav-arrow-left" aria-hidden="true">⇦</span>
					{$_('post_order.back_to_orderbook')}
				</BusyButton>
			</div>
		</section>
	{:else if phase === 'not_live'}
		<section class="card">
			<h2 class="font-display text-lg font-bold">{$_('edit_order.not_live_title')}</h2>
			<p class="mt-2 text-ink-600 dark:text-ink-300">{$_('edit_order.not_live_body')}</p>
			<div class="mt-4">
				<BusyButton variant="primary" onclick={() => gotoLocale('/post')}>
					{$_('post_order.heading')}
				</BusyButton>
			</div>
		</section>
	{:else if phase === 'window_expired'}
		<section class="card border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-950">
			<h2 class="font-display text-lg font-bold text-red-900 dark:text-red-100">
				{$_('edit_order.expired_title')}
			</h2>
			<p class="mt-2 text-sm text-red-800 dark:text-red-200">
				{$_('edit_order.expired_body')}
			</p>
			<div class="mt-4 flex flex-col gap-3 sm:flex-row">
				<BusyButton variant="secondary" onclick={() => gotoLocale('/my/orders')}>
					{$_('my_orders.heading')}
				</BusyButton>
				<BusyButton variant="primary" onclick={() => gotoLocale('/post')}>
					{$_('post_order.heading')}
				</BusyButton>
			</div>
		</section>
	{:else if phase === 'saved'}
		<section class="card animate-fade-up text-center">
			<svg
				class="mx-auto mb-4 h-16 w-16 text-morphit-emerald"
				viewBox="0 0 24 24"
				fill="none"
				aria-hidden="true"
			>
				<circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2" />
				<path
					d="M7 12l3 3 7-7"
					stroke="currentColor"
					stroke-width="2.5"
					stroke-linecap="round"
					stroke-linejoin="round"
				/>
			</svg>
			<h2 class="font-display text-2xl font-extrabold">
				{$_('edit_order.save_success_title')}
			</h2>
			<p class="mt-2 text-ink-600 dark:text-ink-300">
				{$_('edit_order.save_success_body')}
			</p>
			<div class="mt-6">
				<BusyButton variant="primary" onclick={() => gotoLocale('/orderbook')}>
					{$_('post_order.success.view_cta')}
				</BusyButton>
			</div>
		</section>
	{:else if phase === 'load_error'}
		<section class="card border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-950" role="alert">
			<h2 class="font-display text-lg font-bold text-red-900 dark:text-red-100">
				{$_('edit_order.load_error_title')}
			</h2>
			{#if errorMessage}
				<p class="mt-2 text-sm text-red-800 dark:text-red-200">{errorMessage}</p>
			{/if}
			<div class="mt-4">
				<BusyButton variant="primary" onclick={() => void load()}>
					{$_('common.retry')}
				</BusyButton>
			</div>
		</section>
	{:else if phase === 'save_error'}
		<section class="card border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-950" role="alert">
			<h2 class="font-display text-lg font-bold text-red-900 dark:text-red-100">
				{$_('edit_order.save_error_title')}
			</h2>
			<p class="mt-2 text-sm text-red-800 dark:text-red-200">
				{$_('edit_order.save_error_body')}
			</p>
			{#if errorMessage}
				<p class="mt-1 text-xs text-red-700 dark:text-red-300">{errorMessage}</p>
			{/if}
			<div class="mt-4">
				<!-- Back to the form with the user's edits as they left them (a
				     reload here re-hydrated the form from the chain and threw
				     the edits away). -->
				<BusyButton
					variant="primary"
					onclick={() => {
						phase = 'ready';
					}}
				>
					{$_('common.retry')}
				</BusyButton>
			</div>
		</section>
	{:else}
		<!-- Countdown banner — always visible while editing -->
		<section
			class="mb-4 rounded-xl border-2 border-morphit-emerald bg-emerald-50 px-4 py-3 text-sm dark:bg-ink-800"
			aria-live="polite"
		>
			<span class="font-semibold">{$_('edit_order.time_remaining_prefix')}</span>
			<span class="ml-2 font-mono font-bold">{remainingLabel}</span>
		</section>

		<section class="card mb-4">
			<!-- Substance fields (side / asset / sub-network / currency) are
			     IMMUTABLE in a 15-minute edit — the indexer rejects any change
			     to them (replace_side/asset/fiat/asset_network_change_forbidden)
			     so a counterparty who clicked through on the original listing
			     finds the same trade. They render read-only here. Previously
			     these were editable controls (side buttons, asset chips, a fiat
			     input, network pickers); changing one made the broadcast
			     "succeed" — the page showed "saved" — while the indexer silently
			     rejected the replace, so the edit never applied. Locking them
			     removes that dead-end. To change what's being traded, post a new
			     order instead. -->
			<div
				class="mb-4 flex items-start gap-2 rounded-xl border border-ink-200 bg-ink-50 px-3 py-2 text-xs text-ink-600 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-300"
			>
				<svg
					xmlns="http://www.w3.org/2000/svg"
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
					class="mt-0.5 flex-none"
					aria-hidden="true"
				>
					<rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
					<path d="M7 11V7a5 5 0 0 1 10 0v4" />
				</svg>
				<p>{$_('edit_order.substance_locked_hint')}</p>
			</div>
			<div class="flex flex-wrap items-center gap-2">
				<span
					class="rounded-xl border-2 border-morphit-emerald bg-emerald-50 px-4 py-2 font-semibold dark:bg-ink-800"
					>{side === 'buy'
						? $_('post_order.form.side_buy')
						: $_('post_order.form.side_sell')}</span
				>
				<span
					class="rounded-xl border-2 border-morphit-emerald bg-emerald-50 px-4 py-2 font-mono font-semibold dark:bg-ink-800"
					>{asset}{#if assetNetworkDisplay} · {assetNetworkDisplay.toUpperCase()}{/if}</span
				>
				<span
					class="rounded-xl border-2 border-morphit-emerald bg-emerald-50 px-4 py-2 font-mono font-semibold uppercase dark:bg-ink-800"
					>{fiat}</span
				>
			</div>
		</section>

		<section class="card mb-4">
			<div class="grid gap-4 sm:grid-cols-2">
				<label class="block">
					<span class="mb-1 block text-sm font-semibold"
						>{fiat
							? $_('post_order.form.amount_min_label_in_fiat', { values: { fiat } })
							: $_('post_order.form.amount_min_label')}</span
					>
					<input
						type="text"
						inputmode="decimal"
						maxlength="16"
						id="edit-amount-min"
						name="amount_min"
						value={amountMin}
						oninput={handleAmountMinInput}
						aria-invalid={!!amountError}
						aria-describedby={amountError ? 'edit-amount-error' : undefined}
						class="w-full rounded-xl border border-ink-200 bg-white px-3 py-2 focus:outline-none dark:border-ink-700 dark:bg-ink-900"
					/>
				</label>
				<label class="block">
					<span class="mb-1 block text-sm font-semibold"
						>{fiat
							? $_('post_order.form.amount_max_label_in_fiat', { values: { fiat } })
							: $_('post_order.form.amount_max_label')}</span
					>
					<input
						type="text"
						inputmode="decimal"
						maxlength="16"
						id="edit-amount-max"
						name="amount_max"
						value={amountMax}
						oninput={handleAmountMaxInput}
						aria-invalid={!!amountError}
						aria-describedby={amountError ? 'edit-amount-error' : undefined}
						class="w-full rounded-xl border border-ink-200 bg-white px-3 py-2 focus:outline-none dark:border-ink-700 dark:bg-ink-900"
					/>
					<p class="mt-1 text-xs text-ink-500">{$_('post_order.form.amount_optional_hint')}</p>
				</label>
			</div>
			{#if amountError}
				<StatusLine kind="warn" id="edit-amount-error">{amountError}</StatusLine>
			{/if}
		</section>

		<!-- Price-model picker.  Mirrors the /post screen's
		     picker so an editor can change pricing without having to
		     cancel-and-re-list.  Picker state is initialized from the
		     loaded order in `load()`; submission reassembles the on-
		     chain {kind, percent|price} record (same canonical shape
		     as /post emits) so the two screens are wire-compatible.
		     Unknown / legacy / missing shapes load as 'spread 0'
		     (the canonical "market rate" default) — the user can
		     then explicitly switch to fixed if desired.  ARIA IDs
		     are `edit-`-prefixed to coexist with /post on a possible
		     side-by-side render in the future. -->
		{#if !isBarter}
		<section class="card mb-4">
			<fieldset class="rounded-xl border border-ink-200 p-3 dark:border-ink-700">
				<legend class="px-2 text-sm font-semibold">
					{$_('post_order.form.price_model_legend')}
				</legend>
				<p class="mb-3 text-xs text-ink-500">
					{$_('post_order.form.price_model_hint')}
				</p>

				<div class="space-y-2">
					<label
						class="flex cursor-pointer items-start gap-3 rounded-lg p-2 hover:bg-ink-50 dark:hover:bg-ink-800"
					>
						<input
							type="radio"
							name="edit-price-model-kind"
							value="spread"
							bind:group={priceModelKind}
							class="mt-0.5 h-4 w-4 flex-none accent-morphit-emerald"
						/>
						<div class="min-w-0">
							<p class="font-semibold">
								{$_('post_order.form.price_model_spread_label')}
							</p>
							<p class="text-xs text-ink-600 dark:text-ink-300">
								{$_('post_order.form.price_model_spread_help')}
							</p>
							{#if priceModelKind === 'spread'}
								<div class="mt-2 flex items-center gap-2">
									<input
										type="text"
										inputmode="decimal"
										maxlength="6"
										id="edit-spread-percent"
										name="spread_percent"
										value={spreadPercent}
										oninput={handleSpreadInput}
										aria-invalid={!!priceModelError}
										aria-describedby={priceModelError ? 'edit-price-model-error' : undefined}
										class="w-24 rounded-lg border border-ink-200 bg-white px-2 py-1 text-sm focus:outline-none dark:border-ink-700 dark:bg-ink-900"
										aria-label={$_('post_order.form.price_model_spread_aria') as string}
									/>
									<span class="text-sm text-ink-600 dark:text-ink-300">%</span>
									<span class="text-xs text-ink-500">
										{$_('post_order.form.price_model_spread_unit_hint')}
									</span>
								</div>
								{#if priceModelError}
									<StatusLine kind="warn" id="edit-price-model-error">{priceModelError}</StatusLine>
								{/if}
							{/if}
						</div>
					</label>

					<label
						class="flex cursor-pointer items-start gap-3 rounded-lg p-2 hover:bg-ink-50 dark:hover:bg-ink-800"
					>
						<input
							type="radio"
							name="edit-price-model-kind"
							value="fixed"
							bind:group={priceModelKind}
							class="mt-0.5 h-4 w-4 flex-none accent-morphit-emerald"
						/>
						<div class="min-w-0">
							<p class="font-semibold">
								{$_('post_order.form.price_model_fixed_label')}
							</p>
							<p class="text-xs text-ink-600 dark:text-ink-300">
								{$_('post_order.form.price_model_fixed_help')}
							</p>
							{#if priceModelKind === 'fixed'}
								<div class="mt-2 flex items-center gap-2">
									<input
										type="text"
										inputmode="decimal"
										maxlength="16"
										id="edit-fixed-price"
										name="fixed_price"
										value={fixedPrice}
										oninput={handleFixedPriceInput}
										aria-invalid={!!priceModelError}
										aria-describedby={priceModelError ? 'edit-fixed-price-error' : undefined}
										class="w-32 rounded-lg border border-ink-200 bg-white px-2 py-1 text-sm focus:outline-none dark:border-ink-700 dark:bg-ink-900"
										placeholder={$_('post_order.form.price_model_fixed_placeholder') as string}
										aria-label={$_('post_order.form.price_model_fixed_aria') as string}
									/>
									<span class="text-sm text-ink-600 dark:text-ink-300">
										{fiat || $_('post_order.form.price_model_fiat_placeholder')}
									</span>
								</div>
								{#if priceModelError}
									<StatusLine kind="warn" id="edit-fixed-price-error">{priceModelError}</StatusLine>
								{/if}
							{/if}
						</div>
					</label>
				</div>
			</fieldset>
		</section>
		{/if}

		<section class="card mb-4">
			<div class="mb-4">
				{#if isBarter}
					<p class="mb-1 text-sm font-semibold">{$_('post_order.form.barter_accept_label')}</p>
					<p class="mb-2 text-xs text-ink-500">{$_('edit_order.barter_accept_locked_hint')}</p>
					<!-- the accepted-crypto set is LOCKED while editing, like
					     side / asset / currency above. A counterparty who clicked
					     through on the original listing chose it partly on WHICH coins
					     they'd be paid in; letting the poster silently drop one (or
					     uncheck them all) on a replace is a bait-and-switch. Rendered
					     read-only here; to change what you accept, post a new order. -->
					<div
						class="flex flex-wrap gap-2"
						role="group"
						aria-label={$_('post_order.form.barter_accept_label')}
					>
						{#each acceptedAssets as t (t)}
							<span
								class="inline-flex items-center gap-1.5 rounded-full border border-morphit-emerald bg-morphit-emerald/10 px-3 py-1.5 text-sm font-medium text-morphit-emerald"
							>
								<img src={`/icons/icon-${t.toLowerCase()}.svg`} alt="" class="h-4 w-4" />
								{t}
							</span>
						{/each}
					</div>
				{:else}
					<p class="mb-1 text-sm font-semibold">
						{side === 'sell'
							? $_('post_order.form.payment_methods_label_sell')
							: $_('post_order.form.payment_methods_label')}
					</p>
					<p class="mb-2 text-xs text-ink-500">{$_('post_order.form.payment_methods_hint')}</p>
					<PaymentMethodsPicker
						bind:selected={paymentMethods}
						excludeForAsset={asset}
						instanceAdditions={$instanceAdditions}
						invalid={!!pmError}
						describedById="edit-pm-error"
					/>
					{#if pmError}
						<StatusLine kind="warn" id="edit-pm-error">{pmError}</StatusLine>
					{/if}
				{/if}
			</div>

			<label class="mb-4 block">
				<span class="mb-1 block text-sm font-semibold">{$_('post_order.form.region_label')}</span>
				<input
					type="text"
					bind:value={region}
					dir="auto"
					maxlength="128"
					class="w-full rounded-xl border border-ink-200 bg-white px-3 py-2 focus:outline-none dark:border-ink-700 dark:bg-ink-900"
				/>
				<p class="mt-1 text-xs text-ink-500">{$_('post_order.form.region_hint')}</p>
			</label>

			<label class="mb-4 block">
				<span class="mb-1 block text-sm font-semibold">{$_('post_order.form.terms_label')}</span>
				<ProtectedTextarea
					bind:value={terms}
					name="order-terms"
					onDetect={handleTermsKeyDetect}
					rows={3}
					maxlength={2048}
					showCounter
				/>
			</label>
			{#if termsForbidden}
				<p class="-mt-3 mb-4 text-sm text-red-700 dark:text-red-300" role="alert">
					{$_('post_order.form.terms_forbidden_char')}
				</p>
			{/if}

			<label class="block">
				<span class="mb-1 block text-sm font-semibold">{$_('post_order.form.expires_label')}</span>
				<select
					bind:value={expiresDays}
					class="w-full rounded-xl border border-ink-200 bg-white px-3 py-2 focus:outline-none dark:border-ink-700 dark:bg-ink-900"
				>
					<option value={1}>{$_('post_order.form.expires_1d')}</option>
					<option value={3}>{$_('post_order.form.expires_3d')}</option>
					<option value={7}>{$_('post_order.form.expires_7d')}</option>
					<option value={14}>{$_('post_order.form.expires_14d')}</option>
					<option value={30}>{$_('post_order.form.expires_30d')}</option>
					<option value={60}>{$_('post_order.form.expires_60d')}</option>
					<option value={90}>{$_('post_order.form.expires_90d')}</option>
				</select>
			</label>

			<!-- v1.15.0 — the language this post is written in (prefilled from the
			     order). Used only to filter the orderbook; the text is not translated. -->
			<label class="mt-4 block">
				<span class="mb-1 block text-sm font-semibold">{$_('post_order.form.language_label')}</span>
				<select
					bind:value={postLang}
					class="w-full rounded-xl border border-ink-200 bg-white px-3 py-2 focus:outline-none dark:border-ink-700 dark:bg-ink-900"
				>
					{#each SUPPORTED_LOCALES as l (l.code)}
						<option value={l.code}>{l.nativeName}</option>
					{/each}
				</select>
				<p class="mt-1 text-xs text-ink-500">{$_('post_order.form.language_hint')}</p>
			</label>
		</section>

		<p class="mb-4 text-sm text-ink-500">{$_('edit_order.fee_note')}</p>

		<div class="flex flex-col gap-3 sm:flex-row sm:justify-between">
			<BusyButton variant="link" onclick={() => gotoLocale('/orderbook')}>
				<span class="nav-arrow nav-arrow-left" aria-hidden="true">⇦</span>
				{$_('post_order.back_to_orderbook')}
			</BusyButton>
			<BusyButton
				variant="primary"
				busy={phase === 'saving'}
				busyLabel={$_('common.saving')}
				disabled={!canSave}
				onclick={save}
			>
				{$_('edit_order.save_button')}
			</BusyButton>
		</div>
	{/if}
</div>

{#if showTermsKeyWarning}
	{#await loadPrivateKeyWarningModal() then PrivateKeyWarningModal}
		<PrivateKeyWarningModal
			matches={termsKeyMatches}
			onEdit={() => {
				showTermsKeyWarning = false;
			}}
			onSendAnyway={() => {
				showTermsKeyWarning = false;
				userAckedTermsKeyWarning = true;
				void save();
			}}
		/>
	{:catch}
		<LazyLoadError />
	{/await}
{/if}
