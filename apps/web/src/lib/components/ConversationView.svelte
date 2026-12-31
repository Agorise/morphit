<script lang="ts">
	import { localePath } from '$i18n/path';
	import { DEFAULT_LOCALE, type LocaleCode } from '$i18n/locales';
	import { page } from '$app/stores';

	// per-locale internal-link wrapper (design: every
	// internal link is locale-prefixed; bare 2-segment paths 404).
	const currentLang = $derived(($page.data?.lang ?? DEFAULT_LOCALE) as LocaleCode);
	const lp = $derived((path: string) => localePath(path, currentLang));
	/**
	 * ConversationView — the primary chat view.
	 *
	 * Wires together:
	 *   - a chat controller (from $lib/chat/chatService) that
	 *     handles polling + state machine + broadcast
	 *   - ChatMessage bubbles for each message
	 *   - ChatComposer for input
	 *
	 * Owns the scroll-to-bottom UX per docs/CHAT-UI-DESIGN.md:
	 *   - On initial load: scroll to bottom.
	 *   - After the user sends: scroll to bottom.
	 *   - When a new incoming message arrives AND user is already
	 *     at the bottom: scroll to bottom.
	 *   - When a new incoming message arrives AND user scrolled
	 *     up reading history: show a floating "N new messages ↓"
	 *     pill; tap to scroll.
	 *
	 * Mobile layout: uses 100svh (small viewport height) + flex
	 * column so the composer stays pinned at the bottom without
	 * `position: fixed`, which misbehaves with iOS Safari's
	 * keyboard.
	 */

	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { markConversationRead, readAckTimestamp } from '$lib/chat/readState';
	import { chatFolders, isStarred, toggleStar } from '$lib/chat/chatFolders';
	import { pinToBottom } from '$lib/ui/pinToBottom';
	import { advanceMessageWindow } from '$lib/chat/messageWindow';
	import { truncatePublicKey } from '$lib/crypto/publicKeyDisplay';
	import { get } from 'svelte/store';
	import { _ } from 'svelte-i18n';
	import { brand } from '$lib/brand/brand';
	import { brandFileSlug } from '$lib/brand/brandName';

	import ChatMessage from '$components/ChatMessage.svelte';
	import LeaveFeedbackForm from '$components/LeaveFeedbackForm.svelte';
	import ChatComposer from '$components/ChatComposer.svelte';
	import EnvelopeIcon from '$components/EnvelopeIcon.svelte';
	import TruckIcon from '$components/TruckIcon.svelte';
	import FirstTradeHelper from '$components/FirstTradeHelper.svelte';
	import SafeTradeLine from '$components/SafeTradeLine.svelte';
	import ChatNotificationNudge from '$components/ChatNotificationNudge.svelte';
	import IdentityLabel from '$components/IdentityLabel.svelte';
	import NewTraderChip from '$components/NewTraderChip.svelte';
	import TradeRepCluster from '$components/TradeRepCluster.svelte';
	import { formatCountCompact, formatDayMonth } from '$lib/i18n/formatters';
	import { daySeparatorAt } from '$lib/chat/daySeparator';
	import WriteBlockedReadOnly from '$components/WriteBlockedReadOnly.svelte';
	import {
		CHAT_CONSTANTS,
		createConversationController,
		runtimeDeps,
		type ChatController,
		type ConversationRecordMessage,
		type HistoryState,
		type LocalMessage
	} from '$lib/chat/chatService';
	import {
		liveIdentity,
		isUnlocked,
		isPairedReadOnly,
		holdLockOnLeave,
		lockAllTabs
	} from '$stores/identity';
	import { showToast } from '$lib/stores/toast';
	import { getProfileCached } from '$lib/indexer/profileCache';
	import { extractLabelPropsFromProfile } from '$lib/indexer/profileProps';
	import { selfProfile } from '$lib/stores/selfProfile';
	import {
		readLockOnLeave,
		writeLockOnLeave,
		readChatSecurityNudgeSeen,
		markChatSecurityNudgeSeen
	} from '$stores/chatSecurity';
	import { blockedAccounts, loadBlocks, markBlocked, markUnblocked } from '$lib/chat/blocks';
	import { broadcastBlock, broadcastUnblock } from '$blurt/ops/block';
	import { broadcastErrorMessage } from '$blurt/broadcastErrorClass';
	import { getUserBlurtAccount } from '$blurt/ops/profile';
	import {
		blurtLegVerdict,
		watchBlurtLeg,
		type BlurtLegInput,
		type BlurtLegState
	} from '$lib/chat/blurtLegCheck';
	import {
		getChatAdmission,
		getOrder,
		getReputationReceipt,
		getFeedbackGiven,
		getOrderCounterparties,
		getFeedback,
		getAccountTopup,
		type AccountTopupResponse
	} from '$lib/indexer/client';
	import { watchLiquidBlurt } from '$lib/balance/liquidBlurt';
	import { chainFee, initChainFee } from '$lib/stores/chainFee';
	import {
		chainReadAckAffordable,
		lowBlurtLine,
		shortMessageCost,
		LOW_BLURT_WARN_AT
	} from '$lib/balance/lowBlurt';
	import {
		offersTradeComplete,
		opensCard,
		peerRatingOf,
		sendsBlurt,
		starGlyphs,
		tradeDoneView,
		type Stars
	} from '$lib/trades/tradeDone';
	import { blurtMovedBetween, historyReaches, type BlurtMoved } from '$lib/trades/chainBlurt';
	import { reviewsDue } from '$lib/trades/tradeFollowUp';
	import BusyButton from '$components/BusyButton.svelte';
	import SparkleButton from '$components/SparkleButton.svelte';
	import TradeStepCard from '$components/TradeStepCard.svelte';
	import StepStars from '$components/StepStars.svelte';
	import MoneyGuide from '$components/MoneyGuide.svelte';
	import {
		coinForMoney,
		isMyMoneyTurn,
		meetsInPerson,
		moneyStep,
		moneyStillOpen,
		moneyWays,
		readMoneyFacts,
		saysPartDone
	} from '$lib/chat/moneyGuide';
	import { moneyIsOpen, noteMoneyOpen } from '$lib/trades/moneyOpen';
	import { shorterRecord } from '$lib/trades/safeTradePlan';
	import { isMyTurn, namesAmount, nextStep, saidSent, sentMessage } from '$lib/chat/nextStep';
	import { beforeNavigate, goto } from '$app/navigation';
	import { ownerMayAutoComplete } from '$lib/trades/autoComplete';
	import { autoCompleteCounterparty } from '$lib/orders/myOrdersActions';
	import { broadcastOrderComplete, broadcastOrderInTrade } from '$blurt/ops/order';
	import { recordInTrade, takesOffTheBook, withRecentInTrade } from '$lib/orders/inTrade';
	import { recordComplete } from '$lib/orders/recentCompletes';
	import { fetchAccountHistory } from '$lib/blurt/accountHistory';
	import { formatBlurtAmount } from '$lib/orders/fee';
	import {
		sentReviewFor,
		sentReviewsTick,
		reviewRefOf,
		isWaiting,
		refusalWhy,
		resendsByItself,
		watchSentReview,
		type SentReviewVerdict
	} from '$lib/feedback/sentReviews';
	import {
		chatMoneyFlow,
		chatMoneyFlowLabels,
		chatOrderHeading,
		orderCanShip as orderShipsPhysicalItem
	} from '$lib/chat/orderRole';
	import {
		iSharedAddress,
		twoLegButtons,
		twoLegPlan,
		isCryptoForCrypto,
		openPaymentLeg,
		type PaymentCheckVerdict,
		type SharedAddressFact,
		type ThreadFact
	} from '$lib/chat/cryptoLegs';
	import { paidAddressCards } from '$lib/chat/paidCards';
	import { inboxOrderPaid, orderReadsInTrade } from '$lib/chat/inboxPaid';
	import {
		isCheckedPaymentAsset,
		verdictOf,
		watchPaymentCheck,
		type PaymentCheckInput,
		type PaymentCheckState
	} from '$lib/chat/paymentChecks';
	import { fetchAccountKeys } from '$blurt/accountKeys';
	import { resolveOrigin, MORPHIT_INDEXER_ORIGIN } from '$net/config';
	import { formatDisjunction, orderTitleParts } from '$lib/utils/orderTitle';
	import { formatDayMonthTime } from '$i18n/formatters';
	import StrangerFeeModal from '$components/StrangerFeeModal.svelte';
	import AddressShareModal from '$components/AddressShareModal.svelte';
	import FundsSentModal from '$components/FundsSentModal.svelte';
	import MailingAddressModal from '$components/MailingAddressModal.svelte';
	import ShipmentModal from '$components/ShipmentModal.svelte';
	import PayBlurtModal from '$components/PayBlurtModal.svelte';
	import TrustMarker from '$components/TrustMarker.svelte';
	import PartnersLine from '$components/PartnersLine.svelte';
	import {
		decodePayload,
		encodeFundsSentPayload,
		isOffChainCoin,
		type FundsSentPayload
	} from '$lib/chat/payload';
	import { legLedger, legPaymentsFor, recordLegPayment } from '$lib/chat/legLedger';
	import { chainAckedFor, rememberChainAck } from '$lib/chat/chainAckMemory';
	import type { ChatAssetTicker, OffChainCoin } from '$lib/chat/payload';
	import { chatAssetFromTicker, getAsset } from '$lib/assets/registry';
	import { isGoodsAsset } from '@morphit/asset-registry';
	import { computeOrderPayAmount } from '$lib/orders/payAmount';
	import { fetchFxRates, fiatToUsd, usdToFiat } from '$lib/orders/fx';
	import { coinAmountForFiat, fiatPerCoin } from '$lib/orders/coinValue';
	import { fiatFor, rateFor, type OrderFiat, type OrderRate } from '$lib/chat/orderRate';
	import UsdValue from '$components/UsdValue.svelte';
	import { isOrderLive } from '$lib/orders/orderExpiry';
	import { nowMs } from '$lib/stores/now';
	import { getPrice, liveUsd, priceStore, type PricedSymbol } from '$lib/prices';
	import { newChatExportPdf } from '$lib/ui/chatExportPdf';
	import type { FxResponse } from '@morphit/indexer-client';
	import {
		isUsdtNetwork,
		type UsdtNetwork,
		isUsdcNetwork,
		type UsdcNetwork,
		isDaiNetwork,
		type DaiNetwork
	} from '$lib/assets/networks';
	import {
		recordFundsSent,
		tradeStates,
		blurtByReceipts,
		tradeStateWith
	} from '$lib/trades/tradeStatus';
	import { orderOwnerOf } from '$lib/trades/orderParties';
	import ConfirmModal from '$components/ConfirmModal.svelte';
	import StatusLine from '$components/StatusLine.svelte';
	import VerifyPeerPanel from '$components/VerifyPeerPanel.svelte';
	import type { ProfileResponse, OrderRecord, FeedbackRecord } from '@morphit/indexer-client';

	interface Props {
		/** Local user's Blurt account name. */
		me: string;
		/** Counterparty's Blurt account name. */
		peer: string;
		/** Optional order context — when this conversation was
		 *  opened from an order detail page (or via ?order=
		 *  query param), this permlink is pinned to any
		 *  address-share or funds-sent payloads sent from this
		 *  view.  Phase F. */
		orderPermlink?: string;
		/** v1.24.14: opened from a review reminder: show the rating card, with
		 *  these stars picked when one was tapped. */
		rate?: boolean;
		rateStars?: Stars | null;
	}

	let { me, peer, orderPermlink, rate = false, rateStars = null }: Props = $props();

	let controller: ChatController | null = null;
	let messages = $state<LocalMessage[]>([]);

	// ─── Message windowing (keep opening a long thread fast) ────
	// A thread with hundreds of messages must not render every bubble the
	// instant it opens — decrypting + laying out hundreds of ChatMessages
	// is a visible stall before the newest message even appears. Instead
	// render only the last INITIAL_WINDOW (the newest, enough to fill the
	// screen plus a little) and reveal older ones TRANSPARENTLY as the
	// reader scrolls up. This is a purely background operation: no button,
	// no visible "load older" — the UX just feels fast. The newest messages
	// are ALWAYS in the window (we slice from the end), so incoming/sent
	// messages appear immediately, and an append GROWS the window rather
	// than sliding it, so nothing already on screen scrolls away. Switching
	// conversations resets the window to the newest slice.
	const INITIAL_WINDOW = 30;
	const OLDER_CHUNK = 40;
	// Reveal the next older batch once the reader scrolls within this many
	// px of the top of what's currently rendered.
	const OLDER_REVEAL_THRESHOLD_PX = 400;
	let visibleCount = $state(INITIAL_WINDOW);
	// Windowing trackers for advanceMessageWindow(). `windowPrevPeer` starts
	// null (NOT the initial `peer`) so the FIRST populated snapshot is treated
	// as an initial load — the newest INITIAL_WINDOW slice — rather than as a
	// giant append that would render the whole history at once on first open.
	let windowPrevPeer: string | null = null;
	let windowPrevLen = 0;
	let revealingOlder = false;

	$effect(() => {
		const len = messages.length;
		const p = peer;
		// untrack: we read+write visibleCount from here but must not depend on
		// it, or the write would re-trigger this effect. Dependencies stay just
		// `messages` (length) and `peer`.
		untrack(() => {
			const next = advanceMessageWindow(
				{ prevPeer: windowPrevPeer, prevLen: windowPrevLen, visibleCount },
				len,
				p,
				INITIAL_WINDOW
			);
			windowPrevPeer = next.prevPeer;
			windowPrevLen = next.prevLen;
			visibleCount = next.visibleCount;
		});
	});

	const windowStart = $derived(Math.max(0, messages.length - visibleCount));
	const visibleMessages = $derived(messages.slice(windowStart));
	const hasOlder = $derived(windowStart > 0);

	/** v1.21.6 — scrolling back past what is loaded reads older pages from
	 *  the indexer, to the thread's first message (see chatService loadOlder). */
	let history = $state<HistoryState>({
		ready: false,
		loading: false,
		complete: false,
		failed: false
	});

	/** Background lazy-load: when the reader nears the top of the rendered
	 *  window and older messages exist, extend the window by OLDER_CHUNK; once
	 *  every loaded message is shown, read an older page from the indexer.
	 *  Prepending content would jump the scroll, so measure height before and
	 *  restore the delta after the DOM settles — the reader stays anchored on
	 *  the same message and never sees a jump. A guard flag prevents a burst
	 *  of scroll events from revealing several chunks at once.
	 *
	 *  `fromReader` false is the automatic check (a short thread that cannot
	 *  scroll, or one that shows nothing yet): it does not retry a failed read,
	 *  which waits for the reader to scroll or tap Try again. */
	async function maybeRevealOlder(fromReader = true): Promise<void> {
		if (revealingOlder) return;
		const el = scrollEl;
		if (!el || el.scrollTop > OLDER_REVEAL_THRESHOLD_PX) return;
		if (hasOlder) {
			revealingOlder = true;
			const before = el.scrollHeight;
			visibleCount = Math.min(messages.length, visibleCount + OLDER_CHUNK);
			await tick();
			el.scrollTop += el.scrollHeight - before;
			revealingOlder = false;
			return;
		}
		if (!history.ready || history.loading || history.complete) return;
		if (history.failed && !fromReader) return;
		await loadOlderAnchored();
	}

	/** Read an older page and keep the reader on the message they were on. */
	async function loadOlderAnchored(): Promise<void> {
		const el = scrollEl;
		const c = controller;
		if (!el || !c || revealingOlder) return;
		revealingOlder = true;
		const before = el.scrollHeight;
		try {
			await c.loadOlder();
			await tick();
			el.scrollTop += el.scrollHeight - before;
		} finally {
			revealingOlder = false;
		}
		// Still at the top (what came was short): keep going. The automatic
		// check above may have run while this read was finishing, and nothing
		// else would ask again for a thread that cannot scroll.
		void maybeRevealOlder(false);
	}

	// A thread that does not fill the screen (or shows nothing yet) cannot be
	// scrolled, so no scroll event would ever ask for older messages: check
	// after every change. Stops at the first message, or at a failure.
	$effect(() => {
		void messages.length;
		const h = history;
		if (!h.ready || h.loading || h.complete || h.failed) return;
		void tick().then(() => maybeRevealOlder(false));
	});

	/** True while the SSE stream is connected; renders a small
	 *  "Live" pip in the header so users know the conversation is
	 *  receiving real-time updates.  Same UX pattern as the
	 *  orderbook + instances pages.  Flips false transiently on
	 *  reconnect; flips back true when the next snapshot arrives. */
	let streaming = $state(false);

	/** Peer profile — used for the header IdentityLabel. Fetched on
	 *  mount via the shared profile cache so we hit cache if the
	 *  user just came from a page that listed this peer. */
	let peerProfile = $state<ProfileResponse | null>(null);

	/** the peer's canonical BLT posting-key string, fetched
	 *  best-effort from the indexer's /keys proxy (same-origin, no
	 *  dblurt). Feeds the header IdentityLabel's `publicKeyString` so the
	 *  header shows "@peer BLT7gHu…A9bb" — the durable cryptographic
	 *  identity anchor that survives display-name changes and helps
	 *  expose impersonation. NOTE: this is the POSTING pubkey (what signs
	 *  messages / appears on block explorers), NOT the peer's X25519 chat
	 *  encryption key — different key, different purpose. Null until
	 *  resolved or if the fetch fails (IdentityLabel then just omits it). */
	let peerPostingKey = $state<string | null>(null);

	/** #4 — the peer's public reputation cluster for the header (new-trader
	 *  sprout + emerald ★ rating + trade count), mirroring the order card so
	 *  you can size up who you're chatting with at a glance. Derived from the
	 *  same reputation the order cards show (reputation-receipt summary, which
	 *  runs the identical score computation). Best-effort, same-origin; the
	 *  reputation is public on-chain data, so no privacy exposure. Null until
	 *  resolved / on failure (the cluster then just doesn't render). */
	let peerReputation = $state<{
		score: number | null;
		/** COMPLETED TRADES — what the "{count} trades" line and the 🌱 sprout
		 *  read. this line used to be fed the RATING count, so the header
		 *  stated "9 trades" for someone with 9 reviews and no trades. */
		trades: number;
		/** RATINGS that back the star average — a different number on purpose. */
		ratings: number;
		isNewTrader: boolean;
		/** v1.24.10 (ADR-0055 M1): independent trading partners. */
		partners: number;
	} | null>(null);

	/** the local user's OWN canonical posting key, for the
	 *  whoami line above the user's own message runs. Same POSTING pubkey
	 *  as above (not the X25519 chat key); resolved once on mount. Shows
	 *  the counterparty the exact key that signs the user's messages, so
	 *  they can confirm it against what they see on-chain. Null until
	 *  resolved / on failure (IdentityLabel then omits the key). */
	let myPostingKey = $state<string | null>(null);

	/** the local user's own avatar, guarded to `me` so a stale
	 *  selfProfile from a just-switched account can't render on this
	 *  user's whoami. When null, IdentityLabel falls back to the heart
	 *  identicon (and, for isSelf, its own selfProfile lookup). */
	const myAvatarSvg = $derived($selfProfile.account === me ? $selfProfile.avatarSvg : null);
	const myAvatarDataUri = $derived($selfProfile.account === me ? $selfProfile.avatarDataUri : null);

	/** when this conversation was opened about a specific
	 *  order (orderPermlink set), the resolved order record, fetched via
	 *  the peer's live orders and matched on permlink (same approach as
	 *  the order-detail page — there's no single-order endpoint). Drives
	 *  the header "RE: <order summary>" line. Null when there's no order
	 *  context, or the order is no longer live (cancelled / filled /
	 *  expired) and thus not in the peer's current book — in which case
	 *  the RE: line is simply omitted. */
	let orderRecord = $state<OrderRecord | null>(null);

	/** which account POSTED the resolved order (peer or me). The chat
	 *  may be about the peer's order (the common case) OR our own order (the
	 *  peer opened the chat about it). Drives the RE: link author, the PDF
	 *  subject URL, and — via orderIsMine — the peer-side money-flow gating.
	 *  Null when there's no resolved order. */
	let orderOwner = $state<string | null>(null);
	/** True when the resolved order is OURS (we posted it). Flips the peer's
	 *  trade side, so Pay-now / Share-address gate correctly either way. */
	const orderIsMine = $derived(orderOwner !== null && orderOwner === me);

	// ─── v1.5.0 bidirectional feedback ──────────────────────────
	//  After a trade settles (a Payment Receipt has landed), EITHER party
	//  can review the other right here in the chat. We show the form only
	//  when the current user can review this peer for this order (a real,
	//  paid trade) AND hasn't already — the "already reviewed" check reads
	//  /feedback-given for the current user, which works in BOTH trade
	//  directions (the counterparties endpoint is owner-keyed and only
	//  answers owner→counterparty).
	let myFeedbackForPeer = $state<FeedbackRecord | null>(null);
	let feedbackChecked = $state(false);
	let justSubmittedFeedback = $state(false);
	// v1.9.0 — the "Mark this trade complete" card's Cancel button did
	// nothing because ConversationView never passed an onCancel. This flag hides
	// the card when the user dismisses it. The view is keyed on peer+orderPermlink
	// (see [peer]/+page.svelte), so switching conversations remounts and resets
	// this to false — a dismissal is per-conversation, and the user can still
	// review later from /my/orders.
	let feedbackDismissed = $state(false);
	let feedbackFetchStarted = false;
	$effect(() => {
		if (feedbackFetchStarted || orderPermlink === undefined || !me || !peer) return;
		feedbackFetchStarted = true;
		void (async () => {
			try {
				const r = await getFeedbackGiven(me, { limit: 100 });
				if (r.ok) {
					myFeedbackForPeer =
						r.data.items.find((f) => f.subject === peer && f.order_permlink === orderPermlink) ??
						null;
				}
			} catch {
				/* best-effort — the form's submit + the indexer still gate correctly */
			}
			feedbackChecked = true;
		})();
	});
	/** A funds-sent (Payment Receipt) has landed for this order — the trade
	 *  has progressed past address-sharing, so it's reviewable. */
	const tradeSettled = $derived(
		orderPermlink !== undefined &&
			(tradeStateWith($tradeStates, orderOwner, orderPermlink, peer)?.phase ?? 'address_shared') !==
				'address_shared'
	);
	/** v1.21.17 — the review of this trade this device sent (kept across
	 *  reloads), and what the instance did with it, or with one sent before
	 *  this version or from another device (sentReviews.ts). Before, a review
	 *  the indexers refused vanished on the next reload and the form asked for
	 *  it again on every visit, with nothing saying it had not counted. */
	const mySentReview = $derived.by(() => {
		void $sentReviewsTick;
		return orderPermlink !== undefined && me ? sentReviewFor(me, peer, orderPermlink) : null;
	});
	let reviewVerdict = $state<SentReviewVerdict>({ kind: 'checking' });
	$effect(() => {
		if (orderPermlink === undefined || !me || !feedbackChecked) return;
		// v1.24.10: also when the peer finished or the card was opened by hand
		// (before, only after a receipt this device remembered).
		// v1.24.11: or when the chain shows the BLURT moved.
		if (!tradeSettled && !manualRateOpen && peerRatingOfMe === null && !chainMoved) return;
		if (myFeedbackForPeer !== null) return;
		const ref = reviewRefOf(me, peer, orderPermlink, mySentReview);
		return watchSentReview(ref).subscribe((v) => (reviewVerdict = v));
	});
	/** v1.24.14: a review that did not count is sent in again by the app
	 *  (lib/feedback/autoResend.ts), never asked for twice. The form comes back
	 *  only for one whose words nobody kept. */
	const resendByHand = $derived(reviewVerdict.kind === 'resend' && !resendsByItself(mySentReview));
	/** Ask for a review: none sent (that the instance has seen, or this
	 *  device kept), or one refused that would count if sent again now. */
	const reviewWanted = $derived(
		resendByHand || (reviewVerdict.kind === 'pending' && mySentReview === null)
	);
	/** Kept, and waiting for the chain to show the trade: said calmly, with
	 *  nothing to do. */
	const reviewSaved = $derived(
		myFeedbackForPeer === null &&
			(isWaiting(reviewVerdict) || (reviewVerdict.kind === 'resend' && !resendByHand))
	);
	/** What it waits for, when there is something to say. */
	const reviewWaitsFor = $derived.by((): string => {
		const v = reviewVerdict;
		if (v.kind === 'needs_transfer') {
			return $_('chat.feedback.saved_needs_transfer', {
				values: { from: v.from, to: v.to }
			}) as string;
		}
		// v1.24.15: the partner's app can finish the trade any day before then.
		if (v.kind === 'later') {
			return orderOwner === peer
				? ($_('chat.feedback.saved_later', {
						values: { peer, date: formatDayMonth(v.from) }
					}) as string)
				: '';
		}
		if (v.kind !== 'refused') return '';
		if (refusalWhy(v.reason) === 'conversation')
			return $_('chat.feedback.saved_needs_chat') as string;
		return orderOwner === peer && orderRecord?.status === 'live'
			? ($_('chat.feedback.saved_needs_peer', { values: { peer } }) as string)
			: '';
	});
	let savedShown = false;
	$effect(() => {
		if (reviewSaved) savedShown = true;
		else if (savedShown && reviewVerdict.kind === 'counted') {
			savedShown = false;
			untrack(() =>
				showToast($_('chat.feedback.now_counted', { values: { peer } }) as string, 'success')
			);
		}
	});
	/** A review that did not count, and why (shown instead of the form). */
	const reviewNotCounted = $derived(
		myFeedbackForPeer === null &&
			!justSubmittedFeedback &&
			reviewVerdict.kind === 'refused' &&
			!isWaiting(reviewVerdict)
			? reviewVerdict
			: null
	);
	/** What to put back in the form when a review is sent again. */
	const reviewResend = $derived.by(() => {
		if (reviewVerdict.kind !== 'resend' || !resendByHand) return null;
		const sent = reviewVerdict.sent ?? mySentReview;
		return sent ? { rating: sent.rating, comment: sent.comment } : null;
	});
	// ─── v1.24.10: finishing a trade from either side ───────────────
	//  See lib/trades/tradeDone.ts. The peer's review of us for this order
	//  and the order's status are read again while the chat is open (on
	//  open, when the peer writes, when the tab comes back, and every minute
	//  while it is visible), so "@peer marked this trade complete and rated
	//  you" shows up without a reload.
	let peerRatingOfMe = $state<Stars | null>(null);
	/** Opened from the menu ("Trade complete"), "Rate @peer" or "Yes". */
	let manualRateOpen = $state(false);
	/** "Not yet" was answered on the owner prompt (this visit). */
	let notYetSaid = $state(false);
	let composerPrefill = $state<{ text: string; nonce: number } | null>(null);
	// ─── v1.24.11: the chain finishes a BLURT trade ──────────────────
	//  A one-leg BLURT order settles with a BLURT transfer, which may be sent
	//  from any wallet (2026-12-20: from the seller's own, with no receipt in
	//  the chat). Read our own history (through the indexer, as the wallet
	//  does) for the transfers between us since the trade began.
	const twoLegTrade = $derived(orderRecord !== null && isCryptoForCrypto(orderRecord));
	/** The history read reached back to the start of this trade (v1.24.19):
	 *  only then does "no BLURT left" say anything. */
	let chainRead = $state(false);
	/** BLURT went from me to him at any time since the order was posted: also
	 *  before our first message, or the first one loaded so far. */
	let sentSincePosted = $state(false);
	/** BLURT moved between us since then; null until read (or when it cannot be). */
	let chainBlurt = $state<BlurtMoved | null>(null);
	/** v1.24.14: what moved, from the account history or, a block or two after
	 *  it was sent, from the receipts checked on chain in this thread. */
	const blurtMoved = $derived.by((): BlurtMoved => {
		const r = blurtByReceipts(tradeStateWith($tradeStates, orderOwner, orderPermlink, peer));
		return { in: Math.max(chainBlurt?.in ?? 0, r.in), out: Math.max(chainBlurt?.out ?? 0, r.out) };
	});
	/** v1.24.14: or a coin-for-coin trade with BLURT on one side; when BLURT is
	 *  only one of the coins it may be paid in, once BLURT has moved. */
	const blurtTrade = $derived(
		orderRecord !== null &&
			(orderRecord.asset === 'BLURT' || (twoLegTrade && (blurtMoved.in > 0 || blurtMoved.out > 0)))
	);
	/** The seller of BLURT sends it; when BLURT pays for another coin, that
	 *  coin's buyer does. */
	const iSendBlurt = $derived(
		orderRecord !== null &&
			(orderRecord.asset === 'BLURT'
				? sendsBlurt(orderIsMine, orderRecord.side)
				: !sendsBlurt(orderIsMine, orderRecord.side))
	);
	/** When this trade began: our first message about the order (else the
	 *  order's own time). A transfer before it belongs to another trade. */
	const tradeSinceMs = $derived.by((): number | null => {
		let first: number | null = null;
		for (const m of messages) {
			if (m.createdAt === null) continue;
			if (
				m.orderPermlink !== undefined &&
				m.orderPermlink !== null &&
				m.orderPermlink !== orderPermlink
			)
				continue;
			const at = m.createdAt.getTime();
			if (first === null || at < first) first = at;
		}
		if (first !== null) return first;
		const created = orderRecord?.created_at ? Date.parse(orderRecord.created_at) : NaN;
		return Number.isFinite(created) ? created : null;
	});
	const chainMoved = $derived(blurtTrade && (blurtMoved.in > 0 || blurtMoved.out > 0));
	/** The history does not show yet what a checked receipt does. */
	const chainBehind = $derived(
		blurtMoved.in > (chainBlurt?.in ?? 0) || blurtMoved.out > (chainBlurt?.out ?? 0)
	);
	/** Completed naming a partner, and I have rated: nothing left to read. */
	const tradeFinished = $derived(
		orderRecord?.completed_counterparty != null &&
			(myFeedbackForPeer !== null || mySentReview !== null)
	);
	/** Read the chain for a BLURT order, or a crypto-for-crypto order paid in
	 *  BLURT (v1.24.11: the owner's app completes the order when the BLURT
	 *  he was to receive is there). */
	const chainReadWanted = $derived(
		orderRecord !== null &&
			(orderRecord.asset === 'BLURT'
				? !twoLegTrade || orderRecord.status === 'live' || !tradeFinished
				: (orderRecord.payment_methods ?? []).includes('pay_blurt') &&
					(orderRecord.status === 'live' || (twoLegTrade && !tradeFinished)))
	);
	async function readChainBlurt(): Promise<void> {
		const since = tradeSinceMs;
		if (!chainReadWanted || since === null || !me || !peer) return;
		const r = await fetchAccountHistory(
			resolveOrigin(MORPHIT_INDEXER_ORIGIN),
			me,
			-1,
			300,
			fetch,
			true
		);
		if (viewDestroyed || r.kind !== 'ok') return;
		chainBlurt = blurtMovedBetween(r.entries, me, peer, since);
		chainRead = historyReaches(r.entries, since);
		const posted = Date.parse(orderRecord?.created_at ?? '');
		sentSincePosted =
			blurtMovedBetween(r.entries, me, peer, posted < since ? posted : since).out > 0;
	}
	$effect(() => {
		if (!chainReadWanted) return;
		untrack(() => void readChainBlurt().catch(() => undefined));
	});
	/** v1.24.14: a receipt is confirmed but the history has not caught up: look
	 *  again soon (the owner's app completes the order by the history). And while
	 *  he is told that no BLURT has left: he may be sending it from his wallet. */
	const CHAIN_CATCH_UP_MS = 10_000;
	const CHAIN_CATCH_UP_TRIES = 12;
	$effect(() => {
		if (!chainReadWanted || !(chainBehind || owedCardShown)) return;
		let n = 0;
		const t = setInterval(() => {
			if (++n >= CHAIN_CATCH_UP_TRIES) clearInterval(t);
			void readChainBlurt().catch(() => undefined);
		}, CHAIN_CATCH_UP_MS);
		untrack(() => void readChainBlurt().catch(() => undefined));
		return () => clearInterval(t);
	});
	const TRADE_DONE_REFRESH_MS = 60_000;
	let tradeDoneReading = false;
	async function refreshTradeDone(): Promise<void> {
		if (orderPermlink === undefined || !me || !peer || tradeDoneReading || viewDestroyed) return;
		if (typeof document !== 'undefined' && document.hidden) return;
		tradeDoneReading = true;
		try {
			const permlink = orderPermlink;
			const [fb, order] = await Promise.all([
				Promise.resolve()
					.then(() => getFeedback(me, { limit: 100 }))
					.catch(() => null),
				// Only once the first read (loadOrderContext, with its own back-off)
				// has found the order: this re-read just picks up a completion.
				orderRecord === null
					? Promise.resolve(null)
					: Promise.resolve()
							.then(() => readOrderOf(permlink))
							.catch(() => null)
			]);
			if (viewDestroyed) return;
			if (fb && fb.ok) {
				peerRatingOfMe = peerRatingOf(fb.data.items, peer, me, permlink);
			}
			if (order) {
				orderRecord = order.owner === me ? withRecentInTrade(order.item) : order.item;
				orderOwner = order.owner;
			}
			// v1.24.11: and the chain, for a BLURT order.
			if (chainReadWanted) await readChainBlurt();
		} catch {
			/* best-effort: the menu's "Trade complete" works without it */
		} finally {
			tradeDoneReading = false;
		}
	}
	const peerMessageCount = $derived(messages.filter((m) => m.sender !== me).length);
	$effect(() => {
		void peerMessageCount;
		untrack(() => void refreshTradeDone());
	});
	onMount(() => {
		const t = setInterval(() => void refreshTradeDone(), TRADE_DONE_REFRESH_MS);
		const onVis = (): void => {
			if (!document.hidden) void refreshTradeDone();
		};
		document.addEventListener('visibilitychange', onVis);
		return () => {
			clearInterval(t);
			document.removeEventListener('visibilitychange', onVis);
		};
	});
	const myTrade = $derived(tradeStateWith($tradeStates, orderOwner, orderPermlink, peer));
	/** We rated the peer for this order (seen by the instance, just sent, or
	 *  kept by this device). */
	const iRatedPeer = $derived(
		myFeedbackForPeer !== null || justSubmittedFeedback || mySentReview !== null
	);
	/** The peer rated me for this order, though the review may not count yet: the
	 *  chain has it (reviewsDue). Nobody does that before being paid. */
	const peerSentReview = $derived(
		$reviewsDue.some(
			(d) => d.peer === peer && d.order_permlink === orderPermlink && d.peer_reviewed
		)
	);
	/** (A function: the buttons are worked out further down.) */
	const iVouched = (): boolean => legButtons?.vouched === true;
	const myPartDone = $derived(myTrade?.receiptFromMe === true || peerSentReview);
	// ─── A coin for money: bank, PayPal, cash (v1.24.19, chat/moneyGuide) ──
	const ways = $derived(twoLegTrade ? null : moneyWays(orderRecord));
	const iSendTheCoin = $derived(orderRecord !== null && sendsBlurt(orderIsMine, orderRecord.side));
	/** What the steps are read from: readable, surely its sender's, sent, and about
	 *  this order. One chat holds every order of these two. */
	const orderTalk = $derived(
		messages.filter(
			(m) =>
				!m.decryptFailed &&
				m.senderUnverified !== true &&
				(m.state !== 'failed' || waitingToSend(m)) &&
				(m.orderPermlink == null || m.orderPermlink === orderPermlink)
		)
	);
	const moneyFactsNow = $derived(
		ways === null || !orderRecord
			? null
			: readMoneyFacts(
					orderTalk.map((m) => ({ mine: m.sender === me, text: m.text })),
					{ me, peer, iSendAsset: iSendTheCoin },
					orderRecord.fiat_currency
				)
	);
	/** They chose to meet though the order also takes a bank or an app. */
	let meetChosen = $state(false);
	const inPerson = $derived(
		ways !== null &&
			moneyFactsNow !== null &&
			meetsInPerson({ ways, facts: moneyFactsNow, meetChosen })
	);
	/** The coin came first and the money is still to come. While the talk is not
	 *  all read: as this device noted it when it was. */
	const moneyOpen = $derived(
		moneyFactsNow !== null &&
			(moneyStillOpen(moneyFactsNow, inPerson) ||
				(!history.complete &&
					!moneyFactsNow.moneyIn &&
					orderPermlink !== undefined &&
					moneyIsOpen(me, peer, orderPermlink)))
	);
	$effect(() => {
		if (moneyFactsNow === null || orderPermlink === undefined) return;
		// "Not open" can only be said of the whole talk.
		if (!moneyOpen && !history.complete) return;
		noteMoneyOpen(me, peer, orderPermlink, moneyOpen);
	});
	const tradeDone = $derived(
		tradeDoneView({
			hasOrder: orderPermlink !== undefined,
			orderIsMine,
			orderStatus: orderRecord?.status ?? null,
			completedCounterparty: orderRecord?.completed_counterparty ?? null,
			me,
			peer,
			peerRating: peerRatingOfMe,
			iRated: iRatedPeer,
			// v1.24.19: or I said his payment is in my wallet.
			receiptFromPeer: !moneyOpen && (myTrade?.receiptFromPeer === true || iVouched()),
			receiptFromMe: myPartDone,
			// The coin went first and the money is still to come: nothing is done.
			blurtTrade: blurtTrade && !moneyOpen,
			iSendBlurt,
			twoLeg: twoLegTrade,
			blurtIn: chainBlurt === null && !chainMoved ? null : blurtMoved.in,
			blurtOut: chainBlurt === null && !chainMoved ? null : blurtMoved.out
		})
	);
	/** "Trade complete" in the menu: not before there can be a trade, nor once
	 *  the peer is rated. */
	const menuTradeComplete = $derived.by(() => {
		if (orderPermlink === undefined || blurtStillOwed || moneyOpen) return false;
		const sent = messages.filter((m) => m.state === 'broadcast' || m.state === 'confirmed');
		const mine = sent.filter((m) => m.sender === me).length;
		return offersTradeComplete({
			view: tradeDone,
			orderStatus: orderRecord?.status ?? null,
			receipt: myTrade?.receiptFromPeer === true || myTrade?.receiptFromMe === true,
			blurtMoved: blurtMoved.in > 0 || blurtMoved.out > 0,
			iRated: iRatedPeer && !resendByHand,
			mine,
			theirs: sent.length - mine,
			// Older messages of this chat may hold the other side's part of the talk.
			historyUnread: history.failed || (history.ready && !history.complete && sent.length > 0)
		});
	});
	/** The line / prompt above the composer (not while the card is open). */
	const showTradeDoneLine = $derived(
		!manualRateOpen &&
			feedbackChecked &&
			$isUnlocked &&
			!$isPairedReadOnly &&
			(tradeDone.kind === 'peer_finished' ||
				tradeDone.kind === 'blurt_arrived' ||
				tradeDone.kind === 'blurt_sent' ||
				(tradeDone.kind === 'owner_confirm' && !notYetSaid))
	);
	function openRateCard(): void {
		closeOverflowMenu();
		if (iRatedPeer && !resendByHand) {
			showToast($_('chat.trade_done.already_rated', { values: { peer } }) as string, 'info');
			return;
		}
		feedbackDismissed = false;
		manualRateOpen = true;
		void tick().then(() => scrollToBottom(true));
	}
	// v1.24.14: a review reminder opened this thread. Once; and silently nothing
	// when it was rated meanwhile.
	let rateOpened = false;
	$effect(() => {
		if (!rate || rateOpened || !feedbackChecked || orderPermlink === undefined || !$isUnlocked)
			return;
		rateOpened = true;
		untrack(() => {
			if (!iRatedPeer) openRateCard();
		});
	});
	let prefillNonce = 0;
	function answerNotYet(): void {
		notYetSaid = true;
		composerPrefill = {
			text: $_('chat.trade_done.not_yet_prefill') as string,
			nonce: ++prefillNonce
		};
	}
	// ─── v1.24.10: running low on BLURT ──────────────────────────────
	//  Every message is paid in BLURT (about 0.2 for a short one). Say, calmly
	//  and before it runs out, about how many are left — and whether this
	//  site's free top-up is on its way (lib/balance/lowBlurt.ts).
	const myLiquid = watchLiquidBlurt(
		untrack(() => me),
		{ intervalMs: 20_000 }
	);
	const liquidNow = $derived($myLiquid.kind === 'ok' ? $myLiquid.liquidBlurt : null);
	let topUp = $state<AccountTopupResponse | null>(null);
	let topUpReadAt = 0;
	const TOPUP_REREAD_MS = 5 * 60_000;
	$effect(() => {
		const low = liquidNow !== null && liquidNow <= LOW_BLURT_WARN_AT;
		if (!low || !me) return;
		untrack(() => {
			if (Date.now() - topUpReadAt < TOPUP_REREAD_MS) return;
			topUpReadAt = Date.now();
			void Promise.resolve()
				.then(() => getAccountTopup(me))
				.then((r) => {
					if (r && r.ok) topUp = r.data;
				})
				.catch(() => undefined);
		});
	});
	onMount(() => {
		void initChainFee();
	});
	const lowBlurt = $derived(
		lowBlurtLine({
			liquidBlurt: liquidNow,
			messageCost: shortMessageCost({
				flatFeeBlurt: $chainFee.operationFlatFeeBlurt,
				kbFeeBlurt: $chainFee.bandwidthKbytesFeeBlurt
			}),
			topUp
		})
	);

	const canLeaveFeedback = $derived(
		orderPermlink !== undefined &&
			feedbackChecked &&
			myFeedbackForPeer === null &&
			!justSubmittedFeedback &&
			(reviewWanted || manualRateOpen) &&
			$isUnlocked &&
			!$isPairedReadOnly &&
			(manualRateOpen || resendByHand || (opensCard(tradeDone) && !feedbackDismissed))
	);
	/** v1.24.19: I am the one who sends the BLURT, and none has left for him. On
	 *  2026-12-30 a seller rated the buyer and never sent it: nothing told him,
	 *  and the buyer was reminded that "the trade is done". So no "Trade
	 *  complete" and no stars until the chain shows it leave (owner). Sent from
	 *  another account of his: the buyer completing or rating settles it. */
	const blurtStillOwed = $derived(
		!resendByHand &&
			orderRecord?.asset === 'BLURT' &&
			iSendBlurt &&
			chainRead &&
			blurtMoved.out === 0 &&
			!sentSincePosted &&
			myTrade?.receiptFromMe !== true &&
			peerRatingOfMe === null &&
			!peerSentReview &&
			orderRecord.completed_counterparty == null
	);
	const owedCardShown = $derived(canLeaveFeedback && blurtStillOwed);
	/** v1.24.11: the card is part of the message list now; when it opens by
	 *  itself and the reader is at the bottom, bring it into view. */
	const feedbackCardShown = $derived(
		orderPermlink !== undefined && canLeaveFeedback && !(feedbackDismissed && !manualRateOpen)
	);
	$effect(() => {
		if (!feedbackCardShown) return;
		untrack(() => {
			if (userAtBottom) void tick().then(() => scrollToBottom(true));
		});
	});
	function onChatFeedbackSuccess(): void {
		justSubmittedFeedback = true;
		manualRateOpen = false;
		// t155: "that 'Feedback left:' card (or row, whatever it is) does
		// not look good. after a feedback is left, then just show a nice toast or
		// snackbar for a few seconds that says 'Feedback sent'."
		//
		// The card it replaced is gone from the markup below. Losing nothing:
		// the standing record of a review belongs on the profile and on the
		// inbox row ("I rated @x: ★★★★★"), not pinned to the top of the
		// chatroom forever — and it was showing on every reload of an old
		// conversation, long after "you just did this" stopped being news.
		showToast($_('chat.feedback.sent_toast') as string, 'success');
	}

	/** Derived block status for this peer. True iff the blocks
	 *  store contains the peer's account. Drives the Block/Unblock
	 *  button label. The store is loaded on mount below. */
	const isPeerBlocked = $derived($blockedAccounts.has(peer.toLowerCase()));

	/** is THIS discussion (same (peer, order) key the inbox uses)
	 *  starred? Reading `$chatFolders` makes the kebab star reflect the state
	 *  live, and stay in sync with a star toggled on the inbox. */
	const threadStarred = $derived.by(() => {
		void $chatFolders;
		return isStarred(peer, orderPermlink ?? '');
	});

	/** Toggle the gold star for this discussion. Same store as the inbox, so
	 *  leaving the chatroom lands the thread under the right tab. Does NOT close
	 *  the kebab menu — the user sees the ☆ ⇄ ★ flip in place. */
	function handleToggleThreadStar(): void {
		// v1.7.7 — same block time this view already clamps its read-ack against,
		// so a starred entry's watermark shares one basis with every other entry.
		// See chatFolders.toggleStar() for why that matters to cap()'s eviction.
		const seen = latestConfirmedAt();
		toggleStar(peer, orderPermlink ?? '', seen !== null ? seen.toISOString() : undefined);
	}

	/** Set while a block/unblock broadcast is in flight, so the
	 *  button can show a busy state and not double-fire. */
	let blockActionBusy = $state(false);
	/** Transient error message shown inline under the Block
	 *  button after a failed toggle. Cleared automatically
	 *  after a few seconds so the UI returns to a clean state
	 *  without requiring a user dismissal. Empty string means
	 *  "no error visible." */
	let blockActionError = $state('');
	let blockErrorTimeoutId: ReturnType<typeof setTimeout> | null = null;

	function showBlockError(msg: string): void {
		blockActionError = msg;
		// Clear any previous pending-clear so this new error
		// stays visible for the full window.
		if (blockErrorTimeoutId !== null) {
			clearTimeout(blockErrorTimeoutId);
		}
		blockErrorTimeoutId = setTimeout(() => {
			blockActionError = '';
			blockErrorTimeoutId = null;
		}, 5000);
	}

	/** Which block action is pending user confirmation. When
	 *  non-null the confirm modal is shown. Captured at toggle
	 *  time so the confirm handler doesn't re-read isPeerBlocked
	 *  (which could in theory change if the store refreshed
	 *  between toggle and confirm — in practice the modal is
	 *  focus-trapped so this is defense-in-depth). */
	let pendingBlockAction: 'block' | 'unblock' | null = $state(null);

	function onToggleBlock(): void {
		if (blockActionBusy) return;
		if (!$liveIdentity) {
			// Without an unlocked session identity we can't sign.
			// The button is rendered only when $isUnlocked, so
			// reaching here means a lock race. Harmless no-op.
			return;
		}
		pendingBlockAction = isPeerBlocked ? 'unblock' : 'block';
	}

	async function onConfirmBlock(): Promise<void> {
		const action = pendingBlockAction;
		if (!action) return;
		const live = get(liveIdentity);
		if (!live) {
			pendingBlockAction = null;
			return;
		}
		blockActionBusy = true;
		try {
			if (action === 'block') {
				await broadcastBlock(live, peer);
				markBlocked(peer);
			} else {
				await broadcastUnblock(live, peer);
				markUnblocked(peer);
			}
			pendingBlockAction = null;
		} catch (err) {
			// Network / chain failure — leave the store state
			// alone so a retry is possible. Close the dialog and
			// surface a transient inline banner via StatusLine;
			// the banner auto-clears after a few seconds.
			console.error('block toggle failed', err);
			pendingBlockAction = null;
			showBlockError(broadcastErrorMessage($_, err, getUserBlurtAccount() ?? ''));
		} finally {
			blockActionBusy = false;
		}
	}

	function onCancelBlock(): void {
		pendingBlockAction = null;
	}

	/** Boolean bound into ConfirmModal — it writes this back to
	 *  false when the dialog closes via Escape or backdrop. We
	 *  derive from pendingBlockAction so opening is
	 *  state-driven (set pendingBlockAction → effect opens the
	 *  modal), and the modal writes back on close. */
	let blockConfirmOpen = $state(false);
	$effect(() => {
		blockConfirmOpen = pendingBlockAction !== null;
	});

	// ─── Verify-peer panel (backlog item 11) ────────────────
	/** Opt-in OOB fingerprint verification.  Hidden by default;
	 *  opened by the user from the conversation overflow menu.
	 *  Closing the panel does NOT persist any state — re-opening
	 *  recomputes the fingerprint from scratch. */
	let verifyPeerOpen = $state(false);
	/** Overflow menu (kebab) open state. */
	let overflowMenuOpen = $state(false);
	/** Reference to the overflow-menu trigger so we can return
	 *  focus on close (a11y). */
	let overflowTriggerEl = $state<HTMLButtonElement | null>(null);
	/** Reference to the overflow-menu dropdown so click-outside
	 *  detection knows what's "inside". */
	let overflowMenuEl = $state<HTMLDivElement | null>(null);

	function closeOverflowMenu(): void {
		overflowMenuOpen = false;
	}

	// Chat Security (v1.23.2): "Do you want this chat deleted from this
	// computer after you leave the chat?" Yes = lock on leaving: when this chat
	// is left (another page or chat, closing or reloading the tab), Morphit
	// locks on this computer in every tab, so the words are gone from memory
	// and nobody can reopen a chat without the password. Nothing is stored on
	// disk, and your own messages always keep their on-chain copy
	// (stores/chatSecurity.ts).
	/** One-time nudge: a red dot on the kebab until the user opens Chat
	 *  Security once. Initialised safe (no dot) and corrected from storage in
	 *  the $effect below, so a seen user never sees a false dot flash. */
	let chatSecurityNudgeSeen = $state(true);
	/** Confirm modal ("delete this chat from this computer after you leave?"). */
	let chatSecurityConfirmOpen = $state(false);
	/** This chat's lock-on-leaving choice, read from this computer. */
	let lockOnLeave = $state(false);
	$effect(() => {
		chatSecurityNudgeSeen = readChatSecurityNudgeSeen(me);
	});
	$effect(() => {
		lockOnLeave = readLockOnLeave(me, peer, orderPermlink ?? null);
	});
	// While this chat locks on leaving, closing or reloading the tab keeps no
	// reload stash and locks the other tabs (identity.handlePageHide).
	$effect(() => {
		if (!lockOnLeave) return;
		return holdLockOnLeave();
	});
	// Leaving the chat in the app: this view closes (it is rebuilt for every
	// partner and order), or the account behind it changes. The choice is read
	// at that moment, so saying No just before leaving is honoured.
	$effect(() => {
		const account = me;
		const partner = peer;
		const order = orderPermlink ?? null;
		return () => {
			if (account !== '' && readLockOnLeave(account, partner, order)) lockAllTabs();
		};
	});

	/** Kebab → "Chat Security": close the menu, clear the one-time dot, and
	 *  open the confirm modal. */
	function openChatSecurity(): void {
		overflowMenuOpen = false;
		markChatSecurityNudgeSeen(me);
		chatSecurityNudgeSeen = true;
		chatSecurityConfirmOpen = true;
	}
	/** "Yes, delete it" → lock on leaving this chat. */
	function onChatSecurityConfirm(): void {
		chatSecurityConfirmOpen = false;
		writeLockOnLeave(me, peer, orderPermlink ?? null, true);
		lockOnLeave = true;
	}
	/** "No, keep it" → stay unlocked when leaving (the default). */
	function onChatSecurityCancel(): void {
		chatSecurityConfirmOpen = false;
		writeLockOnLeave(me, peer, orderPermlink ?? null, false);
		lockOnLeave = false;
	}
	/** Escape / backdrop click: close without changing the choice. */
	function onChatSecurityDismiss(): void {
		chatSecurityConfirmOpen = false;
	}

	function openVerifyPeer(): void {
		closeOverflowMenu();
		verifyRetrySeq = null;
		verifyPeerOpen = true;
	}

	/** v1.21.14 full chat audit, W-M2: a message refused over a changed key
	 *  opens Verify peer (the number to compare is shown there, and Accept
	 *  pins exactly the key it was made from); once accepted, that message is
	 *  sent again. It used to accept whatever key was pending at the click,
	 *  with no number shown at all. */
	let verifyRetrySeq: number | null = null;
	function openVerifyPeerFor(localSeq: number): void {
		verifyRetrySeq = localSeq;
		verifyPeerOpen = true;
	}
	function onVerifyAccepted(): void {
		const seq = verifyRetrySeq;
		verifyRetrySeq = null;
		if (seq !== null) handleRetry(seq);
	}

	/** export this conversation as a PDF record. Chat is E2EE, so
	 *  the document is built entirely client-side: the ciphertext is read from
	 *  the indexer and decrypted here; no plaintext leaves the browser.
	 *
	 *  The file is an ordinary, editable PDF (see $lib/ui/chatExportPdf).
	 *  What it can prove is in its content: every message cites its Blurt
	 *  transaction id, which anyone can look up on a Blurt explorer to
	 *  confirm who sent a message to whom and when. The chain holds only the
	 *  encrypted form, so it does not prove the wording.
	 *
	 *  jsPDF is dynamically imported so it is code-split and only fetched
	 *  when a user actually exports (footprint + lazy-load). */
	let exporting = false;
	async function exportChatToPdf(): Promise<void> {
		closeOverflowMenu();
		const c = controller;
		if (exporting || !c) return;
		exporting = true;
		try {
			await buildChatPdf(c);
		} finally {
			exporting = false;
		}
	}

	/** v1.21.6 — the PDF holds every message ever exchanged with the peer, in
	 *  every thread, read from the indexer to the first message; each run of
	 *  messages says which order it is about. If any of it cannot be read,
	 *  nothing is saved: a record with a hole in it would not say so. */
	async function buildChatPdf(c: ChatController): Promise<void> {
		const t = (k: string, v?: Record<string, string | number>): string =>
			(v ? $_(k, { values: v }) : $_(k)) as string;

		showToast(t('common.downloading'), 'info');
		// The plaintext read below belongs to this session: if it locks while the
		// file is being made, nothing is saved.
		// The identity store says "locked" a moment before the controller hears
		// of it (its lock hook runs after an import), so both are checked.
		const generation = c.lockGeneration();
		const identity = get(liveIdentity);
		const stillOurs = (): boolean =>
			controller === c && c.lockGeneration() === generation && get(liveIdentity) === identity;
		let whole: readonly ConversationRecordMessage[];
		let jsPDF: (typeof import('jspdf'))['jsPDF'];
		try {
			const [w, mod] = await Promise.all([c.loadWholeConversation(), import('jspdf')]);
			whole = w;
			jsPDF = mod.jsPDF;
		} catch {
			showToast(t('chat.export.failed'), 'error');
			return;
		}
		if (!stillOurs()) return;

		const doc = newChatExportPdf(jsPDF);

		// Document Properties surfaced by PDF readers. Title
		// mirrors the visible heading (localized, = "Morphit chat with @peer");
		// Author is the exporting account; Subject is the canonical order URL
		// when this chat is about an order. The order owner may be either party,
		// and we use this instance's own origin so a federated node's export
		// links back to itself.
		doc.setDocumentProperties({
			title: t('chat.export.title', { peer }),
			author: `@${me}`,
			...(orderOwner && orderPermlink
				? { subject: `${window.location.origin}${lp(`/@${orderOwner}/${orderPermlink}`)}` }
				: {})
		});

		const PAGE_W = doc.internal.pageSize.getWidth();
		const PAGE_H = doc.internal.pageSize.getHeight();
		const M = 48;
		const CW = PAGE_W - M * 2;
		let y = M;
		let pageNo = 1;

		const footer = (): void => {
			doc.setFont('helvetica', 'normal');
			doc.setFontSize(7);
			doc.setTextColor(140);
			doc.text(t('chat.export.footer'), M, PAGE_H - 24);
			doc.text(String(pageNo), PAGE_W - M, PAGE_H - 24, { align: 'right' });
			doc.setTextColor(20);
			pageNo += 1;
		};

		const ensure = (need: number): void => {
			if (y + need > PAGE_H - M - 28) {
				footer();
				doc.addPage();
				y = M;
			}
		};

		const para = (
			text: string,
			size: number,
			opts: { font?: string; style?: string; gap?: number; color?: number } = {}
		): void => {
			doc.setFont(opts.font ?? 'helvetica', opts.style ?? 'normal');
			doc.setFontSize(size);
			doc.setTextColor(opts.color ?? 20);
			const lh = size * 1.42;
			for (const ln of doc.splitTextToSize(text, CW) as string[]) {
				ensure(lh);
				doc.text(ln, M, y);
				y += lh;
			}
			y += opts.gap ?? 0;
		};

		// ─── Header ───
		para(t('chat.export.title', { peer }), 16, { style: 'bold', gap: 2 });
		para(t('chat.export.subtitle'), 9, { color: 90, gap: 12 });

		// ─── Parties (accounts + the posting keys that sign their messages) ───
		para(t('chat.export.parties_heading'), 10, { style: 'bold', gap: 3 });
		para(`${t('chat.export.you')} \u2014 @${me}`, 9.5, { style: 'bold' });
		if (myPostingKey)
			para(`${t('chat.export.posting_key_label')}: ${myPostingKey}`, 8, {
				font: 'courier',
				color: 90,
				gap: 3
			});
		para(`@${peer}`, 9.5, { style: 'bold' });
		if (peerPostingKey)
			para(`${t('chat.export.posting_key_label')}: ${peerPostingKey}`, 8, {
				font: 'courier',
				color: 90,
				gap: 3
			});

		para(
			t('chat.export.exported_at', { datetime: formatDayMonthTime(new Date().toISOString()) }),
			8,
			{
				color: 90,
				gap: 12
			}
		);

		// ─── Plain-language verification explainer ───
		para(t('chat.export.verify_heading'), 10, { style: 'bold', gap: 3 });
		para(t('chat.export.verify_body'), 8.5, { color: 60, gap: 12 });

		ensure(16);
		doc.setDrawColor(205);
		doc.line(M, y, PAGE_W - M, y);
		y += 14;

		// ─── The conversation ───
		if (whole.length === 0) {
			para(t('chat.export.no_messages'), 9.5, { color: 120 });
		} else {
			/** The thread of the previous message: a new run says what it is about. */
			let thread: string | null | undefined = undefined;
			for (const m of whole) {
				if (m.orderPermlink !== thread) {
					thread = m.orderPermlink;
					// This chat's own order reads as in the header, from the
					// exporter's side ("Regarding @alice's order: Buying …"; v1.21.16).
					const about =
						thread === null
							? t('chat.export.no_order_thread')
							: thread === orderPermlink && orderSummaryForReader
								? `${t(orderHeading.label.key, orderHeading.label.values)} ${orderSummaryForReader}`
								: t('chat.export.regarding', { summary: thread });
					para(about, 9, { style: 'bold', color: 60, gap: 6 });
				}
				const when = m.createdAt ? formatDayMonthTime(m.createdAt.toISOString()) : '';
				const who = m.sender === me ? `${t('chat.export.you')} (@${me})` : `@${peer}`;
				// Sender + timestamp line.
				ensure(13 * 1.42);
				doc.setFont('helvetica', 'bold');
				doc.setFontSize(9);
				doc.setTextColor(20);
				doc.text(who, M, y);
				doc.setFont('helvetica', 'normal');
				doc.setFontSize(8);
				doc.setTextColor(120);
				doc.text(when, PAGE_W - M, y, { align: 'right' });
				y += 13 * 1.42;
				// Message body (decrypted plaintext, or an encrypted-marker).
				para(
					m.decryptFailed || m.text === CHAT_CONSTANTS.ENCRYPTED_PLACEHOLDER
						? t('chat.export.encrypted')
						: m.text,
					9.5,
					{ color: 25, gap: 1 }
				);
				// On-chain proof — the verifiable anchor for this line. A copy the
				// chain never recorded is NOT "pending": this document tells its
				// reader every line can be checked on a block explorer, and for
				// that line nothing can. Say so on the line itself.
				const proof = m.trxId
					? `${t('chat.export.proof_label')}: ${m.trxId}`
					: m.unrecorded === true
						? `${t('chat.export.proof_label')}: ${t('chat.export.unrecorded_label')}`
						: `${t('chat.export.proof_label')}: ${t('chat.export.pending_label')}`;
				para(proof, 7.5, { font: 'courier', color: 110, gap: 10 });
			}
		}

		footer();

		const dateStr = new Date().toISOString().slice(0, 10);
		// Per-instance brand in the filename (the PDF's title/footer already use
		// the branded chat.export.* strings). "Morphit-chat-…" when unbranded.
		if (!stillOurs()) return;
		doc.save(`${brandFileSlug(get(brand).name)}-chat-${peer}-${dateStr}.pdf`);
	}

	function closeVerifyPeer(): void {
		verifyPeerOpen = false;
		// Return focus to the overflow trigger for keyboard users.
		overflowTriggerEl?.focus();
	}

	// Outside-click + Escape handlers for the overflow menu.
	// Attached only while the menu is open, so the listener doesn't
	// run on every render.  Pattern matches AvatarMenu.svelte.
	$effect(() => {
		if (!overflowMenuOpen) return;
		const onMouseDown = (e: MouseEvent): void => {
			const t = e.target as Node | null;
			if (overflowMenuEl && t && !overflowMenuEl.contains(t) && !overflowTriggerEl?.contains(t)) {
				closeOverflowMenu();
			}
		};
		const onKey = (e: KeyboardEvent): void => {
			if (e.key === 'Escape') {
				closeOverflowMenu();
				overflowTriggerEl?.focus();
			}
		};
		document.addEventListener('mousedown', onMouseDown);
		document.addEventListener('keydown', onKey);
		return () => {
			document.removeEventListener('mousedown', onMouseDown);
			document.removeEventListener('keydown', onKey);
		};
	});

	// ─── Admission state (Finding H layer 2) ─────────────────────
	/** Whether this peer pair currently satisfies the layer-2
	 *  admission gate. Drives composer vs. pay-to-message pill.
	 *  - unknown: first fetch pending, show composer disabled to
	 *             avoid flashing a pay pill that may flip to
	 *             admitted on arrival.
	 *  - admitted: normal composer.
	 *  - needs_fee: hide composer, show pay-to-message pill.
	 *  - error: admission fetch failed. Fail OPEN — show composer.
	 *           Worst case the indexer rejects stranger_fee_required
	 *           at broadcast time; fail-closed on a transient probe
	 *           error would make chat feel broken. */
	type AdmissionStatus = 'unknown' | 'admitted' | 'needs_fee' | 'error';
	let admissionStatus = $state<AdmissionStatus>('unknown');

	/** True while the modal is open. Controlled by the user
	 *  clicking the pay-to-message pill. */
	let showStrangerFeeModal = $state(false);
	/** Phase F — address-share + funds-sent modal state. */
	let showAddressShareModal = $state(false);
	let showFundsSentModal = $state(false);
	/** physical-shipment + mailing-address modal state.
	 *  Generic across cash-by-mail and goods-by-mail flows. */
	let showMailingAddressModal = $state(false);
	let showShipmentModal = $state(false);
	/** Q5 — Mark-as-sent prefill from an incoming address pill
	 *  (BTC/XMR/USDT/USDC/DAI/BCH/LTC/DASH/DOGE/ZEC/ARRR/DCR/SOL/
	 *  ETH/XRP/ECX/HIVE/STEEM/BTS — every coin but BLURT, which pays via the
	 *  separate PayBlurtModal path).  Held separately from
	 *  showFundsSentModal so the composer-level "I sent it"
	 *  button (no prefill) and the pill-level Mark-as-sent
	 *  button (with prefill) share the modal but supply
	 *  different starting state. */
	let markSentArgs = $state<{
		method: OffChainCoin;
		amount?: string;
		orderPermlink?: string;
		// + — pill's "Mark as sent" button now
		// passes the network through to FundsSentModal so the
		// buyer doesn't have to re-pick a network they already saw
		// in the chat header.  USDT, USDC, and DAI are all multi-network
		// trade-only assets that ride a `network` discriminator
		// (a later change wired this through the AddressPayload wire shape
		// originally for USDT; a later change extended it to USDC).
		network?: string;
	} | null>(null);
	/** Phase F.3 — pay-now BLURT flow.  When non-null, mounts
	 *  PayBlurtModal with the captured details.  Phase F.4 adds
	 *  the memo field for the on-chain transfer's memo. */
	let payBlurtArgs = $state<{
		recipient: string;
		amount: number;
		memo: string;
		orderPermlink?: string;
		/** true when opened from the composer "Pay now"
		 *  (no pill), so PayBlurtModal shows a validated amount input. */
		amountEditable?: boolean;
		/** v1.23.2: what one BLURT is worth in the order's currency, for the
		 *  "(≈11 BRL)" beside the amount (absent when unknown). */
		fiatPerUnit?: { readonly value: number; readonly currency: string };
		/** v1.24.11: the amount the other side asked for (a pill, or the
		 *  newest ask in the thread). It fills the field, which stays
		 *  editable; the dialog says how far the typed amount is from it. */
		askedAmount?: number;
		/** `amount` is a suggestion, not the order's minimum. */
		suggested?: boolean;
		/** Neither the order nor the peer named BLURT: say so. */
		offList?: boolean;
	} | null>(null);

	async function fetchAdmission(): Promise<void> {
		const res = await getChatAdmission(me, peer);
		if (!res.ok) {
			// Network / indexer failure. Fail open.
			admissionStatus = 'error';
			return;
		}
		admissionStatus = res.data.admitted ? 'admitted' : 'needs_fee';
	}

	function onPayToMessage(): void {
		showStrangerFeeModal = true;
	}

	function onFeePaid(): void {
		// The on-chain broadcast has landed; the indexer needs a
		// block to ingest it. We optimistically flip to admitted
		// so the user can compose immediately — the composer's
		// own send path will still succeed because the signed fee
		// op + sibling transfer are already on the chain by the
		// time the send's ref_block anchor advances past them.
		//
		// Per Finding A20: do NOT re-fetch admission here.  Doing
		// so races the indexer's block-ingest cycle: the request
		// can win the race against ingestion, return admitted=false,
		// and flip the user back to "pay to message" — at which
		// point opening the modal again sees an escalated quote
		// (2× cost) because the just-paid fee is already in the
		// 5-min window.  Trust the optimistic flip; the next mount
		// of this conversation will re-fetch cleanly once the
		// indexer has caught up.
		admissionStatus = 'admitted';
		showStrangerFeeModal = false;
	}

	function onFeeCancel(): void {
		showStrangerFeeModal = false;
	}

	/** Phase F — share an address payload through the chat.  Modal
	 *  builds the encoded JSON; we pipe it through the same
	 *  controller.sendMessage path as a plaintext message.  The
	 *  optimistic-state machine handles pending → broadcast →
	 *  confirmed, and the SSE stream delivers it to the peer in
	 *  real time.  Modal closes on success; on failure the modal
	 *  stays open and surfaces its own error state.
	 *
	 *  v1.21.14 full chat audit, W-L5: that last sentence was not true —
	 *  sendMessage never throws, so every modal closed whatever happened.
	 *  `sendFromModal` throws when the node did not take the message, which
	 *  is what keeps the modal open with its error. */
	/** v1.24.2 — a message not sent because the network did not answer: it goes
	 *  out by itself (chatService, NOT_YET_SENT_RETRY_MS), so everything that
	 *  asks "did I already send this?" counts it as still sending — or the
	 *  "Share your address" button would come back and a second card follow. */
	function waitingToSend(m: { state: string; error?: string | null }): boolean {
		return m.state === 'failed' && m.error === 'chain_unreachable';
	}

	/** Sends a modal's payload. True once it went out; false when it waits in
	 *  the chat for the network and goes out by itself (v1.24.2). */
	async function sendFromModal(payload: string): Promise<boolean> {
		if (!controller) throw new Error('controller_not_ready');
		const sending = controller.sendMessage(payload);
		await tick();
		scrollToBottom(true);
		const outcome = await sending;
		// v1.24.2 — the network did not answer: the message waits in the chat,
		// "not sent yet", and goes out by itself (chatService, NOT_YET_SENT_RETRY_MS).
		// The window closes as for a send; nothing here is the user's to fix, and
		// sending it again from the window would post it twice.
		if (!outcome.ok && outcome.error !== 'chain_unreachable') throw new Error(outcome.error);
		return outcome.ok;
	}

	async function handleAddressShare(payload: string): Promise<void> {
		await sendFromModal(payload);
		showAddressShareModal = false;
	}

	async function handleFundsSent(payload: string): Promise<void> {
		// Paid from his own wallet: noted before the receipt is posted, which
		// may fail (legLedger.ts).
		const d = decodePayload(payload);
		if (d.kind === 'funds_sent') {
			const order = d.payload.orderPermlink ?? orderPermlink;
			if (order) {
				recordLegPayment({
					orderPermlink: order,
					peer,
					method: d.payload.method,
					txid: d.payload.txid
				});
			}
		}
		await sendFromModal(payload);
		showFundsSentModal = false;
		markSentArgs = null;
	}

	// handlers for the two new modal types.  Same shape
	// as handleAddressShare — sendMessage(payload) routes through
	// the existing chat-send path (E2E encrypted by the conv
	// controller before it reaches the relay).
	async function handleMailingAddressShare(payload: string): Promise<void> {
		await sendFromModal(payload);
		showMailingAddressModal = false;
	}

	async function handleShipmentShare(payload: string): Promise<void> {
		await sendFromModal(payload);
		showShipmentModal = false;
	}

	/** Phase F.3 — Pay-now click on a BLURT address pill.  Stages
	 *  the modal args; PayBlurtModal mounts on next render.
	 *  Phase F.4 — `memo` is the BLURT payment memo the seller
	 *  pinned (may be undefined if seller opted out).  We
	 *  normalize undefined → '' here because PayBlurtModal expects
	 *  a string; the signTransferWithKey call accepts empty memo. */
	function handlePayNowClick(args: {
		recipient: string;
		amount: number;
		memo?: string;
		orderPermlink?: string;
	}): void {
		// v1.24.11 (2026-12-21 chat): the asked amount fills the field but stays
		// editable — a seller who wants to sell at the live rate could not
		// change it. The dialog says what was asked and warns when less is sent.
		const asked = Number.isFinite(args.amount) && args.amount > 0;
		payBlurtArgs = {
			recipient: args.recipient,
			amount: args.amount,
			memo: args.memo ?? '',
			orderPermlink: args.orderPermlink,
			amountEditable: true,
			...(asked ? { askedAmount: args.amount } : {})
		};
	}

	/** Q5 — Mark-as-sent click on an incoming address pill
	 *  (BTC/XMR/USDT/USDC/DAI/BCH/LTC/DASH/DOGE/ZEC/ARRR/DCR/SOL/
	 *  ETH/XRP/ECX/HIVE/STEEM/BTS).  Captures the seller's specified method+amount
	 *  and opens FundsSentModal pre-filled. Critical for the
	 *  Monero amount-jitter flow: the buyer's funds-sent echo
	 *  MUST carry the same jittered amount the seller asked for,
	 *  otherwise the seller's verification false-mismatches.
	 *
	 *  We don't open PayBlurtModal here — Morphit doesn't run an
	 *  external-chain wallet of its own.  The buyer pays from
	 *  their own wallet (scanning the QR / pasting the address),
	 *  then comes back to this modal with the txid in hand. */
	function handleMarkSentClick(args: {
		method: OffChainCoin;
		amount?: string;
		orderPermlink?: string;
		network?: string;
	}): void {
		markSentArgs = args;
		showFundsSentModal = true;
	}

	/** Pay-now broadcast succeeded.  Auto-publish a
	 *  morphit_funds_sent payload to the chat so the seller sees
	 *  a "Blurt sent" pill without the buyer having to take a
	 *  second action.  Best-effort — if the chat broadcast fails
	 *  the on-chain transfer already landed, so the funds are
	 *  legitimately sent; we just couldn't post the receipt.
	 *
	 *  Phase F.5 audit fix (F-43): in fallback paths (controller
	 *  destroyed via navigation, or sendMessage failed) the
	 *  on-chain payment is settled but no chat receipt was posted.
	 *  Two things we now do for the user:
	 *
	 *    1. Always record the funds-sent in the trade-status
	 *       store, so /my/orders and other surfaces see a
	 *       buyer-side entry for this trade.  The store mutator
	 *       is idempotent — calling it twice (chatService merge
	 *       already called it before broadcast) is harmless.
	 *
	 *    2. Surface the txid prominently in the fallback toast
	 *       so the user can copy it for manual receipt-posting
	 *       later (no need to dig through wallet history).
	 */
	async function handlePaidBlurt(args: {
		trxId: string;
		blockNum: number;
		amount: number;
	}): Promise<void> {
		const stagedArgs = payBlurtArgs;
		payBlurtArgs = null;
		if (stagedArgs === null) return;

		// F-43 part 1: ensure trade-status reflects the payment
		// regardless of whether the chat broadcast succeeds.  Use
		// the orderPermlink from staged args; if absent (rare —
		// pay-now without an order context), the store can't anchor
		// the entry by permlink and we skip this step.
		//
		// the AMOUNT comes from `args` (what PayBlurtModal
		// actually broadcast), NOT stagedArgs: in the composer flow the
		// staged amount is a 0 placeholder and the real value was entered
		// in-modal. For the pill flow the two are identical.
		// C-L3: under the order's owner — this thread's, else looked up.
		const owner =
			stagedArgs.orderPermlink === undefined
				? null
				: stagedArgs.orderPermlink === orderPermlink && orderOwner !== null
					? orderOwner
					: await orderOwnerOf(stagedArgs.orderPermlink, peer, me).catch(() => null);
		// The payment is made: noted before its receipt is posted, so a receipt
		// that fails to post does not bring "Send" back (legLedger.ts).
		if (stagedArgs.orderPermlink !== undefined) {
			recordLegPayment({
				orderPermlink: stagedArgs.orderPermlink,
				peer,
				method: 'blurt',
				txid: args.trxId
			});
		}
		if (stagedArgs.orderPermlink !== undefined && typeof owner === 'string') {
			recordFundsSent({
				orderOwner: owner,
				orderPermlink: stagedArgs.orderPermlink,
				peer,
				method: 'blurt',
				txid: args.trxId,
				claimedMemo: stagedArgs.memo !== '' ? stagedArgs.memo : undefined,
				amount: args.amount,
				direction: 'outgoing'
			});
		}

		if (!controller) {
			// Component was destroyed mid-flight (browser back, etc.)
			showToast(
				$_('chat.pay_blurt.success_toast_no_chat_with_txid', {
					values: { txid: args.trxId }
				}) as string,
				'success'
			);
			return;
		}

		const fundsSent: FundsSentPayload = {
			v: 1,
			kind: 'morphit_funds_sent',
			method: 'blurt',
			txid: args.trxId,
			amount: String(args.amount),
			...(stagedArgs.orderPermlink !== undefined
				? { orderPermlink: stagedArgs.orderPermlink }
				: {}),
			// Phase F.4 — echo the memo we actually used on chain so
			// the seller's verification can compare expected vs
			// actual.  Omit the field entirely if no memo was used
			// (encoder handles undefined as "field absent").
			...(stagedArgs.memo !== '' ? { memo: stagedArgs.memo } : {}),
			// v1.23.2: the block the transfer went into, so both screens check it
			// within seconds (chat/blurtVerify.ts).
			...(Number.isSafeInteger(args.blockNum) && args.blockNum > 0 ? { block: args.blockNum } : {})
		};

		try {
			const wire = encodeFundsSentPayload(fundsSent);
			// W-L5: the success toast only when the receipt really went out;
			// otherwise the txid, for posting it by hand (the bubble has Retry).
			// v1.24.2: a receipt waiting on the network goes out by itself while
			// this chat is open — said so, calmly; the txid stays in the note, so a
			// receipt is never lost if they leave first.
			const posted = await sendFromModal(wire);
			showToast(
				posted
					? ($_('chat.pay_blurt.success_toast') as string)
					: ($_('chat.pay_blurt.success_toast_receipt_pending', {
							values: { txid: args.trxId }
						}) as string),
				'success'
			);
		} catch {
			// Chat broadcast failed but the on-chain transfer
			// already landed.  Surface the txid for manual recovery.
			showToast(
				$_('chat.pay_blurt.success_toast_no_chat_with_txid', {
					values: { txid: args.trxId }
				}) as string,
				'success'
			);
		}
	}

	function handleCancelPayBlurt(): void {
		payBlurtArgs = null;
	}

	/** Scroll container ref — needed to programmatically scroll to
	 *  bottom + measure whether the user is at the bottom. */
	let scrollEl = $state<HTMLElement | null>(null);

	/** Count of new messages that arrived while the user was
	 *  scrolled up. Zero while the user is at the bottom. Shown as
	 *  a pill when > 0. */
	let unreadWhileScrolledUp = $state(0);
	/** Remember whether the user was at the bottom at the START of
	 *  the last render so we can decide whether to auto-scroll after
	 *  a new message arrives. Updated each scroll event. */
	let userAtBottom = $state(true);
	/** the first batch of messages must land the user at the NEWEST
	 *  message. Smooth-scrolling to a scrollHeight measured before the list has
	 *  laid out drops them in the middle of the history. Jump instantly, then
	 *  re-pin while the content settles. */
	let initialScrollDone = false;
	let cancelPin: (() => void) | null = null;

	/** Tolerance in pixels for the "at bottom" check — browsers
	 *  round scroll positions and a user who just scrolled down
	 *  hard may land a pixel short. */
	const BOTTOM_TOLERANCE_PX = 50;

	function isAtBottom(): boolean {
		if (!scrollEl) return true;
		const remaining = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
		return remaining <= BOTTOM_TOLERANCE_PX;
	}

	function scrollToBottom(smooth: boolean = true): void {
		if (!scrollEl) return;
		// An engine without Element.scrollTo (old browsers, jsdom) still scrolls.
		if (typeof scrollEl.scrollTo === 'function') {
			scrollEl.scrollTo({
				top: scrollEl.scrollHeight,
				behavior: smooth ? 'smooth' : 'auto'
			});
		} else {
			scrollEl.scrollTop = scrollEl.scrollHeight;
		}
		unreadWhileScrolledUp = 0;
	}

	function onScroll(): void {
		if (!scrollEl) return;
		userAtBottom = isAtBottom();
		// background lazy-load: reveal older messages as the reader
		// nears the top of the rendered window. Fire-and-forget; guarded so a
		// burst of scroll events reveals at most one chunk at a time.
		void maybeRevealOlder();
		// cancel the pin only when the scroll LEAVES the bottom.
		//
		// This used to cancel on ANY scroll event, which meant the pin killed
		// itself: `pinToBottom` works by assigning `scrollTop`, the browser fires a
		// scroll event for that assignment on the next frame, and this handler tore
		// the pin down before it had re-pinned even once. The "keep it pinned while
		// the content settles" window was therefore never real — first load was a
		// single instant jump, and anything that grew the list afterwards (web-font
		// swap, the Payment Receipt bubble, decrypted bodies, avatars) pushed the
		// newest message back below the fold. That is the maintainer's "STILL does not always
		// scroll to the last message".
		//
		// Testing the POSITION instead of the event source needs no flags or
		// timers and is what we actually mean: our own pin always lands AT the
		// bottom, so it can never cancel itself; a user scrolling UP leaves the
		// bottom and cancels instantly, which is the property that matters (never
		// fight a user who scrolled); and a user scrolling DOWN to the bottom is
		// asking for the bottom, so leaving the pin alone is correct there too.
		if (!userAtBottom) {
			cancelPin?.();
			cancelPin = null;
		}
		if (userAtBottom) {
			unreadWhileScrolledUp = 0;
		}
	}

	/** day separators in the message log. Grouping + the pending-message
	 *  rule live in `$lib/chat/daySeparator` so they can be unit-tested; this
	 *  wrapper just turns the returned Date into the sitewide label. */
	function daySeparatorLabelAt(arr: readonly LocalMessage[], i: number): string | null {
		const at = daySeparatorAt(arr, i);
		return at ? formatDayMonth(at) : null;
	}

	/** False until the peer's profile has been fetched at least once.
	 *
	 *  v1.8.13 — the header used to render `@peer` + identicon while this
	 *  was in flight, then rewrite itself to the real name and avatar. Nobody trades with a
	 *  counterparty whose avatar or display name suddenly changes mid-chat:
	 *  mid-conversation identity
	 *  mutation is exactly what a swap attack looks like, and it is worse here
	 *  than on a listing because a trade is actively being negotiated.
	 *  `pending` makes the transition unknown → known instead of wrong → right. */
	let peerProfileResolved = $state(false);

	async function loadPeerProfile(): Promise<void> {
		peerProfile = await getProfileCached(peer);
		peerProfileResolved = true;
	}

	/** #4 — fetch the peer's public reputation for the header cluster. The
	 *  reputation-receipt summary carries the SAME composite `reputation_score`
	 *  the order cards show, the received-RATING count that backs the star
	 *  average, and the COMPLETED-TRADE count the 🌱 sprout keys off —
	 *  the same rule the order cards use since v1.5.5.
	 *  Best-effort + silent on failure — the cluster is a nice-to-have, never a
	 *  blocker for the conversation.
	 *
	 *  this previously read `isNewTrader: count_total < 4`, which was
	 *  wrong twice over, on the surface where it matters most (the chat header
	 *  is where you size up a stranger before handing them money):
	 *
	 *    1. `count_total` counts RATINGS, so the sprout meant "<4 reviews" here
	 *       while the order card next to it meant "<4 trades".
	 *    2. Worse, `count_total` is the receipt's deliberately UNFILTERED total
	 *       — it includes the rows the indexer threw out as suspicious_
	 *       reciprocity / related_accounts / one_way_pile_on / review_
	 *       concentration fraud. So four sock-puppet reviews that contributed
	 *       NOTHING to the score still cleared the sprout, quietly retiring the
	 *       "new trader, be careful" warning for an account whose real
	 *       reputation was zero. The score stayed null; only the warning went.
	 */
	async function loadPeerReputation(): Promise<void> {
		try {
			const r = await getReputationReceipt(peer);
			if (!r.ok) return;
			// The count that backs the star average is the INCLUDED one, not the
			// receipt's raw total (which deliberately counts excluded fraud).
			const ratings = r.data.summary.count_included;
			const trades = r.data.summary.trade_count ?? 0;
			peerReputation = {
				score: r.data.summary.reputation_score ?? null,
				trades,
				ratings,
				isNewTrader: trades < 4,
				partners: r.data.summary.independent_partners ?? 0
			};
		} catch {
			peerReputation = null;
		}
	}

	/** fetch the peer's canonical posting key for the header
	 *  identity anchor. Best-effort, same-origin (indexer /keys proxy —
	 *  no browser→RPC, no dblurt). Silent on failure. */
	async function loadPeerPostingKey(): Promise<void> {
		try {
			const keys = await fetchAccountKeys(resolveOrigin(MORPHIT_INDEXER_ORIGIN), peer, fetch);
			const k = keys?.posting?.key_auths?.[0]?.[0];
			peerPostingKey = typeof k === 'string' ? k : null;
		} catch {
			peerPostingKey = null;
		}
	}

	/** same as loadPeerPostingKey but for the local user, so
	 *  the whoami above the user's own message runs shows their real
	 *  posting-key anchor. Same-origin, best-effort, silent on failure. */
	async function loadMyPostingKey(): Promise<void> {
		if (!me) return;
		try {
			const keys = await fetchAccountKeys(resolveOrigin(MORPHIT_INDEXER_ORIGIN), me, fetch);
			const k = keys?.posting?.key_auths?.[0]?.[0];
			myPostingKey = typeof k === 'string' ? k : null;
		} catch {
			myPostingKey = null;
		}
	}

	/** C-L3 follow-up: the order lookup is retried, with backoff, until whose
	 *  order this is is known. Until then the thread's money actions stay
	 *  closed (the trade state is keyed by the owner, so a payment already made
	 *  could not be seen). */
	const ORDER_LOOKUP_RETRY_MIN_MS = 2_000;
	const ORDER_LOOKUP_RETRY_MAX_MS = 60_000;
	let orderLookupDelayMs = ORDER_LOOKUP_RETRY_MIN_MS;
	let orderLookupTimer: ReturnType<typeof setTimeout> | null = null;
	let viewDestroyed = false;

	/** when opened about an order, resolve it for the header
	 *  "RE:" line with the single-order read (GET /v1/orders/:account/
	 *  :permlink). Until it resolves the RE: line is omitted and the read is
	 *  tried again. */
	async function loadOrderContext(): Promise<void> {
		if (!orderPermlink || viewDestroyed) return;
		const found = await readOrderOf(orderPermlink);
		if (viewDestroyed) return;
		if (found !== null) {
			orderRecord = found.owner === me ? withRecentInTrade(found.item) : found.item;
			orderOwner = found.owner;
			return;
		}
		orderLookupTimer = setTimeout(() => {
			orderLookupTimer = null;
			void loadOrderContext();
		}, orderLookupDelayMs);
		orderLookupDelayMs = Math.min(orderLookupDelayMs * 2, ORDER_LOOKUP_RETRY_MAX_MS);
	}

	/** The order and whose it is, or null when not found or not told. */
	async function readOrderOf(
		permlink: string
	): Promise<{ owner: string; item: OrderRecord } | null> {
		// The order may belong to EITHER party: usually the peer (we opened the
		// chat from their order), but also us (they opened the chat about OUR
		// order). The peer's book first, then our own (as orderParties and the
		// inbox): when the peer's read fails, whose it is cannot be told.
		for (const owner of [peer, me]) {
			try {
				// The order itself (a search of the owner's newest page missed
				// older live orders).
				const r = await getOrder(owner, permlink);
				if (r.ok) return { owner, item: r.data.item };
				if (r.code !== 'not_found') return null;
			} catch {
				return null;
			}
		}
		return null;
	}

	// ─── Controller lifecycle ────────────────────────────────────

	onMount(() => {
		// Build the controller with runtime deps + our state-setting
		// onChange hook. `get(liveIdentity)` reads the current store
		// value on every invocation — if the user unlocks mid-
		// conversation, subsequent sends pick up the new value.
		// Q11: pass orderPermlink so outgoing messages bypass the
		// stranger-fee gate when responding to the peer's order.
		const deps = runtimeDeps(me, peer, () => get(liveIdentity), orderPermlink ?? null);
		// Wire our own onChange over the runtimeDeps default.
		const onChange = (next: readonly LocalMessage[]) => {
			const wasAtBottom = userAtBottom;
			// Count incoming messages (not from me) among the new
			// entries added since the last snapshot. If the user is
			// scrolled up, we'll increment the unread pill.
			const prevMaxSeq = messages.reduce((m, x) => (x.localSeq > m ? x.localSeq : m), 0);
			// Messages read by scrolling back are not news (v1.21.6).
			const newIncoming = next.filter(
				(m) => m.localSeq > prevMaxSeq && m.sender !== me && m.backfilled !== true
			).length;
			messages = [...next];
			// After DOM updates, decide how to handle scroll.
			void tick().then(() => {
				if (!initialScrollDone && messages.length > 0) {
					// FIRST paint of this conversation: be at the bottom, don't
					// animate toward where the bottom used to be.
					initialScrollDone = true;
					cancelPin?.();
					cancelPin = pinToBottom(scrollEl);
					unreadWhileScrolledUp = 0;
				} else if (wasAtBottom) {
					scrollToBottom(true);
				} else if (newIncoming > 0) {
					unreadWhileScrolledUp += newIncoming;
				}
			});
		};
		const fullDeps = {
			...deps,
			onChange,
			onStreamingChange: (s: boolean) => {
				streaming = s;
			},
			onHistoryChange: (h: HistoryState) => {
				history = h;
			}
		};
		controller = createConversationController(fullDeps);
		controller.start();
		// Kick off peer profile load in parallel.
		void loadPeerProfile();
		// #4 — peer reputation cluster for the header.
		void loadPeerReputation();
		// header identity anchor + order-context "RE:" line.
		void loadPeerPostingKey();
		void loadMyPostingKey();
		void loadOrderContext();
		// Load the block list too — best-effort. Failure here
		// leaves the header showing "Block" (the optimistic
		// default); a refresh retries.
		void loadBlocks(me);
		// Fetch the Finding H layer-2 admission state for this
		// pair. Determines whether to render the composer or the
		// pay-to-message pill. Fire-and-forget; the initial UI
		// shows `unknown` which renders nothing until resolved.
		void fetchAdmission();

		// NOTE: cleanup lives in onDestroy below, NOT in
		// an onMount return.  Returning a cleanup from onMount
		// AND defining onDestroy meant controller.destroy() ran
		// twice — harmless because destroy() is idempotent, but
		// wasteful and harder to reason about.  All cleanup now
		// in one place.
	});

	/** the inbox card stayed lit green (and bordered) for a peer he
	 *  had *just* been chatting with.
	 *
	 *  The conversation was acknowledged as read exactly ONCE, on mount, from the
	 *  /chat/[peer] route. Every message exchanged afterwards — his own included —
	 *  carries a chain timestamp LATER than that ack, so the moment he returned to
	 *  the inbox `isUnread()` said yes.
	 *
	 *  Worse, the ack stored the browser's `Date.now()` while `last_message_at`
	 *  comes from the chain. Any clock skew in the wrong direction pinned the
	 *  conversation to "unread" permanently, no matter how many times he opened it.
	 *
	 *  So: acknowledge with the newest CONFIRMED message we've actually rendered,
	 *  and keep acknowledging as the conversation proceeds — not just when it
	 *  opens, but every time a message lands while the tab is visible, and once
	 *  more on the way out.
	 *
	 *  (v1.21.14 full chat audit, W-M3: this said "clock-independent", but the
	 *  ack was then raised to the device clock — readAckTimestamp took
	 *  max(newest message, now) — so on a clock running fast it silenced what
	 *  arrived after the reader left, and the route acked with the bare device
	 *  clock at load, before anything was shown. Now it IS the newest message's
	 *  chain time and nothing else, and nothing is acked before a message is
	 *  shown.) */
	function latestConfirmedAt(): Date | null {
		let newest: Date | null = null;
		for (const m of messages) {
			const at = m.createdAt;
			if (at === null) continue; // still pending: the chain hasn't stamped it
			if (newest === null || at.getTime() > newest.getTime()) newest = at;
		}
		return newest;
	}

	/** Is the newest message shown still a fast copy (no chain copy yet)? */
	function newestIsFastCopy(): boolean {
		let newest: { at: number; fast: boolean } | null = null;
		for (const m of messages) {
			if (m.createdAt === null) continue;
			const at = m.createdAt.getTime();
			if (newest === null || at > newest.at)
				newest = { at, fast: m.provisionalSinceMs !== undefined };
		}
		return newest?.fast === true;
	}

	function ackRead(): void {
		if (!peer) return;
		// v1.21.14 full chat audit, W-M3: the newest message SHOWN, and nothing
		// later — the old max(it, device clock) silenced, on a fast clock, what
		// arrived after the reader left. Nothing shown yet: nothing to ack.
		const at = readAckTimestamp(latestConfirmedAt());
		if (at === null) return;
		// ack THIS discussion. `orderPermlink` is the thread's identity;
		// `''` is the thread that cites no order, which is a real thread of its own.
		// A fast copy's chain twin lands a few seconds later than the copy's time:
		// say so, or the thread lights up again once the reader has left
		// (review C, M3; readState fastCopyAcks).
		markConversationRead(peer, orderPermlink ?? '', at, { newestIsFast: newestIsFastCopy() });
	}

	/** The on-chain read-ack (cross-device read state, and what the relay's
	 *  offline notices go by): the newest message SHOWN, never the device clock.
	 *  Needs a session that can sign (not a paired read-only one).
	 *
	 *  v1.21.17: it used to be sent ONCE per visit, when the first live answer
	 *  was in. Every message that arrived while the conversation was open was
	 *  marked read on this device only, so the relay — which sees only the chain
	 *  — sent an offline notice ("someone sent you a chat message") 10–60 min
	 *  later for messages the reader had already seen, and he opened the chat to
	 *  find nothing new. Now: the first ack as before; then, while the tab is
	 *  visible, a newer SEEN message is acked at most once every five minutes
	 *  (inside the notice's 10-minute minimum wait); and whatever is pending goes
	 *  out at once when the tab is hidden or the conversation closed. A message
	 *  that arrived while the tab was hidden is not "seen" until it is shown.
	 *
	 *  Every ack is a chain operation, paid in the account's bandwidth, so only
	 *  the PEER's messages are acked (the relay never notifies anyone of his own
	 *  messages), hiding or leaving sends one only when a peer message newer
	 *  than the last ack was seen, and opening the thread again in this tab does
	 *  not ack again what this tab already acked (chainAckMemory.ts).
	 *
	 *  Known limit: a FAST copy carries its signing time, before its block's
	 *  (seconds through the head tailer; up to about a minute for one relayed
	 *  before its block, by this instance or a peer). Leaving before its chain
	 *  copy lands acks just short of it, and that copy may still get an offline
	 *  notice. Acking further ahead would silence a NEXT message sent in that
	 *  gap, which is worse. (Unread on the reader's other devices is covered: the
	 *  indexer answers such an ack as the message's block time, v1.24.1.) */
	const CHAIN_ACK_COALESCE_MS = 5 * 60_000;
	/** Newest message time shown while the tab was visible. */
	let seenAtMs: number | null = null;
	/** Newest message time acked on chain (or being acked): what this tab
	 *  acked for this thread before, if anything. */
	let chainAckedAtMs: number | null = untrack(() => chainAckedFor(peer, orderPermlink ?? ''));
	let chainAckTimer: ReturnType<typeof setTimeout> | null = null;
	/** When an ack was last broadcast (device clock), failed ones included: a
	 *  failed first ack must not turn every later message into a broadcast of
	 *  its own (an RPC outage would mean one attempt per message). */
	let chainAckTriedAtMs: number | null = null;

	/** The newest of the PEER's messages with a chain time. */
	function latestPeerConfirmedAt(): Date | null {
		let newest: Date | null = null;
		for (const m of messages) {
			if (m.sender === me) continue;
			const at = m.createdAt;
			if (at === null) continue;
			if (newest === null || at.getTime() > newest.getTime()) newest = at;
		}
		return newest;
	}

	function noteSeen(): void {
		if (typeof document !== 'undefined' && document.hidden) return;
		const at = readAckTimestamp(latestPeerConfirmedAt());
		if (at === null) return;
		if (seenAtMs === null || at.getTime() > seenAtMs) seenAtMs = at.getTime();
	}

	function sendChainAck(): void {
		if (chainAckTimer !== null) {
			clearTimeout(chainAckTimer);
			chainAckTimer = null;
		}
		if (seenAtMs === null || (chainAckedAtMs !== null && seenAtMs <= chainAckedAtMs)) return;
		// v1.24.10: a read receipt on the chain is optional and costs BLURT;
		// below 1 BLURT what is left is kept for messages (the read state on
		// this device is still kept).
		if (!chainReadAckAffordable(untrack(() => liquidNow))) return;
		const live = get(liveIdentity);
		if (live === null || get(isPairedReadOnly)) return;
		const previous = chainAckedAtMs;
		const at = seenAtMs;
		chainAckedAtMs = at;
		chainAckTriedAtMs = Date.now();
		const order = orderPermlink ?? '';
		const ackPeer = peer;
		void import('$blurt/ops/chatRead')
			.then((m) => m.broadcastChatRead(live, ackPeer, order, new Date(at)))
			.then(() => rememberChainAck(ackPeer, order, at))
			.catch(() => {
				// Network / node error: the local read state is right; let the next
				// seen message (or leaving) try again.
				if (chainAckedAtMs === at) chainAckedAtMs = previous;
			});
	}

	/** Ack on chain now (the first time, or on hide/leave) or within a minute. */
	function scheduleChainAck(now: boolean): void {
		if (!history.ready) return;
		if (seenAtMs === null || (chainAckedAtMs !== null && seenAtMs <= chainAckedAtMs)) return;
		const triedRecently =
			chainAckTriedAtMs !== null && Date.now() - chainAckTriedAtMs < CHAIN_ACK_COALESCE_MS;
		if (now || (chainAckedAtMs === null && !triedRecently)) {
			sendChainAck();
			return;
		}
		if (chainAckTimer === null) chainAckTimer = setTimeout(sendChainAck, CHAIN_ACK_COALESCE_MS);
	}

	$effect(() => {
		// Re-runs whenever the message list changes or the first live answer
		// lands. Acking while the tab is hidden would mark messages read that the
		// user never saw.
		void messages.length;
		void history.ready;
		if (typeof document !== 'undefined' && document.hidden) return;
		ackRead();
		untrack(() => {
			noteSeen();
			scheduleChainAck(false);
		});
	});

	onMount(() => {
		const onVisibility = (): void => {
			if (document.hidden) {
				// Leaving the tab: what was seen goes out now.
				scheduleChainAck(true);
			} else {
				// Back: what is on screen now is seen.
				ackRead();
				noteSeen();
				scheduleChainAck(false);
			}
		};
		document.addEventListener('visibilitychange', onVisibility);
		return () => document.removeEventListener('visibilitychange', onVisibility);
	});

	onDestroy(() => {
		cancelPin?.();
		cancelPin = null;
		// Leaving the conversation: everything on screen has been seen.
		ackRead();
		noteSeen();
		scheduleChainAck(true);
		controller?.destroy();
		controller = null;
		viewDestroyed = true;
		if (orderLookupTimer !== null) clearTimeout(orderLookupTimer);
		if (blockErrorTimeoutId !== null) {
			clearTimeout(blockErrorTimeoutId);
			blockErrorTimeoutId = null;
		}
	});

	const locked = $derived(!$isUnlocked);

	// ─── Derived header ──────────────────────────────────────────

	const peerLabelProps = $derived(extractLabelPropsFromProfile(peerProfile));

	/** the header "RE:" order summary, e.g. "I'm buying 500
	 *  MXN or more worth of BLURT". Built from the resolved order via the
	 *  shared orderTitleParts helper (identical phrasing to the orderbook
	 *  + order-detail pages). Empty when there's no order context (no
	 *  orderPermlink, or the order is no longer live). */
	/** show the order's CURRENT status beside the RE: line, so a trader who
	 *  opens an old conversation can see at a glance whether the thing they are
	 *  negotiating over still exists. Reuses `order_detail.status_*`, which is
	 *  already translated in all ten locales.
	 *
	 *  two upgrades so the label is LIVE:
	 *   • (Paid) is checked FIRST and outranks everything: the moment this
	 *     thread's transfer clears (trade phase → paid_verified/released/
	 *     completed) OR the order reaches the durable 'completed' status, the
	 *     header flips to "(Paid)" — the at-a-glance "who paid / did it clear"
	 *     signal the maintainer wanted beside the avatar.
	 *   • expiry is time-aware via the shared 1s clock: an order past its
	 *     deadline reads "(Expired)" even while the indexer still reports 'live'
	 *     (the indexer lags ~1min), so the label never lies about a dead order. */
	const orderStatusLabel = $derived.by(() => {
		if (!orderRecord) return '';
		// The trade with THIS peer (v1.21.14 full chat audit, W-H1), by the inbox's own rule.
		if (
			inboxOrderPaid($tradeStates, peer, {
				account: orderRecord.account,
				permlink: orderRecord.permlink,
				status: orderRecord.status ?? ''
			})
		)
			return $_('order_detail.status_paid') as string;
		if (orderRecord.status === 'live' && !isOrderLive(orderRecord, $nowMs)) {
			return $_('order_detail.status_expired') as string;
		}
		switch (orderRecord.status) {
			case 'live':
				return $_(
					orderReadsInTrade($tradeStates, peer, {
						account: orderRecord.account,
						permlink: orderRecord.permlink,
						...(orderRecord.in_trade !== undefined ? { in_trade: orderRecord.in_trade } : {})
					})
						? 'order_detail.status_in_trade'
						: 'order_detail.status_live'
				) as string;
			case 'cancelled':
				return $_('order_detail.status_cancelled') as string;
			case 'expired':
				return $_('order_detail.status_expired') as string;
			default:
				return '';
		}
	});

	/** The header's "regarding" label and the voice its title reads in, from
	 *  this reader's side: my order → "Regarding my order: I'm buying …"; the
	 *  peer's → "Regarding @peer's order: Buying …" (v1.21.16). */
	const orderHeading = $derived(chatOrderHeading(orderIsMine, orderOwner ?? peer));

	/** The order's title as the reader should see it (see orderHeading), in the
	 *  header and at the head of this order's messages in the exported PDF. The
	 *  poster's own first-person sentence is no longer shown to the other party
	 *  anywhere in the chat (v1.21.16). */
	const orderSummaryForReader = $derived.by(() => {
		if (!orderRecord) return '';
		const parts = orderTitleParts(
			{
				side: orderRecord.side,
				asset: orderRecord.asset,
				fiat_currency: orderRecord.fiat_currency,
				amount_min: orderRecord.amount_min,
				amount_max: orderRecord.amount_max,
				accepted_assets: orderRecord.accepted_assets,
				payment_methods: orderRecord.payment_methods
			},
			undefined,
			orderRecord.specific_barter_title || ($_('order_title.goods_services') as string),
			{ locale: currentLang, voice: orderHeading.voice }
		);
		return $_(parts.key, { values: parts.values }) as string;
	});

	// ─── crypto-payment direction ────────────
	//
	// The chat's button gating is expressed from the PEER's side: peer BUYS the
	// asset ⇒ the peer receives the crypto and I send it (I'm the crypto-SENDER,
	// I use "Pay now"); peer SELLS ⇒ the peer sends the crypto and I receive it
	// (I'm the crypto-RECEIVER, I share a receiving address). An order's raw
	// `side` is the POSTER's perspective, so we translate it to the peer's side
	// via peerCryptoSide (inside chatMoneyFlow): as-is when the order is the
	// peer's, flipped when the order is ours (orderIsMine). with
	// NO live-order context — an unsolicited chat opened from a profile's
	// Message button, or a chat whose order is no longer live (cancelled /
	// filled) — none of these money-flow controls belong on screen at all, so
	// chatMoneyFlow returns both false and every button below is hidden. The
	// physical mailing/shipment controls are gated the same way (they depend on
	// these + orderCanShip, which also needs a live order — see below).
	// Both crypto buttons come from the one tested pure helper (chatMoneyFlow):
	// no live order ⇒ both false; a live order ⇒ exactly one true.
	const cryptoButtons = $derived(chatMoneyFlow(orderRecord, orderIsMine));
	/** Their labels name the coin: "Send BLURT", "Share your XMR address"
	 *  (v1.21.16; a barter order keeps the generic ones). */
	const moneyFlowLabels = $derived(chatMoneyFlowLabels(orderRecord));
	/** The order's coin as a chat asset (lower-case), or null for a barter
	 *  order / no order. Restricts "Share your … address" to that coin. */
	const orderChatAsset = $derived(
		orderRecord && !isGoodsAsset(orderRecord.asset) ? chatAssetFromTicker(orderRecord.asset) : null
	);

	// ─── crypto-for-crypto trades (v1.21.17; see $lib/chat/cryptoLegs) ───
	// An order paid in another coin ("buying BLURT with XMR or BTC") is two
	// payments: the asset receiver pays the payment coin first, and the asset
	// sender gets "Send <asset>" only once that payment is seen. Null for every
	// other order, which keeps the one-leg buttons below.
	// v1.24.19: an order cancelled when one of the two has paid already is still
	// owed: the seller must not lose his "Send", nor the buyer his step.
	const paidThenCancelled = $derived.by(
		(): boolean =>
			orderRecord?.status === 'cancelled' &&
			(threadMoney.some((f) => f.kind === 'funds_sent' && f.orderPermlink === orderPermlink) ||
				orderTalk.some(
					(m) =>
						m.sender !== (sendsBlurt(orderIsMine, orderRecord!.side) ? me : peer) &&
						/ ✓$/.test(m.text)
				))
	);
	const legPlan = $derived(
		twoLegPlan(
			paidThenCancelled && orderRecord ? { ...orderRecord, status: 'live' } : orderRecord,
			orderIsMine
		)
	);

	/** The thread's money messages (addresses, receipts), reduced to what the
	 *  legs need. Only for a two-leg trade; a refused or unproved sender's
	 *  message counts for nothing, as it moves nothing in ChatMessage either. */
	type MoneyFact = ThreadFact & {
		address?: string;
		amount?: string;
		memo?: string;
		network?: string;
		txKey?: string;
		/** A BLURT receipt's block (v1.23.2: checked from it within seconds). */
		block?: number;
		/** When the message was sent (ms; NaN when unknown). */
		at: number;
		/** The message's localSeq, and whether it did not post (paidCards.ts). */
		seq: number;
		failed: boolean;
	};
	const threadMoney = $derived.by((): MoneyFact[] => {
		const out: MoneyFact[] = [];
		for (const m of messages) {
			if (m.decryptFailed || m.senderUnverified === true) continue;
			const d = decodePayload(m.text);
			if (d.kind !== 'address' && d.kind !== 'funds_sent') continue;
			const mine = m.sender === me;
			// A message that failed to post told the peer nothing — except my own
			// receipt: the money it records has left, so it still counts, or
			// "Send" would come back (legLedger.ts).
			// v1.24.2: one waiting on the network goes out by itself — still sending.
			if (m.state === 'failed' && !waitingToSend(m) && !(mine && d.kind === 'funds_sent')) continue;
			const order = d.payload.orderPermlink ?? m.orderPermlink ?? null;
			const at = m.createdAt ? m.createdAt.getTime() : NaN;
			const seq = m.localSeq;
			const failed = m.state === 'failed' && !waitingToSend(m);
			if (d.kind === 'address') {
				out.push({
					seq,
					failed,
					kind: 'address',
					mine,
					method: d.payload.method,
					orderPermlink: order,
					address: d.payload.address,
					at,
					...(d.payload.amount !== undefined ? { amount: d.payload.amount } : {}),
					...(d.payload.memo !== undefined ? { memo: d.payload.memo } : {}),
					...(d.payload.network !== undefined ? { network: d.payload.network } : {})
				});
			} else {
				out.push({
					seq,
					failed,
					kind: 'funds_sent',
					mine,
					method: d.payload.method,
					orderPermlink: order,
					txid: d.payload.txid,
					at,
					...(d.payload.txKey !== undefined ? { txKey: d.payload.txKey } : {}),
					...(d.payload.block !== undefined ? { block: d.payload.block } : {})
				});
			}
		}
		return out;
	});

	/** The peer's address cards my receipt answers: "Sent", not "Mark as sent". */
	const paidCards = $derived(paidAddressCards(threadMoney));

	/** …for a two-leg trade. */
	const moneyFacts = $derived(legPlan === null ? [] : threadMoney);

	/** The payment leg's receipt (the asset receiver's), newest, and the
	 *  address it was paid to: the asset sender's newest address of that coin
	 *  shared BEFORE the receipt (one shared later cannot be what was paid —
	 *  and must not lend an old receipt a new address). `reused`: the same
	 *  txid was already cited by an earlier receipt in this thread. */
	const legPayment = $derived.by(() => {
		if (legPlan === null || !orderPermlink) return null;
		const plan = legPlan;
		const about = (f: MoneyFact): boolean =>
			f.orderPermlink === null || f.orderPermlink === orderPermlink;
		let receiptAt = -1;
		for (let i = moneyFacts.length - 1; i >= 0; i--) {
			const f = moneyFacts[i]!;
			if (
				f.kind === 'funds_sent' &&
				about(f) &&
				plan.paymentCoins.includes(f.method) &&
				f.mine !== plan.iSendAsset
			) {
				receiptAt = i;
				break;
			}
		}
		if (receiptAt < 0) return null;
		const receipt = moneyFacts[receiptAt]!;
		if (receipt.kind !== 'funds_sent') return null;
		let to: MoneyFact | null = null;
		for (let i = receiptAt - 1; i >= 0; i--) {
			const f = moneyFacts[i]!;
			if (
				f.kind === 'address' &&
				about(f) &&
				f.method === receipt.method &&
				f.mine === plan.iSendAsset
			) {
				to = f;
				break;
			}
		}
		// When that address was FIRST shared: re-posting the same address later
		// must not make a payment made after the first share look older than it.
		let sharedAt = to?.at ?? NaN;
		if (to !== null) {
			for (let i = 0; i < receiptAt; i++) {
				const f = moneyFacts[i]!;
				if (
					f.kind === 'address' &&
					about(f) &&
					f.mine === plan.iSendAsset &&
					f.method === to.method &&
					f.address === to.address &&
					Number.isFinite(f.at)
				) {
					sharedAt = Math.min(Number.isFinite(sharedAt) ? sharedAt : Infinity, f.at);
				}
			}
		}
		// The same txid cited earlier for ANOTHER order is not a new payment.
		// Recorded again for this order (a Monero key added or corrected, a
		// receipt sent twice) it is the same payment, checked as such.
		const reused = moneyFacts
			.slice(0, receiptAt)
			.some(
				(f) =>
					f.kind === 'funds_sent' &&
					f.txid.toLowerCase() === receipt.txid.toLowerCase() &&
					f.orderPermlink !== null &&
					f.orderPermlink !== orderPermlink
			);
		return { receipt, to, reused, sharedAt };
	});

	/** What to ask the instance about (BTC/XMR paid to a shared address;
	 *  v1.24.0: HIVE/STEEM paid to a shared account). */
	const legCheckInput = $derived.by((): PaymentCheckInput | null => {
		const p = legPayment;
		// A txid already cited for another order is not checked as this one's:
		// its receipt card must not show it arriving (L5).
		if (p === null || p.reused || p.to === null || p.to.address === undefined) return null;
		const asset = p.receipt.method;
		if (!isCheckedPaymentAsset(asset) || p.receipt.kind !== 'funds_sent') return null;
		return {
			asset,
			txid: p.receipt.txid,
			address: p.to.address,
			...(p.receipt.txKey !== undefined ? { txKey: p.receipt.txKey } : {}),
			// v1.24.0: a HIVE / STEEM ask's memo, which ties the payment to it.
			...(p.to.memo !== undefined && asset !== 'btc' && asset !== 'xmr' ? { memo: p.to.memo } : {}),
			...(p.to.amount !== undefined ? { asked: p.to.amount } : {}),
			...(Number.isFinite(p.sharedAt) ? { sharedAtMs: p.sharedAt } : {})
		};
	});
	/** Its live check, shared with the receipt card. Resubscribed only when the
	 *  payment itself changes, not on every message. */
	let legCheck = $state<PaymentCheckState | null>(null);
	const legCheckKey = $derived(
		legCheckInput === null
			? ''
			: [
					legCheckInput.asset,
					legCheckInput.txid,
					legCheckInput.address,
					legCheckInput.txKey ?? '',
					legCheckInput.memo ?? '',
					legCheckInput.asked ?? '',
					legCheckInput.sharedAtMs ?? ''
				].join('\u0000')
	);
	$effect(() => {
		if (legCheckKey === '') {
			legCheck = null;
			return;
		}
		const input = untrack(() => legCheckInput);
		if (input === null) return;
		return watchPaymentCheck(input).subscribe((st) => {
			legCheck = st;
		});
	});

	/** The payment leg's verdict for the buttons: the live check for
	 *  BTC/XMR/HIVE/STEEM;
	 *  the chain verification of a BLURT receipt (tradeStatus, blurtVerify);
	 *  "no address" for a BTC/XMR/HIVE/STEEM payment with no address of that coin shared
	 *  before it; "not confirmed here" for a coin without a check. A txid
	 *  already cited by an earlier receipt is not a new payment. */
	const legVerdict = $derived.by((): PaymentCheckVerdict | null => {
		const p = legPayment;
		if (p === null) return null;
		if (p.reused) return 'reused';
		// No address of its coin shared before it, whatever the coin: it cannot
		// be this trade's payment (and he was never asked to be paid in it).
		if (p.to === null) return 'no_address';
		if (legCheckInput !== null) return legCheck === null ? 'checking' : verdictOf(legCheck);
		if (isCheckedPaymentAsset(p.receipt.method)) return 'no_address';
		if (p.receipt.method === 'blurt') {
			// Checked against the seller's own ask in this thread (blurtLegCheck),
			// not the one-leg trade record — which the other leg, a reload or a
			// second buyer on the same order would get wrong.
			if (legBlurtInput === null) return 'no_address';
			return legBlurtCheck === null ? 'checking' : blurtLegVerdict(legBlurtCheck);
		}
		return 'unverifiable';
	});

	/** The BLURT payment leg, checked against the chain: paid by the payer of
	 *  this thread to the account the seller asked for, with his amount and
	 *  memo (his own newest ask before the receipt). */
	const legBlurtInput = $derived.by((): BlurtLegInput | null => {
		const p = legPayment;
		if (p === null || p.reused || legPlan === null || p.receipt.kind !== 'funds_sent') return null;
		if (p.receipt.method !== 'blurt' || p.to === null || p.to.address === undefined) return null;
		const asked = p.to.amount !== undefined ? Number(p.to.amount) : NaN;
		return {
			txid: p.receipt.txid,
			payer: legPlan.iSendAsset ? peer : me,
			payee: p.to.address,
			...(Number.isFinite(asked) && asked > 0 ? { asked } : {}),
			memo: p.to.memo ?? '',
			...(p.receipt.block !== undefined ? { block: p.receipt.block } : {})
		};
	});
	let legBlurtCheck = $state<BlurtLegState | null>(null);
	const legBlurtKey = $derived(
		legBlurtInput === null
			? ''
			: [
					legBlurtInput.txid,
					legBlurtInput.payer,
					legBlurtInput.payee,
					legBlurtInput.asked ?? '',
					legBlurtInput.memo,
					legBlurtInput.block ?? ''
				].join('\u0000')
	);
	$effect(() => {
		if (legBlurtKey === '') {
			legBlurtCheck = null;
			return;
		}
		const input = untrack(() => legBlurtInput);
		if (input === null) return;
		return watchBlurtLeg(input).subscribe((st) => {
			legBlurtCheck = st;
		});
	});

	/** The receipt (txid) the seller said he sees in his own wallet, after
	 *  the app could not confirm it, and what the check said then. For this
	 *  visit only: he says it again next time rather than the app remembering a
	 *  promise for him. It counts only while the check still says the same:
	 *  said while the explorers could not be asked, it does not cover a payment
	 *  they later find short. */
	let walletConfirmed = $state<{
		readonly txid: string;
		readonly verdict: PaymentCheckVerdict | null;
	} | null>(null);
	/** A Bitcoin payment seen at 0 confirmations: "Send" shows, with a word
	 *  that until it confirms a Bitcoin payment can still be replaced. */
	const legUnconfirmedBtc = $derived(
		legCheckInput?.asset === 'btc' && legCheck?.phase === 'seen' && legCheck.confirmations === 0
	);
	/** The payments made from this device for this order to this peer: my
	 *  receipts, whether or not their messages ever posted (legLedger.ts). */
	const ledgerFacts = $derived.by((): ThreadFact[] =>
		!orderPermlink
			? []
			: legPaymentsFor($legLedger, orderPermlink, peer).map((e) => ({
					kind: 'funds_sent' as const,
					mine: true,
					method: e.method,
					orderPermlink: e.orderPermlink,
					txid: e.txid
				}))
	);
	/** The newest address I asked to be paid at, for this order (v1.24.19). */
	const myPaymentAsk = $derived.by((): MoneyFact | null => {
		const plan = legPlan;
		if (plan === null || !plan.iSendAsset) return null;
		return (
			[...moneyFacts]
				.reverse()
				.find(
					(f) =>
						f.kind === 'address' &&
						f.mine &&
						!f.failed &&
						plan.paymentCoins.includes(f.method) &&
						(f.orderPermlink === null || f.orderPermlink === orderPermlink)
				) ?? null
		);
	});
	const peerWroteSinceAddress = $derived.by((): boolean => {
		const since = myPaymentAsk?.at ?? NaN;
		return messages.some(
			(m) =>
				m.sender !== me &&
				m.senderUnverified !== true &&
				(m.orderPermlink == null || m.orderPermlink === orderPermlink) &&
				m.createdAt !== null &&
				m.createdAt.getTime() > since
		);
	});
	const legButtons = $derived(
		legPlan !== null && orderPermlink
			? twoLegButtons(
					legPlan,
					[...moneyFacts, ...ledgerFacts],
					orderPermlink,
					legVerdict,
					// His word counts for the payment AND the verdict it answered: a check
					// that later finds it short (or anything else) is told to him again.
					walletConfirmed !== null &&
						walletConfirmed.txid === (legPayment?.receipt.txid ?? '') &&
						walletConfirmed.verdict === legVerdict,
					peerWroteSinceAddress
				)
			: null
	);
	// ─── One step at a time (v1.24.19, $lib/chat/nextStep) ───────────
	/** "Monero", but "BLURT" and "USDT", as everyone calls them. */
	const coinName = (c: ChatAssetTicker): string =>
		['blurt', 'usdt', 'usdc', 'dai'].includes(c) ? c.toUpperCase() : getAsset(c).displayName;
	/** The seller's newest address (or ask) for the payment, in the chat. */
	const peerPaymentAsk = $derived.by((): MoneyFact | null => {
		const plan = legPlan;
		if (plan === null || plan.iSendAsset) return null;
		return (
			[...moneyFacts]
				.reverse()
				.find(
					(f) =>
						f.kind === 'address' &&
						!f.mine &&
						plan.paymentCoins.includes(f.method) &&
						(f.orderPermlink === null || f.orderPermlink === orderPermlink)
				) ?? null
		);
	});
	/** I recorded my payment, or said here that I sent it. */
	const iPaidHere = $derived.by((): boolean => {
		const plan = legPlan;
		if (plan === null || plan.iSendAsset) return false;
		if (
			[...moneyFacts, ...ledgerFacts].some(
				(f) =>
					f.kind === 'funds_sent' &&
					f.mine &&
					plan.paymentCoins.includes(f.method) &&
					(f.orderPermlink === null || f.orderPermlink === orderPermlink)
			)
		)
			return true;
		const since = messages.findIndex((m) => m.localSeq === peerPaymentAsk?.seq);
		if (since < 0) return false;
		const after = new Set(messages.slice(since + 1));
		return orderTalk.some(
			(m) => after.has(m) && m.sender === me && saidSent(m.text, plan.paymentCoins) !== null
		);
	});
	const iRecordedPayment = $derived(myTrade?.receiptFromMe === true || ledgerFacts.length > 0);
	/** The coin traded left the seller, or came to the buyer. */
	const assetMoved = $derived.by((): boolean => {
		const coin = orderChatAsset;
		if (coin === null || !orderRecord) return false;
		const iSend = sendsBlurt(orderIsMine, orderRecord.side);
		// BLURT that comes to me: the chain says so, not a receipt.
		if (coin === 'blurt' && !iSend) return blurtMoved.in > 0;
		if (coin === 'blurt' && (blurtMoved.out > 0 || sentSincePosted)) return true;
		return [...threadMoney, ...(iSend ? ledgerFacts : [])].some(
			(f) =>
				f.kind === 'funds_sent' &&
				f.mine === iSend &&
				f.method === coin &&
				f.orderPermlink === orderPermlink
		);
	});
	const tradeStep = $derived.by(() => {
		if (!twoLegTrade || !orderPermlink || !orderRecord || !feedbackChecked) return null;
		const iSend = sendsBlurt(orderIsMine, orderRecord.side);
		const named = orderRecord.completed_counterparty ?? null;
		const now = nextStep({
			iSendAsset: iSend,
			buttons: legButtons,
			addressShared: peerPaymentAsk !== null,
			paymentSaid: iPaidHere,
			assetMoved,
			// The seller's own word says nothing about whether his coin arrived.
			partnerDone: iSend
				? named === me || peerRatingOfMe !== null || peerSentReview
				: orderIsMine && named === peer,
			iRated: iRatedPeer && !resendByHand
		});
		// "All done" once, when it is: not in every old chat.
		return now?.what === 'done' && !justSubmittedFeedback ? null : now;
	});
	/** The payment coins, and the coin traded, by name. */
	const payCoinName = $derived(
		legPlan === null
			? ''
			: peerPaymentAsk !== null || myPaymentAsk !== null
				? coinName((peerPaymentAsk ?? myPaymentAsk)!.method)
				: formatDisjunction(legPlan.paymentAddressCoins.map(coinName), currentLang)
	);
	const assetName = $derived(orderChatAsset === null ? '' : coinName(orderChatAsset));
	/** "0.0051 XMR", or the coin alone when no amount was asked. */
	const askedText = $derived(
		peerPaymentAsk === null
			? ''
			: [peerPaymentAsk.amount, peerPaymentAsk.method.toUpperCase()].filter((p) => p).join(' ')
	);
	/** An address alone says it all; a memo or a network does not fit in a copy. */
	const askIsAddressOnly = $derived(
		peerPaymentAsk !== null &&
			peerPaymentAsk.memo === undefined &&
			!['usdt', 'usdc', 'dai'].includes(peerPaymentAsk.method)
	);
	/** He went to pay: asked whether he sent it when he is back, or writes. */
	let wentToPay = $state(false);
	let askSentOpen = $state(false);
	function goPay(): void {
		const ask = peerPaymentAsk;
		if (ask === null) return;
		if (askIsAddressOnly && ask.address !== undefined && navigator.clipboard) {
			const address = ask.address;
			navigator.clipboard
				.writeText(address)
				.then(() => showToast($_('chat.address.pill_copied') as string, 'success'))
				.catch(() => showAskCard());
		} else showAskCard();
		wentToPay = true;
	}
	function showAskCard(): void {
		const seq = peerPaymentAsk?.seq;
		const at = messages.findIndex((m) => m.localSeq === seq);
		if (at < 0) return;
		visibleCount = Math.max(visibleCount, messages.length - at);
		void tick().then(() =>
			document
				.querySelector(`[data-seq="${seq}"]`)
				?.scrollIntoView({ block: 'center', behavior: 'smooth' })
		);
	}
	function backFromPaying(): void {
		if (document.visibilityState === 'visible' && wentToPay && tradeStep?.what === 'pay')
			askSentOpen = true;
	}
	async function sayISent(): Promise<void> {
		const ask = peerPaymentAsk;
		askSentOpen = false;
		wentToPay = false;
		if (ask === null) return;
		// A message that does not go out stays in the chat with its own "Retry".
		await sendFromModal(
			sentMessage($_('chat.step.sent_word') as string, ask.method, ask.amount)
		).catch(() => undefined);
	}
	function addTransactionId(): void {
		const ask = peerPaymentAsk;
		if (ask === null || !isOffChainCoin(ask.method)) return;
		handleMarkSentClick({
			method: ask.method,
			...(ask.amount !== undefined ? { amount: ask.amount } : {}),
			orderPermlink,
			...(ask.network !== undefined ? { network: ask.network } : {})
		});
	}
	/** Tapped in the step card: the review form opens with it. */
	let stepStars = $state<Stars | null>(null);
	function rateWith(n: Stars): void {
		stepStars = n;
		openRateCard();
	}
	/** The BLURT to send, for the button: what I asked for is worth that much. */
	let owedBlurt = $state<number | null>(null);
	$effect(() => {
		if (tradeStep?.what !== 'send' || !payNowSendsBlurt) return;
		let gone = false;
		untrack(() => {
			void Promise.resolve(refreshPayPrefill())
				.then(() => blurtForMyAsk())
				.then((n) => {
					if (!gone) owedBlurt = n;
				})
				.catch(() => undefined);
		});
		return () => {
			gone = true;
		};
	});
	const sendLabel = $derived.by((): string => {
		const n = payNowSendsBlurt ? (coinForAgreed ?? owedBlurt ?? payPrefillAmount) : null;
		if (n === null || !(n >= 1)) return moneyFlowLabels.payNow.values?.asset ?? '';
		return `${Math.round(n).toLocaleString(currentLang)} BLURT`;
	});
	/** He vouched for a payment that is on record but was not found here. Asked
	 *  whether it arrived, and he said yes: nothing more to warn of. */
	const sendUnchecked = $derived(legButtons?.sendAssetUnchecked === true && legPayment !== null);
	const stepTitle = $derived.by((): string => {
		const v = { peer, amount: askedText };
		switch (tradeStep?.what) {
			case 'share_payment':
				return $_('chat.step.share_payment_title', { values: v }) as string;
			case 'pay':
			case 'pay_blurt':
				return $_('chat.step.pay_title', { values: v }) as string;
			case 'hold':
				return $_('chat.step.hold_title') as string;
			case 'ask_arrived':
				return $_('chat.step.arrived_title', { values: { peer, coin: payCoinName } }) as string;
			case 'share_asset':
				return $_('chat.step.share_asset_title', { values: { coin: assetName } }) as string;
			case 'send':
				return $_('chat.step.send_title', { values: { coin: assetName } }) as string;
			case 'wait_asset':
				return $_('chat.step.wait_asset_title') as string;
			case 'rate':
				return $_('chat.step.rate_title', { values: v }) as string;
			case 'done':
				return $_('chat.step.done_title') as string;
			default:
				return $_('chat.step.wait_title') as string;
		}
	});
	/** Nothing where one of the older hints says it (they stand in its place). */
	const stepText = $derived.by((): string => {
		const pay = { peer, coin: payCoinName };
		const asset = { peer, coin: assetName };
		switch (tradeStep?.what) {
			case 'share_payment':
				return legButtons?.hint === null
					? ($_('chat.step.share_payment_text', { values: pay }) as string)
					: '';
			case 'wait_address':
				return $_('chat.step.wait_address_text', { values: pay }) as string;
			case 'pay':
				return $_(askIsAddressOnly ? 'chat.step.pay_text' : 'chat.step.pay_card_text', {
					values: pay
				}) as string;
			case 'pay_blurt':
				return $_('chat.step.pay_blurt_text') as string;
			case 'wait_payment':
				return $_('chat.step.wait_payment_text', { values: pay }) as string;
			case 'send':
				return sendUnchecked ? '' : ($_('chat.step.send_text', { values: asset }) as string);
			case 'wait_asset':
				return $_('chat.step.wait_asset_text', { values: asset }) as string;
			case 'rate':
				return feedbackCardShown ? '' : ($_('chat.step.rate_text') as string);
			case 'done':
				return $_('chat.step.done_text', { values: { peer } }) as string;
			default:
				return '';
		}
	});
	/** Leaving the chat with the buyer paid and the coin not sent: asked once. */
	let leaveOpen = $state(false);
	let leaveAnswered = false;
	let leaveTo: { url: URL; delta?: number } | null = null;
	beforeNavigate((nav) => {
		if (leaveAnswered || nav.willUnload || nav.to === null || locked) return;
		if (tradeStep?.what !== 'send' || payBlurtArgs !== null || showFundsSentModal) return;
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
	/** May an address card in the thread offer "Pay now" / "Mark sent"? In a
	 *  crypto-for-crypto trade the asset sender pays only once he has been
	 *  paid (the same gate as his "Send <asset>"): an address card the other
	 *  side shared — from an older app, or crafted — must not be a way round
	 *  it. The payment side pays when he likes. */
	const cardPaymentsAllowed = $derived(
		legPlan === null
			? // An order thread whose order is not read (yet): closed, as the
				// money actions stay closed until whose order it is is known.
				!(orderPermlink !== undefined && orderRecord === null) && !isCryptoForCrypto(orderRecord)
			: !legPlan.iSendAsset || legButtons?.sendAsset === true
	);

	/** "XMR or BTC" — the payment coins that need an address, as the coin
	 *  names a button shows (upper-case tickers, the locale's "or"). */
	const legPaymentCoinsLabel = $derived(
		legPlan === null
			? ''
			: formatDisjunction(
					legPlan.paymentAddressCoins.map((c) => c.toUpperCase()),
					currentLang
				)
	);

	/** Paid only in BLURT: the seller's first step is asking for it (his
	 *  account and the amount), not "sharing an address". */
	const legAsksBlurtOnly = $derived(
		legPlan !== null &&
			legPlan.paymentAddressCoins.length === 1 &&
			legPlan.paymentAddressCoins[0] === 'blurt'
	);

	/** The coins the address window offers when a two-leg button opened it;
	 *  null when the one-leg button did (then the order's own rule applies). */
	let addressShareCoins = $state<readonly ChatAssetTicker[] | null>(null);

	/** once a payment has been SENT for this order (this
	 *  thread's trade reached 'paid' or beyond), neither the "Pay now" (sender)
	 *  nor the "Share crypto address" (receiver) button belongs on screen for
	 *  EITHER party — the money is moving and the row is spent. `address_shared`
	 *  (rank 0) is the only pre-payment phase, so any other phase means funds
	 *  were sent. Reads the reactive tradeStates map — which BOTH sides populate
	 *  (the sender on `recordFundsSent`, the receiver when the funds-sent receipt
	 *  is decoded in chatService) — so the whole row disappears the moment that
	 *  receipt lands, for sender and receiver alike. Folded into the two source
	 *  deriveds below, so the cash-by-mail "Share mailing address" / "Record
	 *  shipment" buttons that derive from them also drop (by then crypto is
	 *  settled and they're done too). */
	const paymentAlreadySent = $derived.by(() => {
		// v1.21.14 full chat audit, W-H1: the order's trade WITH THIS PEER.
		// Another inquirer's claim about the same order (or anyone's, before)
		// hid this thread's Pay now / Share address.
		const st = tradeStateWith($tradeStates, orderOwner, orderPermlink, peer);
		const moved = st !== null && st.phase !== 'address_shared';
		// The order's OWN coin: a payment for it in another coin (BLURT for his
		// XMR) must hide neither "Send XMR" nor "Share your XMR address", and a
		// later one must not bring them back.
		const coin = orderChatAsset;
		if (coin === null) return moved;
		return (
			(moved && st?.method === coin) ||
			[...threadMoney, ...ledgerFacts].some(
				(f) =>
					// This order's only: one that names no order may be from any
					// earlier trade of the two.
					f.kind === 'funds_sent' && f.method === coin && f.orderPermlink === orderPermlink
			)
		);
	});
	/** Paying with a coin on an order that also takes cash, Zelle … */
	const openLeg = $derived(
		legPlan === null && orderPermlink
			? openPaymentLeg(orderRecord, orderIsMine, [...threadMoney, ...ledgerFacts], orderPermlink)
			: null
	);

	/** Another coin was asked or paid for it instead: the older buttons do. */
	const paidInCoins = $derived(
		openLeg !== null &&
			threadMoney.some((f) => f.method !== orderChatAsset && f.orderPermlink === orderPermlink)
	);
	/** My own record, to say who usually goes first. */
	let myRecord = $state<{ trades: number; score: number | null } | null>(null);
	let myRecordAsked = false;
	$effect(() => {
		if (ways === null || !me || myRecordAsked) return;
		myRecordAsked = true;
		void Promise.resolve()
			.then(() => getReputationReceipt(me))
			.then((r) => {
				if (r?.ok)
					myRecord = {
						trades: r.data.summary.trade_count ?? 0,
						score: r.data.summary.reputation_score ?? null
					};
			})
			.catch(() => undefined);
	});
	const shorter = $derived(
		myRecord === null || peerReputation === null ? null : shorterRecord(myRecord, peerReputation)
	);
	const moneyStepNow = $derived.by(() => {
		if (ways === null || moneyFactsNow === null || !orderPermlink || !orderRecord) return null;
		if (!feedbackChecked || paidInCoins) return null;
		const named = orderRecord.completed_counterparty ?? null;
		const ours = orderIsMine ? named === peer : named === me;
		// Live, or finished by the two of us, or cancelled with something owed.
		const f = moneyFactsNow;
		const underWay =
			orderRecord.status === 'cancelled' &&
			(f.moneySaid || f.moneyIn || f.meeting?.agreed === true || (f.coinFirst && assetMoved));
		if (orderRecord.status !== undefined && orderRecord.status !== 'live' && !ours && !underWay)
			return null;
		const now = moneyStep({
			iSendAsset: iSendTheCoin,
			ways,
			facts: moneyFactsNow,
			meetChosen,
			assetAddressKnown:
				orderChatAsset === 'blurt' ||
				threadMoney.some(
					(f) =>
						f.kind === 'address' &&
						f.method === orderChatAsset &&
						f.mine !== iSendTheCoin &&
						(f.orderPermlink === null || f.orderPermlink === orderPermlink)
				),
			assetMoved: assetMoved || (orderChatAsset !== 'blurt' && paymentAlreadySent),
			// Nobody rates or names the other before he has what he paid for; the
			// buyer is told only by the chain, unless he said so himself.
			partnerDone:
				!moneyOpen &&
				(iSendTheCoin
					? named === me || peerRatingOfMe !== null || peerSentReview
					: orderIsMine && named === peer),
			iRated: iRatedPeer && !resendByHand
		});
		return now.what === 'done' && !justSubmittedFeedback ? null : now;
	});
	/** The coin that is worth the money agreed on, at the order's price. */
	const coinForAgreed = $derived.by((): number | null => {
		const n = coinForMoney(moneyFactsNow?.amount ?? null, payFiatPerUnit?.value ?? null);
		if (n === null || orderChatAsset === null) return null;
		const rounded = Number(n.toFixed(Math.min(getAsset(orderChatAsset).decimals, 8)));
		return rounded > 0 ? rounded : null;
	});
	let moneyGuide = $state<{ wrote: (text: string) => void } | null>(null);

	/** I send the crypto ⇒ show "Pay now". Only when a live order is connected
	 *  AND the peer is buying the asset. Hidden with no live order — and once the
	 *  order has been paid (paymentAlreadySent). */
	const iSendCryptoUnpaid = $derived(
		legPlan === null && cryptoButtons.payNow && !paymentAlreadySent
	);
	const showPayNowButton = $derived(iSendCryptoUnpaid && moneyStepNow === null);
	/** I receive the crypto ⇒ show "Share crypto address". Only when a live
	 *  order is connected AND the peer is selling. Hidden with no live order —
	 *  and once the order has been paid. */
	const iReceiveCryptoUnpaid = $derived(
		legPlan === null && cryptoButtons.shareAddress && !paymentAlreadySent
	);
	/** v1.23.4 (owner: "the 'Share your BTC address' button didn't disappear
	 *  immediately like it should"): also gone the moment my address card for
	 *  this order is in the chat (still sending counts; a failed one does not). */
	const myAddressSharedHere = $derived.by(() => {
		if (!orderPermlink) return false;
		const facts: SharedAddressFact[] = [];
		for (const m of messages) {
			if (m.sender !== me || m.decryptFailed || (m.state === 'failed' && !waitingToSend(m)))
				continue;
			const d = decodePayload(m.text);
			if (d.kind !== 'address') continue;
			facts.push({
				kind: 'address',
				mine: true,
				method: d.payload.method,
				orderPermlink: d.payload.orderPermlink ?? m.orderPermlink ?? null
			});
		}
		return iSharedAddress(facts, orderPermlink, orderChatAsset);
	});
	const showShareAddressButton = $derived(
		iReceiveCryptoUnpaid && !myAddressSharedHere && moneyStepNow === null
	);
	/** …and a small "Share a different address" in its place (independent
	 *  review: another accepted coin, or a typo, must still be possible). */
	const showShareAddressAgain = $derived(
		iReceiveCryptoUnpaid && myAddressSharedHere && moneyStepNow === null
	);

	// the "Share mailing address" + "Record shipment" controls
	// only matter when the trade moves a PHYSICAL thing that can be posted:
	// barter goods, precious metals, or cash-by-mail. A plain crypto↔fiat trade
	// paid in person / online / on-chain never ships anything, so those two
	// buttons stay hidden to keep the composer grandma-simple. Cash-in-person is
	// physical but face-to-face only → not shippable.
	//
	// WHICH of the two each party sees follows a hard invariant: the physical
	// thing IS the payment for the crypto. So whoever RECEIVES the crypto is the
	// one paying physically — they SHIP it ("Record shipment"); whoever SENDS
	// the crypto is receiving that physical payment — they say where to send it
	// ("Share mailing address"). This holds identically for barter, precious
	// metals, and cash-by-mail. It maps straight onto the crypto-direction
	// gating above: crypto receiver (iReceiveCryptoUnpaid) ships; crypto
	// sender (showPayNowButton) shares a mailing address.
	// A BARTER order counts too: its payment_methods are only the
	// `pay_<coin>` rails of the accepted coins, so the method check alone
	// never lit these buttons on a goods/services listing (orderRole.orderCanShip).
	const orderCanShip = $derived(orderShipsPhysicalItem(orderRecord));
	/** I RECEIVE crypto ⇒ I'm paying with the physical item ⇒ I ship it. */
	// The crypto receiver ships whether or not his address is shared yet.
	const showRecordShipmentButton = $derived(orderCanShip && iReceiveCryptoUnpaid);
	/** I SEND crypto ⇒ I'm receiving the physical payment ⇒ I share where. */
	const showShareMailingButton = $derived(orderCanShip && iSendCryptoUnpaid);

	/** the whole money-flow toolbar shows only when at least one
	 *  of its buttons would. Since every button above requires a live order,
	 *  this collapses to "a live order is connected" — an unsolicited chat
	 *  (profile Message button) or a chat whose order went non-live renders no
	 *  toolbar strip at all, rather than an empty bordered bar. */
	const showChatActionToolbar = $derived(
		showPayNowButton ||
			showShareAddressButton ||
			showShareAddressAgain ||
			showShareMailingButton ||
			showRecordShipmentButton ||
			(openLeg !== null && (openLeg.payBlurt !== null || openLeg.shareCoins !== null)) ||
			tradeStep !== null ||
			moneyStepNow !== null ||
			(legButtons !== null &&
				(legButtons.sharePaymentAddress ||
					legButtons.sendAsset ||
					legButtons.payBlurt ||
					legButtons.shareAssetAddress ||
					legButtons.shareAgain !== null ||
					legButtons.hint !== null))
	);

	/** when the composer "Pay now" (no pill context, so
	 *  `markSentArgs === null`) is opened about an order, the funds-sent / pay
	 *  modal locks its asset to the order's asset so a user cannot send the
	 *  wrong coin, and BLURT is routed to PayBlurtModal. `undefined` (free
	 *  picker) when there's no order, the asset isn't a tradable chat asset, or
	 *  a pill drove the modal.
	 *
	 *  `OrderRecord.asset` is the canonical UPPERCASE AssetTicker
	 *  ('BLURT') while ChatAssetTicker is lower-case ('blurt'); the old inline
	 *  check compared them directly and ALWAYS failed, so the lock never engaged
	 *  and every order fell back to the free coin picker. `chatAssetFromTicker`
	 *  folds the case. */
	const composerPayNowAsset = $derived(
		markSentArgs === null && orderRecord && !isGoodsAsset(orderRecord.asset)
			? (chatAssetFromTicker(orderRecord.asset) ?? undefined)
			: undefined
	);

	// for a BARTER order, the settlement modals restrict their coin
	// picker to the cryptos the seller ACCEPTS (the order's accepted_assets),
	// mapped to lower-case ChatAssetTickers. Undefined for a crypto order (no
	// restriction). This is what keeps a barter trade settling in an accepted
	// coin instead of any of the 16.
	const barterAcceptedMethods = $derived.by((): readonly ChatAssetTicker[] | undefined => {
		const o = orderRecord;
		if (!o || !isGoodsAsset(o.asset)) return undefined;
		const out: ChatAssetTicker[] = [];
		for (const t of o.accepted_assets ?? []) {
			const m = chatAssetFromTicker(t);
			if (m !== null && !out.includes(m)) out.push(m);
		}
		return out;
	});

	/** whether the toolbar's "Send …" button pays in BLURT, which the app sends
	 *  itself (PayBlurtModal) instead of recording an outside payment: a BLURT
	 *  order, or a barter order whose only accepted coin is BLURT (v1.21.16 —
	 *  that button now reads "Send BLURT", so it must send BLURT, as the
	 *  "Send BLURT" on a shared Blurt account already does). */
	const payNowSendsBlurt = $derived(
		composerPayNowAsset === 'blurt' ||
			(barterAcceptedMethods?.length === 1 && barterAcceptedMethods[0] === 'blurt')
	);

	/** The toolbar's "Send <asset>" (one-leg "Pay now", or a two-leg trade's
	 *  second step). Clears any stale pill context first. BLURT is sent by the
	 *  app itself (broadcast, no manual txid), so it goes to PayBlurtModal with
	 *  a validated in-modal amount; every other asset records an external
	 *  payment (amount + txid) via FundsSentModal, locked to the order's asset. */
	/** v1.23.2 review: true while "Send …" fetches a fresh price (at most
	 *  PAY_PREFILL_WAIT_MS): the button shows busy and a second click does
	 *  nothing. */
	let payNowPending = $state(false);
	async function startPayNow(): Promise<void> {
		if (payNowPending) return;
		markSentArgs = null;
		let owed: number | null = null;
		// v1.23.2: a fresh price and FX table first. The pre-fill counts a quote
		// as live for 10 minutes and the chat fetched one only when it opened, so
		// a seller who waited for confirmations got an empty amount (0.000).
		const refreshing = refreshPayPrefill();
		// v1.24.19: what I asked to be paid says how much BLURT is owed, also at a
		// fixed price.
		const byAsk = payNowSendsBlurt && myPaymentAsk?.kind === 'address' && !!myPaymentAsk.amount;
		if (refreshing !== null || byAsk) {
			payNowPending = true;
			try {
				if (refreshing !== null) await refreshing;
				if (byAsk) owed = await blurtForMyAsk();
			} finally {
				payNowPending = false;
			}
			// Another pay window opened meanwhile (a card's "Pay"): leave it be.
			if (payBlurtArgs !== null || showFundsSentModal) return;
		}
		if (payNowSendsBlurt) {
			// v1.23.2 review: when the other side asked for BLURT in this thread
			// (his account, amount, memo), pay exactly that — it is what both
			// screens check the transfer against. The share window now fills
			// that amount in (with its jitter), so the order's own pre-fill
			// computed here would differ from it and read as a mismatch.
			// v1.24.19: as much as I asked to be paid, or as the money they agreed on
			// is worth: also when he names another amount in his ask.
			owed ??= coinForAgreed;
			if (payPeerBlurtAsk(true, owed ?? (byAsk ? payPrefillAmount : null))) return;
			payBlurtArgs = {
				recipient: peer,
				// pre-fill the order's fiat-minimum equivalent in BLURT (0 when
				// uncomputable); the field stays editable.
				amount: owed ?? payPrefillAmount ?? 0,
				// Not the least that may be sent: the order's minimum is.
				...(owed !== null ? { suggested: true } : {}),
				memo: '',
				orderPermlink: orderPermlink ?? undefined,
				amountEditable: true,
				...(payFiatPerUnit !== null ? { fiatPerUnit: payFiatPerUnit } : {})
			};
		} else {
			showFundsSentModal = true;
		}
	}

	/** The BLURT owed for the payment I asked for (v1.24.19): that much of the
	 *  other coin, at the order's price. Null when it cannot be said, or when it
	 *  comes to the order's minimum, which is filled in anyway. The minimum was
	 *  filled in whatever had been asked: 0.97 EUR of BLURT for 1.89 EUR of
	 *  Monero. My own ask only, never what the other side says he sent. */
	async function blurtForMyAsk(): Promise<number | null> {
		const ask = myPaymentAsk;
		const n = Number(ask?.kind === 'address' ? ask.amount : NaN);
		if (ask === null || !(n > 0) || !Number.isFinite(n)) return null;
		const per = await Promise.race([
			coinValueNow(ask.method),
			new Promise<null>((r) => setTimeout(() => r(null), PAY_PREFILL_WAIT_MS))
		]);
		const min = orderRecord?.amount_min ?? null;
		if (per === null) return null;
		const worth = n * per;
		if (min !== null && Math.abs(worth - min) <= min * 0.05) return null;
		return coinAmountForFiat(worth, payFiatPerUnit?.value ?? null, 3);
	}

	/** A two-leg trade's first step when it is paid in BLURT (e.g. buying XMR
	 *  with BLURT): the asset receiver sends BLURT straight from the app. The
	 *  amount is his to enter: the order's pre-fill is for its asset. */
	/** Pay the BLURT the asset sender asked for: his newest ask in this
	 *  thread (account, amount, memo) — what his screen checks it against. */
	/** The peer's newest BLURT ask for this order in the thread — read from
	 *  the messages themselves (moneyFacts exists only for two-leg trades),
	 *  with the same rules: decrypted, from a verified sender, posted. */
	function newestPeerBlurtAsk(): {
		address: string;
		amount?: string;
		memo?: string;
	} | null {
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i]!;
			if (m.decryptFailed || m.senderUnverified === true || m.state === 'failed') continue;
			if (m.sender === me) continue;
			const d = decodePayload(m.text);
			if (d.kind !== 'address' || d.payload.method !== 'blurt') continue;
			const order = d.payload.orderPermlink ?? m.orderPermlink ?? null;
			if (order !== null && order !== orderPermlink) continue;
			return {
				address: d.payload.address,
				...(d.payload.amount !== undefined ? { amount: d.payload.amount } : {}),
				...(d.payload.memo !== undefined ? { memo: d.payload.memo } : {})
			};
		}
		return null;
	}

	function startPayBlurtLeg(): void {
		payPeerBlurtAsk(false);
	}

	/** What to pay for the order's coin, in the order's currency: what the peer
	 *  sent (his newest receipt), else what I asked for, at the order's price;
	 *  the order's minimum when that is what it comes to (the price moved a
	 *  little since) or when nothing is known. */
	function owedFiat(): number | null {
		const o = orderRecord;
		if (!o) return null;
		const min = o.amount_min !== null && o.amount_min > 0 ? o.amount_min : null;
		const per = payFiatPerUnit?.value ?? null;
		let amount: number | null = null;
		for (const m of messages) {
			if (m.decryptFailed || m.senderUnverified === true || m.state === 'failed') continue;
			const d = decodePayload(m.text);
			if (d.kind !== 'address' && d.kind !== 'funds_sent') continue;
			if (d.payload.method !== orderChatAsset || d.payload.amount === undefined) continue;
			const order = d.payload.orderPermlink ?? m.orderPermlink ?? null;
			if (order !== orderPermlink) continue;
			const mine = m.sender === me;
			if (mine !== (d.kind === 'address')) continue;
			const n = Number(d.payload.amount);
			if (Number.isFinite(n) && n > 0) amount = n;
		}
		if (amount === null || per === null) return min;
		const worth = amount * per;
		return min !== null && Math.abs(worth - min) <= min * 0.05
			? min
			: Math.round(worth * 100) / 100;
	}
	/** Pay in BLURT for a coin bought on an order that also takes other
	 *  methods. The amount is filled in from what is owed, at the live BLURT
	 *  price, and stays his to change. */
	async function startPayOpenBlurt(): Promise<void> {
		if (payNowPending || openLeg === null) return;
		if (payPeerBlurtAsk(false)) return;
		const offList = openLeg.offList;
		payNowPending = true;
		try {
			await Promise.race([
				Promise.all([refreshPayPrefill(), coinValueNow('blurt')]),
				new Promise((r) => setTimeout(r, PAY_PREFILL_WAIT_MS))
			]);
		} catch {
			/* no price: the amount stays blank */
		} finally {
			payNowPending = false;
		}
		if (payBlurtArgs !== null || showFundsSentModal) return;
		const owed = owedFiat();
		const amount =
			owed === null ? null : coinAmountForFiat(owed, blurtFiatPerUnit?.value ?? null, 3);
		markSentArgs = null;
		payBlurtArgs = {
			recipient: peer,
			amount: amount ?? 0,
			memo: '',
			orderPermlink: orderPermlink ?? undefined,
			amountEditable: true,
			suggested: true,
			...(offList ? { offList: true } : {})
		};
	}

	/** Open PayBlurtModal on the peer's newest BLURT ask for this order;
	 *  false (nothing opened) when he has not posted one. `orderIsBlurt`: the
	 *  order's own asset is BLURT, so its pre-fill and "(≈ fiat)" are BLURT's
	 *  (a two-leg BLURT leg pays for another coin: no pre-fill, no fiat).
	 *  `owed`: what I owe him by my own words. His ask counts for its amount
	 *  only when it is about that much (5%: the price moves), or he could name
	 *  a hundred times as much and my "Send 35,593 BLURT" would open on it. */
	function payPeerBlurtAsk(orderIsBlurt: boolean, owed: number | null = null): boolean {
		const ask = newestPeerBlurtAsk();
		if (ask === null) return false;
		const amount = ask.amount !== undefined ? Number(ask.amount) : NaN;
		const asked =
			Number.isFinite(amount) &&
			amount > 0 &&
			(owed === null || Math.abs(amount - owed) <= owed * 0.05);
		// For the "(≈500 INR)" beside the amount.
		void getPrice('BLURT').catch(() => {});
		markSentArgs = null;
		payBlurtArgs = {
			recipient: ask.address,
			// No amount asked: the order's own pre-fill (a BLURT order), still
			// editable.
			amount: asked ? amount : (owed ?? (orderIsBlurt ? (payPrefillAmount ?? 0) : 0)),
			...(!asked && owed !== null ? { suggested: true } : {}),
			memo: ask.memo ?? '',
			orderPermlink: orderPermlink ?? undefined,
			// v1.24.11: an asked amount is filled in but stays editable.
			amountEditable: true,
			...(asked ? { askedAmount: amount } : {}),
			...(orderIsBlurt && payFiatPerUnit !== null ? { fiatPerUnit: payFiatPerUnit } : {})
		};
		return true;
	}

	/** Open the address window for these coins (a two-leg button), or with the
	 *  order's own rule (null: the one-leg "Share your … address"). */
	function openAddressShare(coins: readonly ChatAssetTicker[] | null, requireAmount = false): void {
		addressShareCoins = coins;
		addressShareRequireAmount = requireAmount;
		showAddressShareModal = true;
	}
	/** Where to be PAID for a two-leg trade, the amount is asked for: without
	 *  it, any dust payment would pass the check (v1.21.17). */
	let addressShareRequireAmount = $state(false);

	/** v1.23.2: what the trade is worth, for filling in "Amount you ask to be
	 *  paid" — the order's amount (its minimum for a range) in its currency. */
	const addressShareOrderValue = $derived.by(
		(): { amount: number; currency: string } | undefined => {
			const o = orderRecord;
			if (!o || o.amount_min === null || !(o.amount_min > 0)) return undefined;
			return { amount: o.amount_min, currency: o.fiat_currency };
		}
	);
	/** v1.23.2: what one `coin` is worth in the order's currency right now: at
	 *  the order's own price for the order's coin (so it matches what is
	 *  traded), at the live market price for a coin it is paid in. Null when
	 *  unknown (no live price for that coin on this instance). */
	async function coinValueNow(coin: ChatAssetTicker): Promise<number | null> {
		const o = orderRecord;
		if (!o) return null;
		if (!isGoodsAsset(o.asset) && chatAssetFromTicker(o.asset) === coin) {
			const refreshing = refreshPayPrefill();
			if (refreshing !== null) await refreshing;
			return payFiatPerUnit?.value ?? null;
		}
		const symbol = coin.toUpperCase() as PricedSymbol;
		const [quote] = await Promise.all([
			getPrice(symbol).catch(() => null),
			fxTable === null
				? fetchFxRates(resolveOrigin(MORPHIT_INDEXER_ORIGIN), fetch)
						.then((res) => {
							if (res.kind === 'ok') fxTable = res.table;
						})
						.catch(() => {})
				: Promise.resolve()
		]);
		return fiatPerCoin(liveUsd(quote), fxTable, o.fiat_currency);
	}

	// ─── Pay-now amount pre-fill ──────────────────────────
	// Seed the "Pay now" modal with the crypto amount equal to the order's fiat
	// minimum, at the order's price, so a non-technical user doesn't have to do
	// the conversion by hand. A FIXED-price order resolves with no live data;
	// a market/spread order needs the FX table + the asset's live USD price,
	// fetched below ONLY for that case. computeOrderPayAmount returns null (→
	// leave the field blank) whenever it can't be derived safely — for a money
	// field, blank always beats a confidently-wrong seed.
	let fxTable = $state<FxResponse | null>(null);

	/** v1.24.11 (M4): what the trade can be worth in USD — the order's maximum
	 *  (or its minimum), in its currency, through the instance's FX table. */
	const orderUsdValue = $derived.by((): number | null => {
		const o = orderRecord;
		if (!o) return null;
		const amount = o.amount_max ?? o.amount_min;
		if (amount === null || !Number.isFinite(amount)) return null;
		return o.fiat_currency.toUpperCase() === 'USD'
			? amount
			: fiatToUsd(fxTable, amount, o.fiat_currency);
	});
	$effect(() => {
		const o = orderRecord;
		if (!o || o.fiat_currency.toUpperCase() === 'USD' || fxTable !== null) return;
		void fetchFxRates(resolveOrigin(MORPHIT_INDEXER_ORIGIN), fetch)
			.then((res) => {
				if (res.kind === 'ok' && fxTable === null) fxTable = res.table;
			})
			.catch(() => undefined);
	});

	$effect(() => {
		const o = orderRecord;
		if (!o) return;
		// barter has no crypto price (valued in fiat directly); never
		// fetch a price for a goods asset (o.asset='BARTER' isn't a PricedSymbol).
		if (isGoodsAsset(o.asset)) return;
		const pm = o.price_model as Record<string, unknown> | null;
		// Only market/spread orders need live data; fixed prices are exact.
		if (!pm || pm.kind !== 'spread') return;
		void getPrice(o.asset as PricedSymbol).catch(() => {});
		if (fxTable === null) {
			void fetchFxRates(resolveOrigin(MORPHIT_INDEXER_ORIGIN), fetch).then((res) => {
				if (res.kind === 'ok') fxTable = res.table;
			});
		}
	});

	/** v1.23.2: make the pre-fill live right now — the order asset's price
	 *  (lib/prices caches a read for a minute) and the FX table — so the
	 *  derived pre-fill below is computed from a fresh quote when a pay
	 *  window opens. Only a market/spread order needs them (null otherwise:
	 *  the window opens at once), and the window never waits more than
	 *  PAY_PREFILL_WAIT_MS for them (a slow Tor/I2P link): past it, it opens
	 *  with what is known, and an amount that cannot be said stays blank. */
	const PAY_PREFILL_WAIT_MS = 2_500;
	function refreshPayPrefill(): Promise<void> | null {
		const o = orderRecord;
		if (!o || isGoodsAsset(o.asset)) return null;
		const pm = o.price_model as Record<string, unknown> | null;
		if (!pm || pm.kind !== 'spread') return null;
		const fresh = Promise.all([
			getPrice(o.asset as PricedSymbol).catch(() => null),
			fxTable === null
				? fetchFxRates(resolveOrigin(MORPHIT_INDEXER_ORIGIN), fetch)
						.then((res) => {
							if (res.kind === 'ok') fxTable = res.table;
						})
						.catch(() => {})
				: Promise.resolve()
		]).then(() => {});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cap = new Promise<void>((res) => {
			timer = setTimeout(res, PAY_PREFILL_WAIT_MS);
		});
		return Promise.race([fresh, cap]).then(async () => {
			clearTimeout(timer);
			await tick();
		});
	}

	const payPrefill = $derived.by(() => {
		const o = orderRecord;
		if (!o) return null;
		// no crypto pay-amount to seed for a barter order.
		if (isGoodsAsset(o.asset)) return null;
		// The indexer's live price, or null (unknown → the amount stays blank).
		const marketUsd = liveUsd($priceStore[o.asset as PricedSymbol]);
		return computeOrderPayAmount(o, fxTable, marketUsd);
	});

	/** payPrefill rounded to the order asset's native decimals (capped at 8 for
	 *  a sane input) as a positive number; null when there is nothing to seed
	 *  (uncomputable price, or the composer isn't locked to a chat asset). */
	const payPrefillAmount = $derived.by((): number | null => {
		const pre = payPrefill;
		const asset = composerPayNowAsset;
		if (pre === null || !asset) return null;
		const decimals = Math.min(getAsset(asset).decimals, 8);
		const rounded = Number(pre.amount.toFixed(decimals));
		return Number.isFinite(rounded) && rounded > 0 ? rounded : null;
	});
	/** v1.23.2: one unit of the order's asset in the order's currency, at the
	 *  order's own price (the pre-fill's rate), for the "(≈11 BRL)" beside the
	 *  amount. Null when there is no pre-fill. */
	const payFiatPerUnit = $derived.by((): { value: number; currency: string } | null => {
		const pre = payPrefill;
		const o = orderRecord;
		if (pre === null || !o || o.amount_min === null || !(pre.amount > 0)) return null;
		const value = o.amount_min / pre.amount;
		return Number.isFinite(value) && value > 0 ? { value, currency: o.fiat_currency } : null;
	});
	/** What one BLURT is worth in the order's currency at the live price, for a
	 *  BLURT payment on an order for another coin. */
	const blurtFiatPerUnit = $derived.by((): { value: number; currency: string } | null => {
		const o = orderRecord;
		if (!o || o.asset === 'BLURT') return null;
		const value = fiatPerCoin(liveUsd($priceStore.BLURT), fxTable, o.fiat_currency);
		return value === null ? null : { value, currency: o.fiat_currency };
	});
	/** The order's currency when it is not USD, for the "≈ 500 INR (5.90 USD)"
	 *  beside every coin amount. */
	const orderFiat = $derived.by((): OrderFiat | null => {
		const o = orderRecord;
		if (!o || orderPermlink === undefined || o.fiat_currency.toUpperCase() === 'USD') return null;
		const perUsd = usdToFiat(fxTable, 1, o.fiat_currency);
		return perUsd !== null && Number.isFinite(perUsd) && perUsd > 0
			? { permlink: orderPermlink, currency: o.fiat_currency, perUsd }
			: null;
	});
	/** The same rate in USD, for the "≈ 9.87 USD" beside every coin amount. */
	const orderRate = $derived.by((): OrderRate | null => {
		const o = orderRecord;
		if (!o || payFiatPerUnit === null || orderPermlink === undefined) return null;
		if (isGoodsAsset(o.asset)) return null;
		const { value, currency } = payFiatPerUnit;
		const coin = chatAssetFromTicker(o.asset);
		const usd = currency.toUpperCase() === 'USD' ? value : fiatToUsd(fxTable, value, currency);
		if (coin === null || usd === null || !Number.isFinite(usd) || usd <= 0) return null;
		const kind = (o.price_model as Record<string, unknown> | null)?.kind;
		return { permlink: orderPermlink, coin, usd, fixed: kind === 'fixed' };
	});
	/** v1.24.11: where the market price behind a BLURT pre-fill came from
	 *  (the indexer's `blurt_price_source`), for "Market price from Cexius
	 *  trades" in the Pay dialog. Only when the pre-fill rides on the market
	 *  price (a spread order); undefined otherwise. */
	const payRateSource = $derived.by((): string | undefined => {
		const pre = payPrefill;
		const o = orderRecord;
		if (!o) return undefined;
		if (o.asset !== 'BLURT')
			return blurtFiatPerUnit === null ? undefined : $priceStore.BLURT?.origin;
		if (pre === null || !pre.approximate) return undefined;
		return $priceStore.BLURT?.origin;
	});
	// ─── v1.24.11: the owner's app completes the order on the chain's proof ──
	//  2026-12-21: both sides posted receipts, the coins had moved, and the
	//  order still said "Paid" because only its owner can mark it complete.
	//  When the chain proves he got what he was to get and he has done his own
	//  part (lib/trades/autoComplete.ts), his app marks it complete naming the
	//  peer, with his own key, once.
	/** The owner's own newest BLURT ask for this order (amount), or null. */
	const myBlurtAsk = $derived.by((): number | null => {
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i]!;
			if (m.sender !== me || m.decryptFailed) continue;
			const d = decodePayload(m.text);
			if (d.kind !== 'address' || d.payload.method !== 'blurt') continue;
			const order = d.payload.orderPermlink ?? m.orderPermlink ?? null;
			if (order !== null && order !== orderPermlink) continue;
			const n = d.payload.amount !== undefined ? Number(d.payload.amount) : NaN;
			return Number.isFinite(n) && n > 0 ? n : null;
		}
		return null;
	});
	const ownerReceives = $derived.by((): 'blurt' | 'other_coin' | 'fiat' => {
		const o = orderRecord;
		if (!o || isGoodsAsset(o.asset)) return 'fiat';
		if (legPlan !== null) {
			// Two-leg: he receives the payment coin when he sends the asset.
			const coin = legPlan.iSendAsset ? (legPayment?.receipt.method ?? null) : legPlan.asset;
			if (coin === null) return 'fiat';
			return coin === 'blurt' ? 'blurt' : 'other_coin';
		}
		// One-leg: the owner of a buy order receives the coin; a seller, fiat.
		if (o.side !== 'buy') return 'fiat';
		return o.asset === 'BLURT' ? 'blurt' : 'other_coin';
	});
	/** My order is completed naming nobody, and the indexer would now take this
	 *  peer's name: it is what the other side's review waits for. */
	let partnerNameable = $state(false);
	const ownerAutoComplete = $derived(
		!moneyOpen &&
			// Not before the talk is there: it may say that the coin came first.
			(ways === null || messages.length > 0 || history.ready) &&
			ownerMayAutoComplete({
				// v1.24.14: or completed with no partner named (the name is dropped
				// while the chat is too short to prove him): named once it can be.
				orderLive: orderRecord?.status === 'live' || partnerNameable,
				orderIsMine,
				ownerReceives,
				twoLeg: legPlan !== null,
				receiptFromMe: myPartDone,
				blurtIn: chainBlurt?.in ?? null,
				blurtAsked: myBlurtAsk,
				// The order minimum in BLURT, only when BLURT is the order's asset.
				blurtOrderMin:
					orderRecord?.asset === 'BLURT' && (legPlan === null || !legPlan.iSendAsset)
						? (payPrefill?.amount ?? null)
						: null,
				// The payment check is of the coin HE receives only when he sends the asset.
				legVerdict: legPlan !== null && legPlan.iSendAsset ? legVerdict : null,
				oneLegPaidInFull:
					orderRecord !== null &&
					autoCompleteCounterparty(orderRecord, myTrade ?? undefined) === peer
			})
	);
	/** Asked for at most this often: a name the indexer keeps dropping is not
	 *  sent for ever. */
	const PARTNER_NAME_TRIES = 3;
	let partnerNameTries = 0;
	const partnerMissing = $derived(
		orderIsMine && orderRecord?.status === 'completed' && orderRecord.completed_counterparty == null
	);
	async function askPartnerNameable(): Promise<void> {
		if (!partnerMissing || partnerNameable || !me || orderPermlink === undefined) return;
		if (partnerNameTries >= PARTNER_NAME_TRIES) return;
		const r = await getOrderCounterparties(me, orderPermlink, { limit: 500 });
		if (viewDestroyed || !r.ok) return;
		if (r.data.items.some((c) => c.peer === peer && c.reviewable)) {
			partnerNameTries++;
			autoCompleteSent = false;
			partnerNameable = true;
		}
	}
	$effect(() => {
		if (!partnerMissing) return;
		void messages.length; // each message may be what proves the trade
		untrack(() => void askPartnerNameable().catch(() => undefined));
		const t = setInterval(
			() => void askPartnerNameable().catch(() => undefined),
			TRADE_DONE_REFRESH_MS
		);
		return () => clearInterval(t);
	});
	let autoCompleteSent = false;
	$effect(() => {
		if (
			!ownerAutoComplete ||
			autoCompleteSent ||
			!orderPermlink ||
			!$isUnlocked ||
			$isPairedReadOnly
		)
			return;
		const live = $liveIdentity;
		if (!live) return;
		const permlink = orderPermlink;
		autoCompleteSent = true; // before the await: once
		partnerNameable = false;
		void broadcastOrderComplete(live, permlink, peer)
			.then(() => {
				if (viewDestroyed) return;
				recordComplete(permlink);
				if (orderRecord && orderRecord.permlink === permlink) {
					orderRecord = { ...orderRecord, status: 'completed', completed_counterparty: peer };
				}
				showToast($_('chat.trade_done.auto_completed', { values: { peer } }) as string, 'success');
			})
			.catch((err: unknown) => {
				console.warn('[chat] auto-complete failed', err);
				autoCompleteSent = false;
			});
	});
	// ─── v1.24.18: my order leaves the orderbook as I post my receipt ──
	//  Only its owner can sign an order off the book, and this is the one moment
	//  he is surely here ($lib/orders/inTrade.ts). When the chain proves the
	//  trade right now, it is completed instead (above), which removes it too.
	const myReceiptAt = $derived.by((): number | null => {
		if (!orderIsMine || orderPermlink === undefined) return null;
		let newest: number | null = null;
		for (const f of threadMoney) {
			if (f.kind !== 'funds_sent' || !f.mine || !Number.isFinite(f.at)) continue;
			if (f.orderPermlink !== null && f.orderPermlink !== orderPermlink) continue;
			if (newest === null || f.at > newest) newest = f.at;
		}
		// v1.24.19: or as he says so in the steps: paid, has the money, will meet.
		const o = orderRecord;
		for (const m of o === null ? [] : orderTalk) {
			if (m.sender !== me || m.createdAt === null) continue;
			const said =
				ways !== null
					? saysPartDone(m.text, o!.fiat_currency)
					: legPlan !== null &&
						!legPlan.iSendAsset &&
						saidSent(m.text, legPlan.paymentCoins) !== null;
			const at = m.createdAt.getTime();
			if (said && (newest === null || at > newest)) newest = at;
		}
		return newest;
	});
	let takingOff = false;
	$effect(() => {
		const o = orderRecord;
		// Read before any return, or a newer receipt would not run this again.
		const receiptAt = myReceiptAt;
		if (o === null || ownerAutoComplete || takingOff || !$isUnlocked || $isPairedReadOnly) return;
		if (!takesOffTheBook(o, receiptAt, Date.now())) return;
		const live = $liveIdentity;
		if (!live) return;
		takingOff = true; // before the await: once
		void (async () => {
			// The order as it stands now: this chat may have been open since before
			// he put it back, or completed it, on another device.
			const found = await readOrderOf(o.permlink);
			if (found === null || found.owner !== me) return;
			const now = withRecentInTrade(found.item);
			if (!viewDestroyed && orderRecord?.permlink === o.permlink) orderRecord = now;
			if (!takesOffTheBook(now, receiptAt, Date.now())) return;
			await broadcastOrderInTrade(live, o.permlink, true);
			recordInTrade(o.permlink, true);
			if (viewDestroyed) return;
			if (orderRecord?.permlink === o.permlink) orderRecord = withRecentInTrade(orderRecord);
			showToast($_('chat.in_trade.taken_off') as string, 'success');
		})()
			// Not sent: tried again at the next message or visit.
			.catch((err: unknown) => console.warn('[chat] taking the order off the book failed', err))
			.finally(() => (takingOff = false));
	});

	/** String form for FundsSentModal.initialAmount (empty = no seed). */
	const payPrefillStr = $derived(
		(coinForAgreed ?? payPrefillAmount) !== null ? String(coinForAgreed ?? payPrefillAmount) : ''
	);

	/** one-line caption for the modal explaining the seeded amount: the
	 *  order's fiat minimum + its crypto equivalent, with a market-price caveat
	 *  when the estimate rides on a live price. Empty unless there's a pre-fill
	 *  (composer flow only), so the pill flow shows no caption. */
	const payPrefillHint = $derived.by((): string => {
		const pre = payPrefill;
		const amt = payPrefillAmount;
		const o = orderRecord;
		// The caption speaks of the order's minimum: not when more was agreed.
		if (coinForAgreed !== null) return '';
		if (pre === null || amt === null || !o || o.amount_min === null || markSentArgs !== null) {
			return '';
		}
		return $_(pre.approximate ? 'chat.pay_prefill.hint_market' : 'chat.pay_prefill.hint', {
			values: {
				min: String(o.amount_min),
				fiat: o.fiat_currency,
				amount: String(amt),
				asset: o.asset
			}
		}) as string;
	});

	// ─── Send handler ────────────────────────────────────────────

	async function handleSend(text: string): Promise<void> {
		if (!controller) return;

		// "Done 0.0051": he may have paid (v1.24.19).
		if (tradeStep?.what === 'pay' && (wentToPay || namesAmount(text, peerPaymentAsk?.amount)))
			askSentOpen = true;
		moneyGuide?.wrote(text);
		const sending = controller.sendMessage(text);

		// The message is in the transcript at once: scroll to it now — the user
		// sending IS an expression of attention on the conversation. Not again
		// when the send ends, which may be a while on a slow network (v1.24.2):
		// a reader who scrolled up meanwhile is not yanked back down.
		await tick();
		scrollToBottom(true);
		await sending;
	}

	function handleRetry(localSeq: number): void {
		if (!controller) return;
		void controller.retryMessage(localSeq);
	}

	// ─── Empty state ─────────────────────────────────────────────

	const hasMessages = $derived(messages.length > 0);
</script>

<!--
	Outer container: a full-height flex column. The message list
	scrolls; the composer is pinned at the bottom. 100svh handles
	iOS keyboard reshaping; the flex layout avoids position: fixed.
-->
<div class="chat-conversation flex min-h-0 flex-1 flex-col">
	<!-- Header block: peer identity + block button, plus a
	     transient StatusLine for failure messages that sits
	     below the header row. -->
	<div class="flex-none border-b border-ink-200 bg-white dark:border-ink-800 dark:bg-ink-950">
		<!-- the header row wears the same dim emerald the FAQ entries use on
		     hover (`.card-hover-emerald`: `bg-emerald-50/30` /
		     `dark:bg-morphit-emerald/[0.05]`). Reusing those exact tokens rather than
		     eyeballing a new green keeps one dim-emerald in the palette, and it
		     separates the header from the sticky bar above and the transcript below. -->
		<header
			class="chat-header flex items-start justify-between gap-3 bg-emerald-50/30 px-4 py-3 dark:bg-morphit-emerald/[0.05]"
		>
			<!-- / peer identity + context. "Chatting with:"
			     lead-in, then an order-card-shaped identity cluster (avatar, name +
			     sprout, posting key + trades + reputation, RE: line), then the kebab
			     as the last item of that same row. Replaces the old 📌 banner that
			     used to sit below the header. -->
			<div class="flex min-w-0 flex-1 flex-col gap-1">
				<span class="text-xs text-ink-500 dark:text-ink-400"
					>{$_('chat.header.chatting_with')}:</span
				>

				<!-- laid out like the order cards, and for the same
				     reason: on a phone the old single-line IdentityLabel left no room
				     for the sprout / trade count / reputation, so they wrapped or were
				     squeezed against the kebab.

				     avatar │ line 1: display name + 🌱 sprout
				            │ line 2: posting key · ★ rating · trades  (TradeRepCluster)
				            │ line 3: RE: <order title>   (when there's an order)

				     The kebab is the last flex item of THIS row, so `items-start` makes
				     its top sit level with the display name — not with the "Chatting
				     with:" lead-in above it. -->
				<div class="flex items-start gap-3">
					<!-- v1.7.5 — `self-center` on the AVATAR only.
					     Requirement: the avatar is vertically centred on the 2 or 3 lines of
					     text to its right, at its current size — so the size
					     stays 48 and only the alignment moves.
					     The row keeps `items-start` because the KEBAB depends on it: it is the
					     last flex item of this same row, and its top must sit level with the
					     display name rather than drift to the middle of a 2- or 3-line block.
					     Centring the row would fix the avatar and break the kebab. `self-center`
					     overrides the alignment for this one item, which is exactly the ask —
					     and it self-adjusts between the 2-line (no order) and 3-line (RE: line)
					     cases with no measuring. -->
					<div class="flex-none self-center">
						<IdentityLabel
							account={peer}
							avatarSvg={peerLabelProps.avatarSvg}
							avatarDataUri={peerLabelProps.avatarDataUri}
							avatarSize={48}
							pending={!peerProfileResolved}
							hideHandle
						/>
					</div>

					<div class="min-w-0 flex-1">
						<!-- Line 1 — display name, then the sprout at the END of the name,
						     exactly as the order cards do it. -->
						<div class="flex items-center gap-x-2">
							<a
								href={lp(`/@${peer}`)}
								class="truncate font-bold text-ink-900 hover:text-morphit-emerald focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-white"
							>
								<!-- v1.8.13: while the profile is loading, show a
								     neutral placeholder rather than asserting `@peer`.
								     Falling back to the handle and then rewriting it to a
								     display name is the mid-conversation identity change
								     the maintainer called out — indistinguishable from a swap. -->
								{#if peerLabelProps.displayName}
									{peerLabelProps.displayName}
								{:else if peerProfileResolved}
									{`@${peer}`}
								{:else}
									<span
										class="inline-block h-4 w-28 animate-pulse rounded bg-ink-200 align-middle dark:bg-ink-800"
										aria-hidden="true"
									></span>
								{/if}
							</a>
							{#if peerReputation?.isNewTrader}
								<NewTraderChip />
							{/if}
							{#if peerReputation}
								<!-- Requirement: the reputation must NEVER wrap. On a narrow viewport line 2
								     (key · trades · rating) is the line that runs out of room, so the
								     cluster moves up here instead. `sm:hidden` / `hidden sm:inline-flex`
								     is a deterministic split — no measuring, no layout thrash, and the
								     posting key (the trust anchor) never gets truncated to make room
								     for it. The name beside it truncates, so the cluster always fits.
								
								     v1.7.5 — this was a hand-rolled `⭐ 3.42`, and being
								     hand-rolled is exactly why it was wrong in BOTH ways the maintainer reported:
								     the emoji renders GOLD (the app's star convention is the emerald ★,
								     settled in v1.5.5), and it printed the score alone — so the trade
								     count and the rating count were simply absent, on the screen where
								     you decide whether to trust a stranger with money. TradeRepCluster
								     is what the order cards already use: emerald, both counts, one
								     unbreakable chunk. -->
								<span class="sm:hidden">
									<TradeRepCluster
										tradeCount={peerReputation.trades}
										rating={peerReputation.score}
										ratingCount={peerReputation.ratings}
									/>
								</span>
							{/if}
						</div>

						<!-- Line 2 — the durable identity anchor (posting key), then the
						     two reputation signals a trader actually decides on. -->
						<!-- `flex-nowrap`: this line must never break. The key truncates (it
						     already renders truncated), the trade count and score never do. -->
						<div
							class="mt-0.5 flex min-w-0 flex-nowrap items-center gap-x-2 text-xs text-ink-500 dark:text-ink-400"
						>
							{#if peerPostingKey}
								<span class="truncate font-mono">({truncatePublicKey(peerPostingKey)})</span>
							{/if}
							{#if peerReputation}
								<!-- v1.7.5 — ONE cluster, replacing a hand-rolled trades
								     span PLUS a hand-rolled `⭐ score`. Same component as the order
								     cards, so the star is emerald rather than the gold emoji and the
								     RATING count "(34)" finally appears beside the average it backs —
								     the maintainer reported both as wrong/missing here.
								     the distinction survives inside the component: trades are
								     completed ORDERS, ratings are reviews, and fusing them would make the
								     chip lie (this line once announced "9 trades" for 9 reviews and no
								     trades). Zero trades still renders nothing.
								     `hidden sm:inline-flex`: on a phone this line is just the key, and the
								     cluster rides line 1 instead. -->
								<span class="hidden sm:inline-flex">
									<TradeRepCluster
										tradeCount={peerReputation.trades}
										rating={peerReputation.score}
										ratingCount={peerReputation.ratings}
									/>
								</span>
							{/if}
						</div>
						{#if peerReputation && peerReputation.partners > 0}
							<!-- v1.24.10 (ADR-0055 M1): one plain trust line — how many
							     different, independent people this trader has traded with.
							     v1.24.13: "3 different trading partners", with a tooltip. -->
							<div class="mt-0.5 text-xs text-ink-500 dark:text-ink-400">
								<PartnersLine
									n={peerReputation.partners}
									account={peer}
									testid="chat-peer-partners"
								/>
							</div>
						{/if}
						<!-- v1.24.11 (ADR-0055 M3): how the peer sits in YOUR circle of trust.
						     v1.24.13: in the chat, not your own good rating of them (it reads
						     like a promise about this trade); a poor one still warns. -->
						<TrustMarker account={peer} where="chat" />
					</div>

					<!-- Kebab: last item of the identity row, so its top is level with
					     the display name. LIVE now lives INSIDE this menu (see below). -->
					<div class="flex-none">
						{#if $isUnlocked}
							<!-- Overflow (kebab) menu. Single home for every peer action:
							     Chat Security / Verify peer / Block / Export, with the LIVE
							     indicator pinned above them. the standalone Block
							     button was removed from the header row. -->
							<div class="relative">
								<button
									type="button"
									bind:this={overflowTriggerEl}
									class="relative rounded-xl bg-white px-2 py-1.5 text-ink-700 hover:bg-ink-100 dark:bg-ink-900 dark:text-ink-200 dark:hover:bg-ink-800"
									aria-haspopup="menu"
									aria-expanded={overflowMenuOpen}
									aria-label={$_('chat.menu.aria_open') as string}
									onclick={() => (overflowMenuOpen = !overflowMenuOpen)}
								>
									<!-- Vertical kebab: 3 dots stacked.  Inline
							     SVG to avoid an icon-component dependency. -->
									<svg
										xmlns="http://www.w3.org/2000/svg"
										width="16"
										height="16"
										viewBox="0 0 16 16"
										fill="currentColor"
										aria-hidden="true"
									>
										<circle cx="8" cy="3" r="1.5" />
										<circle cx="8" cy="8" r="1.5" />
										<circle cx="8" cy="13" r="1.5" />
									</svg>
									{#if !chatSecurityNudgeSeen}
										<!-- one-time nudge dot inviting discovery of Chat
								     Security. Cleared for good the first time the item is opened. -->
										<span
											class="absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-red-500 ring-2 ring-white dark:ring-ink-900"
											aria-hidden="true"
										></span>
									{/if}
								</button>
								{#if overflowMenuOpen}
									<div
										bind:this={overflowMenuEl}
										class="absolute right-0 top-full z-40 mt-1 min-w-[12rem] rounded-lg border border-ink-200 bg-white shadow-lg dark:border-ink-700 dark:bg-ink-900"
										role="menu"
									>
										<!-- top row of the kebab menu: the star
								     toggle pinned top-RIGHT (always present so it's always
								     reachable and always shows the current ☆/★ state), with the
								     animated LIVE readout to its LEFT when the thread is streaming.
								     Toggling the star flips it in place (the menu stays open) and
								     writes the SAME per-discussion folder the inbox reads, so
								     leaving the chatroom lands this thread under the right tab. -->
										<div class="flex items-center justify-between gap-2 px-4 py-2">
											{#if streaming}
												<span
													class="flex items-center gap-1.5 text-xs"
													aria-label={$_('chat.live') as string}
												>
													<span class="relative inline-flex h-2 w-2" aria-hidden="true">
														<span
															class="absolute inline-flex h-full w-full animate-ping rounded-full bg-morphit-emerald opacity-60"
														></span>
														<span
															class="relative inline-flex h-2 w-2 rounded-full bg-morphit-emerald"
														></span>
													</span>
													<span class="uppercase tracking-widest text-ink-500 dark:text-ink-500">
														{$_('chat.live')}
													</span>
												</span>
											{:else}
												<span></span>
											{/if}
											<button
												type="button"
												onclick={handleToggleThreadStar}
												aria-pressed={threadStarred}
												aria-label={threadStarred
													? ($_('chat.menu.unstar_aria') as string)
													: ($_('chat.menu.star_aria') as string)}
												class="flex-none rounded p-0.5 text-lg leading-none transition-colors {threadStarred
													? 'text-amber-400 hover:text-amber-500'
													: 'text-ink-300 hover:text-amber-400 dark:text-ink-600 dark:hover:text-amber-400'}"
											>
												{threadStarred ? '★' : '☆'}
											</button>
										</div>
										<!-- Hairline divider under the status/star row. -->
										<div class="border-t border-ink-200 dark:border-ink-700"></div>

										<!-- Chat Security: opt into "destroy on leave" (PFS) or
								     keep the default readable history. Opening clears the dot. -->
										<button
											type="button"
											role="menuitem"
											class="flex w-full items-center gap-1.5 px-4 py-2 text-left text-sm hover:bg-ink-100 dark:hover:bg-ink-800"
											onclick={openChatSecurity}
										>
											<span>{$_('chat.security.menu_label')}</span>
											{#if !chatSecurityNudgeSeen}
												<!-- matching one-time nudge dot at the end of the
										     item; clears together with the kebab dot the first time
										     Chat Security is opened (openChatSecurity → seen). -->
												<span class="h-2 w-2 flex-none rounded-full bg-red-500" aria-hidden="true"
												></span>
											{/if}
										</button>

										<button
											type="button"
											role="menuitem"
											class="block w-full px-4 py-2 text-left text-sm hover:bg-ink-100 dark:hover:bg-ink-800"
											onclick={openVerifyPeer}
										>
											{$_('chat.menu.verify_peer')}
										</button>

										<!-- v1.24.10: "Trade complete" — in a chat about an order, on both
								     sides, whatever this device remembers, once there can be a trade
								     and until the peer is rated (offersTradeComplete). Opens the rating card: "Complete
								     & rate" for the order's owner, "Rate" for the other side. -->
										{#if menuTradeComplete}
											<button
												type="button"
												role="menuitem"
												class="block w-full px-4 py-2 text-left text-sm font-semibold hover:bg-ink-100 dark:hover:bg-ink-800"
												data-testid="chat-menu-trade-complete"
												onclick={openRateCard}
											>
												✓ {$_('chat.menu.trade_complete')}
											</button>
										{/if}

										<!-- Block/Unblock moved here from a standalone header
								     button. Reuses the confirm modal's named block/unblock label
								     (it interpolates the peer, so it reads "Block @username"); the
								     click closes the menu and opens the existing confirm modal
								     (onToggleBlock → pendingBlockAction). Destructive (block) is
								     tinted red; unblock is neutral. Disabled while in flight. -->
										<button
											type="button"
											role="menuitem"
											class="block w-full px-4 py-2 text-left text-sm hover:bg-ink-100 disabled:cursor-wait disabled:opacity-60 dark:hover:bg-ink-800 {isPeerBlocked
												? 'text-ink-700 dark:text-ink-200'
												: 'text-red-700 dark:text-red-400'}"
											disabled={blockActionBusy}
											onclick={() => {
												closeOverflowMenu();
												onToggleBlock();
											}}
										>
											{isPeerBlocked
												? $_('chat.block.confirm.unblock.yes', { values: { peer } })
												: $_('chat.block.confirm.block.yes', { values: { peer } })}
										</button>

										<!-- export the conversation to a printable PDF (browser
								     Save-as-PDF; built client-side from decrypted messages, no deps). -->
										<button
											type="button"
											role="menuitem"
											class="block w-full px-4 py-2 text-left text-sm hover:bg-ink-100 dark:hover:bg-ink-800"
											onclick={exportChatToPdf}
										>
											{$_('chat.export.menu_label')}
										</button>
									</div>
								{/if}
							</div>
						{/if}
					</div>
				</div>

				<!-- Line 3 — RE: <order>.  v1.8.10: this used to live INSIDE the
				     text column of the identity row above, which made it share that
				     column's width with the kebab menu.  The kebab is `flex-none`, so it
				     reserved its footprint against ALL THREE lines — and the subject
				     truncated early with obvious empty space beside it, because the space
				     under the kebab was not the column's to use.  The maintainer spotted exactly
				     that ("maybe that 3-dots kebab menu is in a column that is stopping
				     the subject line short?").  As a SIBLING of the row it spans the full
				     header width, so the title gets every pixel before truncating, while
				     the kebab keeps its top level with the display name (the reason the
				     row is `items-start`).  Whole line is still the tap target; the label
				     stays put while the summary truncates; full text in the hover title. -->
				{#if orderSummaryForReader}
					<a
						href={lp(`/@${orderOwner ?? peer}/${orderPermlink}`)}
						data-testid="chat-order-ref"
						class="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-1 text-xs text-ink-500 hover:text-morphit-emerald hover:underline dark:text-ink-400 sm:flex-nowrap"
						title={`${$_(orderHeading.label.key, { values: orderHeading.label.values })} ${orderSummaryForReader}`}
					>
						<!-- v1.21.16: on a phone the title gets a line of its own under
						     "Regarding …: (Live)" (order-last, full width), so the longer
						     label does not leave it a few characters; from `sm` up all
						     three share one line, the title truncating in the middle. -->
						<!-- The label carries its own colon (French " :", Chinese "："). On a
						     phone it may wrap (a long @handle), never push the page sideways. -->
						<span class="min-w-0 break-words font-medium sm:flex-none"
							>{$_(orderHeading.label.key, { values: orderHeading.label.values })}</span
						>
						<span class="order-last w-full truncate sm:order-none sm:w-auto"
							>{orderSummaryForReader}</span
						>
						{#if orderStatusLabel}
							<!-- Status last and `flex-none`: the title truncates, the status
							     never does. A trader deciding whether to keep negotiating
							     needs "(Cancelled)" more than the tail of the title. -->
							<span class="flex-none">({orderStatusLabel})</span>
						{/if}
					</a>
				{/if}
			</div>
		</header>
		{#if blockActionError}
			<div class="px-4 pb-2">
				<StatusLine kind="error">{blockActionError}</StatusLine>
			</div>
		{/if}
	</div>

	{#if orderPermlink && showTradeDoneLine}
		<!-- v1.24.10: the other side finished first. v1.24.11: or the chain shows
		     the BLURT moved; pinned under the header (not at the very bottom,
		     where it was missed), with a bold border. -->
		<section
			class="mx-2 mt-2 flex flex-none flex-col gap-2 rounded-xl border-2 border-morphit-emerald bg-white p-3 dark:bg-ink-900"
			aria-label={$_('chat.trade_done.title') as string}
			data-testid="chat-trade-done"
		>
			{#if tradeDone.kind === 'peer_finished'}
				<p class="flex items-center gap-1.5 text-sm font-bold text-morphit-emerald">
					<span aria-hidden="true">✓</span>{$_('chat.trade_done.title')}
				</p>
				<p class="text-sm text-ink-800 dark:text-ink-100">
					{#if tradeDone.completed && tradeDone.rating !== null}
						{$_('chat.trade_done.peer_completed_and_rated', { values: { peer } })}
					{:else if tradeDone.completed}
						{$_('chat.trade_done.peer_completed', { values: { peer } })}
					{:else}
						{$_('chat.trade_done.peer_rated', { values: { peer } })}
					{/if}
					{#if tradeDone.rating !== null}
						<span
							role="img"
							class="tracking-wider text-amber-400"
							aria-label={$_('chat.trade_done.stars_aria', {
								values: { n: tradeDone.rating }
							}) as string}>{starGlyphs(tradeDone.rating)}</span
						>
					{/if}
				</p>
				<p class="text-xs text-ink-600 dark:text-ink-300">
					{$_('chat.trade_done.your_turn', { values: { peer } })}
				</p>
				<button
					type="button"
					class="min-h-11 rounded-lg bg-[var(--morphit-btn-face)] px-4 py-2 text-sm font-bold text-morphit-btn-text hover:brightness-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald"
					data-testid="chat-trade-done-rate"
					onclick={openRateCard}
				>
					{$_('chat.trade_done.rate_cta', { values: { peer } })}
				</button>
			{:else if tradeDone.kind === 'blurt_arrived' || tradeDone.kind === 'blurt_sent'}
				<p class="flex items-center gap-1.5 text-sm font-bold text-morphit-emerald">
					<span aria-hidden="true">✓</span>{$_('chat.trade_done.on_chain_title')}
				</p>
				<p class="text-sm text-ink-800 dark:text-ink-100" data-testid="chat-trade-done-chain">
					{#if tradeDone.kind === 'blurt_arrived'}
						{$_('chat.trade_done.blurt_arrived', {
							values: { peer, amount: formatBlurtAmount(tradeDone.amount) }
						})}
					{:else}
						{$_('chat.trade_done.blurt_sent', {
							values: { peer, amount: formatBlurtAmount(tradeDone.amount) }
						})}
					{/if}
					<UsdValue
						coin="blurt"
						amount={tradeDone.amount}
						rate={rateFor(orderRate, 'blurt', orderPermlink)}
						fiat={fiatFor(orderFiat, orderPermlink)}
						class="whitespace-nowrap"
					/>
				</p>
				<p class="text-xs text-ink-600 dark:text-ink-300">
					{tradeDone.kind === 'blurt_arrived'
						? $_('chat.trade_done.blurt_arrived_ask', { values: { peer } })
						: $_('chat.trade_done.blurt_sent_ask', { values: { peer } })}
				</p>
				{#if !canLeaveFeedback}
					<button
						type="button"
						class="min-h-11 rounded-lg bg-[var(--morphit-btn-face)] px-4 py-2 text-sm font-bold text-morphit-btn-text hover:brightness-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald"
						data-testid="chat-trade-done-rate"
						onclick={openRateCard}
					>
						{$_('chat.trade_done.rate_cta', { values: { peer } })}
					</button>
				{/if}
			{:else if tradeDone.kind === 'owner_confirm'}
				<p class="text-sm text-ink-800 dark:text-ink-100">
					{$_('chat.trade_done.owner_says_done', { values: { peer } })}
					<span
						role="img"
						class="tracking-wider text-amber-400"
						aria-label={$_('chat.trade_done.stars_aria', {
							values: { n: tradeDone.rating }
						}) as string}>{starGlyphs(tradeDone.rating)}</span
					>
				</p>
				<p class="text-xs text-ink-600 dark:text-ink-300">{$_('chat.trade_done.owner_agree')}</p>
				<div class="flex gap-2">
					<button
						type="button"
						class="min-h-11 flex-[1.4] rounded-lg bg-[var(--morphit-btn-face)] px-3 py-2 text-sm font-bold text-morphit-btn-text hover:brightness-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald"
						data-testid="chat-trade-done-yes"
						onclick={openRateCard}
					>
						{$_('chat.trade_done.yes_complete')}
					</button>
					<button
						type="button"
						class="min-h-11 flex-1 rounded-lg border border-ink-300 px-3 py-2 text-sm font-bold text-ink-800 hover:bg-ink-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:border-ink-600 dark:text-ink-100 dark:hover:bg-ink-800"
						data-testid="chat-trade-done-not-yet"
						onclick={answerNotYet}
					>
						{$_('chat.trade_done.not_yet')}
					</button>
				</div>
			{/if}
		</section>
	{/if}

	<!-- One-time nudge to enable web-push chat notifications so the user
	     is pinged when the counterparty replies (tab closed = still
	     delivered). Self-suppressing; rides the existing push system only
	     (opaque endpoint, no PII). -->
	<!-- Not while there is something to do: that comes first (v1.24.19). -->
	{#if (tradeStep === null || !isMyTurn(tradeStep.what)) && (moneyStepNow === null || !isMyMoneyTurn(moneyStepNow.what))}
		<ChatNotificationNudge {peer} compact={tradeStep !== null || moneyStepNow !== null} />
	{/if}

	<!-- v1.21.6 — reading older messages: over the top of the list, so the
	     list itself does not move. -->
	{#if hasMessages && (history.loading || history.failed)}
		<div class="chat-older-status pointer-events-none relative z-10">
			<p
				class="absolute left-1/2 top-2 w-max max-w-[90%] -translate-x-1/2 rounded-full bg-ink-100 px-3 py-1 text-center text-xs text-ink-600 shadow dark:bg-ink-800 dark:text-ink-300"
				role="status"
			>
				{#if history.loading}
					{$_('chat.history.loading_older')}
				{:else}
					{$_('chat.history.load_failed')}
					<button
						type="button"
						class="pointer-events-auto ml-1 font-semibold text-morphit-emerald underline"
						onclick={() => void loadOlderAnchored()}>{$_('common.retry')}</button
					>
				{/if}
			</p>
		</div>
	{/if}

	<!-- Scrollable message list: the flex-grow child. -->
	<div
		class="chat-scroll flex-1 overflow-y-auto px-3 py-4"
		bind:this={scrollEl}
		onscroll={onScroll}
	>
		<!-- Item 16 phase 4 — first-time-trade helper. Lives INSIDE the
		     scroll region (not as a flex-none sibling) so on mobile a
		     touch-drag anywhere over it scrolls the conversation instead
		     of being a dead zone. Self-suppressing (only for users who
		     have never given feedback), collapsed by default. -->
		<FirstTradeHelper {orderPermlink} />
		<!-- v1.24.11 (ADR-0055 M4): the first time two people trade, a plan. -->
		{#if orderPermlink && me && $isUnlocked}
			<SafeTradeLine
				{me}
				{peer}
				{orderPermlink}
				peerTrades={peerReputation?.trades ?? null}
				peerScore={peerReputation?.score ?? null}
				orderUsd={orderUsdValue}
				guided={tradeStep !== null || moneyStepNow !== null}
			/>
		{/if}
		{#if !hasMessages}
			<div class="flex h-full items-center justify-center text-center">
				<p class="max-w-sm text-sm text-ink-500 dark:text-ink-400">
					<!-- v1.4.8: "…is loading" until we KNOW the thread is empty; since
					     v1.21.6 that is when scrolling back has reached its start
					     (history.complete), not merely when a first answer came in
					     — the newest 50 of the pair can all be another thread's. -->
					{#if history.complete}
						{$_('chat.empty_state', { values: { peer } })}
					{:else if history.failed}
						{$_('chat.history.load_failed')}
						<button
							type="button"
							class="ml-1 font-semibold text-morphit-emerald underline"
							onclick={() => void loadOlderAnchored()}>{$_('common.retry')}</button
						>
					{:else}
						{$_('chat.empty_state_loading', { values: { peer } })}
					{/if}
				</p>
			</div>
		{:else}
			<ul
				class="flex flex-col gap-2"
				role="log"
				aria-live="polite"
				aria-label={$_('chat.messages_aria') as string}
			>
				{#each visibleMessages as m, i (m.localSeq)}
					{@const daySep = daySeparatorLabelAt(visibleMessages, i)}
					{#if daySep}
						<!-- day divider: a hairline all the way across the log with
						     the date centred just above it. Deliberately quiet (11px,
						     muted, non-interactive): it's a scroll landmark for finding
						     "that day" in a long lazy-loaded history, not a UI element. -->
						<li class="chat-day-separator mt-2 select-none first:mt-0">
							<div class="text-center text-[11px] leading-none text-ink-400 dark:text-ink-500">
								<!-- the divider marks the midnight-UTC day boundary. -->
								<span class="cursor-help" title={$_('chat.day_separator_tooltip') as string}
									>{daySep}</span
								>
							</div>
							<div
								class="mt-1 h-px w-full bg-ink-200 dark:bg-ink-800"
								role="separator"
								aria-label={daySep}
							></div>
						</li>
					{/if}
					<ChatMessage
						message={m}
						{me}
						{peer}
						onRetry={handleRetry}
						onPayNow={cardPaymentsAllowed ? handlePayNowClick : undefined}
						onMarkSent={cardPaymentsAllowed ? handleMarkSentClick : undefined}
						onAddressCopied={() => {
							if (tradeStep?.what === 'pay') wentToPay = true;
						}}
						receiptSent={paidCards.has(m.localSeq)}
						onVerifyPeer={openVerifyPeerFor}
						{orderOwner}
						{orderRate}
						{orderFiat}
						paymentCheck={legCheckInput !== null && legCheck !== null
							? { txid: legCheckInput.txid, state: legCheck }
							: null}
						showWhoami={visibleMessages[i - 1]?.sender !== m.sender}
						senderAvatarSvg={m.sender === me ? myAvatarSvg : peerLabelProps.avatarSvg}
						senderAvatarDataUri={m.sender === me ? myAvatarDataUri : peerLabelProps.avatarDataUri}
						senderPending={m.sender !== me && !peerProfileResolved}
						senderPostingKey={m.sender === me ? myPostingKey : peerPostingKey}
					/>
				{/each}
			</ul>
		{/if}
		<!-- v1.5.0 — bidirectional feedback: once a trade has settled (a Payment
		     Receipt landed), either party can review the other right from the
		     chat. v1.24.11: INSIDE the message list, after the last message, so
		     the whole history and the card scroll together in one frame — as a
		     fixed panel above the composer it squeezed the history into a sliver
		     with a tiny scroll bar on a laptop screen (2026-12-21). -->
		{#if orderPermlink}
			{#if canLeaveFeedback && !(feedbackDismissed && !manualRateOpen)}
				<!-- no green border/tint on the "Mark this trade
				     complete" card; the LeaveFeedbackForm inside carries its own subtle
				     card styling, so this is just spacing now. -->
				<div class="mx-2 mb-2">
					<!-- v1.5.5 — completeOwnedOrder: this panel is headed "Mark this
					     trade complete", so when the cited order is OURS, submitting
					     must actually mark it complete (naming the peer as the
					     counterparty so both sides get trade credit). Gated on
					     orderIsMine because a chat may equally be about the PEER's
					     order — completing is owner-only, and in that direction it's
					     the peer's job. tester3 owned the order and reviewed
					     from here, which is exactly why it sat "Live" forever. -->
					{#if resendByHand}
						<!-- v1.24.12: a box, not a small grey line. The card comes back
						     filled in with the stars and words already sent, and the owner,
						     reading past the line, took it for the old card shown again by
						     mistake ("am i just forgetting … or is this a bug"). -->
						<p
							class="mx-2 mb-2 rounded-lg border border-amber-500/40 bg-amber-50 px-3 py-2 text-sm font-semibold text-ink-800 dark:bg-amber-950/30 dark:text-ink-100"
							role="status"
							data-testid="chat-review-resend"
						>
							{$_('chat.feedback.resend_now', { values: { peer } })}
						</p>
					{/if}
					<!-- The completion goes along unless it would change nothing: the
					     order already completed naming this peer. An order completed
					     with no partner named still gets this peer named (the indexer
					     lets the owner fill it in), which is both the partner's trade
					     credit and, from 1 November, what proves the trade. -->
					{#if blurtStillOwed}
						<div
							class="mx-2 rounded-lg border border-amber-500/40 bg-amber-50 px-3 py-3 text-sm text-ink-800 dark:bg-amber-950/30 dark:text-ink-100"
							role="status"
							data-testid="chat-blurt-owed"
						>
							<p class="font-semibold">{$_('chat.trade_done.blurt_owed', { values: { peer } })}</p>
							<p class="mt-1">{$_('chat.trade_done.blurt_owed_ask', { values: { peer } })}</p>
							<div class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
								<BusyButton size="sm" onclick={startPayNow} busy={payNowPending}>
									{$_('chat.funds_sent.button_asset', { values: { asset: 'BLURT' } })}
								</BusyButton>
							</div>
						</div>
					{:else}
						<LeaveFeedbackForm
							{orderPermlink}
							prefillSubject={peer}
							lockSubject={true}
							completeOwnedOrder={orderIsMine &&
								!(
									orderRecord?.status === 'completed' && orderRecord.completed_counterparty != null
								)}
							resend={reviewResend}
							pickedStars={stepStars ?? (rate ? rateStars : null)}
							onSuccess={onChatFeedbackSuccess}
							onCancel={() => {
								feedbackDismissed = true;
								manualRateOpen = false;
							}}
						/>
					{/if}
				</div>
			{:else if reviewSaved}
				<!-- v1.24.14: the review is kept and the app sends it in again by
				     itself; the reviewer is told so, not that something failed. -->
				<p
					class="mx-2 mb-2 mt-2 rounded-lg border border-ink-200 px-3 py-2 text-xs text-ink-700 dark:border-ink-700 dark:text-ink-200"
					role="status"
					data-testid="chat-review-saved"
				>
					{#if mySentReview}
						<span
							role="img"
							class="me-1 tracking-wider text-amber-400"
							aria-label={$_('chat.trade_done.stars_aria', {
								values: { n: mySentReview.rating }
							}) as string}>{starGlyphs(mySentReview.rating)}</span
						>
					{/if}
					{$_('chat.feedback.saved', { values: { peer } })}
					{reviewWaitsFor}
				</p>
			{:else if reviewNotCounted}
				<p
					class="mx-2 mb-2 rounded-lg border border-amber-500/40 bg-amber-50 px-3 py-2 text-xs text-ink-700 dark:bg-amber-950/30 dark:text-ink-200"
					role="status"
					data-testid="chat-review-not-counted"
				>
					{#if refusalWhy(reviewNotCounted.reason) === 'duplicate'}
						{$_('chat.feedback.not_counted_duplicate', { values: { peer } })}
					{:else}
						{$_('chat.feedback.not_counted', { values: { peer } })}
					{/if}
				</p>
			{/if}
		{/if}
	</div>

	<!-- "N new messages ↓" pill when the user is scrolled up and new messages arrived. -->
	{#if unreadWhileScrolledUp > 0}
		<div class="chat-unread-pill pointer-events-none relative">
			<button
				type="button"
				class="pointer-events-auto absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full bg-[var(--morphit-btn-face)] px-4 py-1.5 text-sm font-semibold text-morphit-btn-text shadow-lg transition hover:brightness-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald"
				onclick={() => scrollToBottom(true)}
				aria-label={$_('chat.new_messages_pill_aria', {
					values: { n: unreadWhileScrolledUp }
				}) as string}
			>
				{$_('chat.new_messages_pill', { values: { n: unreadWhileScrolledUp } })} ↓
			</button>
		</div>
	{/if}

	{#if lowBlurt.kind === 'low' && !locked}
		<!-- v1.24.10: running low on BLURT — calm, before it runs out. -->
		<p
			class="mx-2 mb-2 flex items-start gap-2 rounded-lg border border-ink-200 bg-ink-50 px-3 py-2 text-xs text-ink-700 dark:border-ink-700 dark:bg-ink-800 dark:text-ink-200"
			role="status"
			data-testid="chat-low-blurt"
		>
			<span aria-hidden="true" class="text-morphit-emerald">ⓘ</span>
			<span>
				{#if lowBlurt.messagesLeft === 0}
					{$_('chat.low_blurt.none_left')}
				{:else}
					{$_('chat.low_blurt.left', { values: { n: lowBlurt.messagesLeft } })}
				{/if}
				{#if lowBlurt.topUpBlurt !== null}
					{$_('chat.low_blurt.topup_coming', { values: { amount: lowBlurt.topUpBlurt } })}
				{:else}
					<a class="underline" href={lp('/faq?q=where_to_buy_blurt')}
						>{$_('chat.low_blurt.get_more')}</a
					>
				{/if}
			</span>
		</p>
	{/if}

	<!-- Pinned composer. Admission state (Finding H layer 2)
	     decides whether to render the composer or a
	     pay-to-message pill.

	     Q11 exception: when the user reached this conversation
	     with an `orderPermlink` (responded to a peer's order via
	     the orderbook's "Message" CTA, or via a deep link with
	     ?order=...), the composer renders even when admission is
	     `needs_fee`.  The chat handler bypasses the stranger-fee
	     gate when an outgoing message carries a valid
	     `order_permlink` field naming a real order owned by the
	     peer.  We surface a short note so the user understands
	     they're getting free first-contact thanks to the order
	     they're responding to. -->
	{#if admissionStatus === 'unknown'}
		<!-- Brief nothing while the admission probe resolves —
		     avoids flashing a pay-pill that may flip to composer
		     on arrival. -->
		<div
			class="flex-none border-t border-ink-200 bg-white px-4 py-3 dark:border-ink-800 dark:bg-ink-950"
		></div>
	{:else if admissionStatus === 'admitted' || admissionStatus === 'error' || (admissionStatus === 'needs_fee' && orderPermlink)}
		{#if $isPairedReadOnly}
			<!-- Paired-readonly session (ADR-0022 QR-pair, Option A).
			     Chat sends, address shares, and funds-sent confirmations
			     all sign with the posting key — which lives on the
			     phone for paired sessions.  Show the WriteBlocked
			     affordance with a phone deep-link instead of the
			     composer. Chat messages open only on the phone: a paired
			     session has no posting key, so no chat key. -->
			<div
				class="flex-none border-t border-ink-200 bg-white px-4 py-3 dark:border-ink-800 dark:bg-ink-950"
			>
				<div class="mx-auto max-w-2xl">
					<WriteBlockedReadOnly variant="send_chat" {peer} orderPermlink={orderPermlink ?? null} />
				</div>
			</div>
		{:else}
			<!-- Phase F — address-share + funds-sent toolbar.  Sits
			     above the composer.  Only rendered when admitted (or
			     when the order-response bypass applies).  Locked
			     sessions hide the toolbar (it would just dispatch a
			     "please unlock" no-op modal). also hidden when
			     there's no live order to act on (showChatActionToolbar). -->
			{#if !locked && showChatActionToolbar}
				<div
					class="flex-none border-t border-ink-200 bg-emerald-50/30 px-4 py-2 dark:border-ink-800 dark:bg-morphit-emerald/[0.05]"
				>
					<!-- v1.21.16: on a phone the buttons stack, full width, at a
					     finger-sized height; from `sm` up they sit side by side.
					     Wider than the messages, so that a long list of coins still
					     leaves room for the others on the same line. -->
					<div
						class="mx-auto flex max-w-5xl flex-col items-stretch gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-center"
					>
						<!-- "Share address" shares MY crypto receiving
						     address, so it's only relevant when I'm the one RECEIVING
						     the crypto (the peer is selling the asset). Hidden when
						     I'm the sender, and hidden entirely when there's no live
						     order (unsolicited / non-live chats). -->
						<!-- v1.21.17: a crypto-for-crypto trade, one step at a time
						     ($lib/chat/cryptoLegs): the asset sender shares where to be
						     paid, then sends the asset only once that payment is seen. -->
						{#if tradeStep !== null}
							{@const what = tradeStep.what}
							<TradeStepCard
								step={tradeStep.step}
								mine={isMyTurn(what)}
								done={what === 'done'}
								title={stepTitle}
							>
								{#if stepText !== ''}<p class="text-sm text-ink-700 dark:text-ink-200">
										{stepText}
									</p>{/if}
								{#if legButtons !== null && legPlan !== null && what !== 'rate' && what !== 'done' && (legButtons.hint !== null || sendUnchecked) && legButtons.hint !== 'waiting_address'}
									<p
										class="text-sm text-ink-700 dark:text-ink-200"
										data-testid="chat-leg-hint"
										role="status"
									>
										{#if sendUnchecked}
											{$_('chat.legs.send_unchecked', { values: { peer } })}
										{:else if legButtons.hint === 'checking_payment'}
											{$_('chat.legs.checking_payment', { values: { peer } })}
										{:else if legButtons.hint === 'payment_short'}
											{$_('chat.legs.payment_short', { values: { peer } })}
										{:else if legButtons.hint === 'payment_no_address'}
											{$_('chat.legs.payment_no_address', { values: { peer } })}
										{:else if legButtons.hint === 'check_wallet'}
											{$_('chat.legs.check_wallet', { values: { peer } })}
										{:else if legButtons.hint === 'check_amount'}
											{$_('chat.legs.check_amount', { values: { peer } })}
										{:else if legButtons.hint === 'ask_arrived'}
											{$_('chat.legs.ask_arrived', { values: { asset: payCoinName } })}
										{:else if legButtons.hint === 'payment_reused'}
											{$_('chat.legs.payment_reused', { values: { peer } })}
										{:else if legButtons.hint === 'payment_old'}
											{$_('chat.legs.payment_old', { values: { peer } })}
										{:else if legButtons.hint === 'waiting_asset_address'}
											{$_('chat.legs.waiting_asset_address', {
												values: { peer, asset: legPlan.asset.toUpperCase() }
											})}
										{/if}
									</p>
								{/if}
								{#if what === 'send' && legUnconfirmedBtc}
									<p
										class="text-sm text-ink-700 dark:text-ink-200"
										data-testid="chat-leg-unconfirmed"
										role="status"
									>
										{$_('chat.legs.unconfirmed_btc')}
									</p>
								{/if}
								{#if what === 'share_payment'}
									<SparkleButton
										onclick={() => openAddressShare(legPlan?.paymentAddressCoins ?? null, true)}
										aria-label={legAsksBlurtOnly
											? ($_('chat.legs.ask_blurt_aria', { values: { peer } }) as string)
											: ($_('chat.address.share_button_aria_asset', {
													values: { asset: legPaymentCoinsLabel }
												}) as string)}
									>
										{legAsksBlurtOnly
											? $_('chat.legs.ask_blurt')
											: $_('chat.address.share_button_asset', {
													values: { asset: legPaymentCoinsLabel }
												})}
									</SparkleButton>
								{:else if what === 'share_asset'}
									<SparkleButton
										onclick={() => openAddressShare(legPlan ? [legPlan.asset] : null)}
										aria-label={$_('chat.address.share_button_aria_asset', {
											values: { asset: legPlan?.asset.toUpperCase() ?? '' }
										}) as string}
									>
										{$_('chat.address.share_button_asset', {
											values: { asset: legPlan?.asset.toUpperCase() ?? '' }
										})}
									</SparkleButton>
								{:else if what === 'pay_blurt'}
									<SparkleButton
										onclick={startPayBlurtLeg}
										aria-label={$_('chat.funds_sent.button_aria_asset', {
											values: { asset: 'BLURT' }
										}) as string}
									>
										{$_('chat.funds_sent.button_asset', { values: { asset: 'BLURT' } })}
									</SparkleButton>
								{:else if what === 'pay'}
									{#if wentToPay}
										<SparkleButton onclick={() => void sayISent()} testid="step-i-sent">
											{$_('chat.step.i_sent')}
										</SparkleButton>
										<button
											type="button"
											class="min-h-11 rounded px-2 py-1 text-xs text-ink-600 underline decoration-dotted underline-offset-2 hover:text-ink-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-300 dark:hover:text-ink-100 sm:min-h-0"
											onclick={goPay}
										>
											{askIsAddressOnly ? $_('chat.step.copy') : $_('chat.step.show_card')}
										</button>
									{:else}
										<SparkleButton onclick={goPay} testid="step-pay">
											{askIsAddressOnly ? $_('chat.step.copy') : $_('chat.step.show_card')}
										</SparkleButton>
										<button
											type="button"
											class="min-h-11 rounded px-2 py-1 text-xs text-ink-600 underline decoration-dotted underline-offset-2 hover:text-ink-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-300 dark:hover:text-ink-100 sm:min-h-0"
											data-testid="step-i-sent"
											onclick={() => void sayISent()}
										>
											{$_('chat.step.i_sent')}
										</button>
									{/if}
								{:else if what === 'ask_arrived'}
									<SparkleButton
										testid="chat-leg-wallet-confirm"
										onclick={() =>
											(walletConfirmed = {
												txid: legPayment?.receipt.txid ?? '',
												verdict: legVerdict
											})}
									>
										{legButtons?.hint === 'check_amount'
											? $_('chat.legs.amount_confirm')
											: legButtons?.hint === 'ask_arrived'
												? $_('chat.legs.arrived_yes')
												: $_('chat.legs.wallet_confirm')}
									</SparkleButton>
								{:else if what === 'send'}
									<SparkleButton
										onclick={startPayNow}
										busy={payNowPending}
										aria-label={$_(moneyFlowLabels.payNowAria.key, {
											values: { ...moneyFlowLabels.payNowAria.values, asset: sendLabel }
										}) as string}
									>
										{$_(moneyFlowLabels.payNow.key, {
											values: { ...moneyFlowLabels.payNow.values, asset: sendLabel }
										})}
									</SparkleButton>
								{:else if what === 'rate' && !feedbackCardShown}
									<StepStars onRate={rateWith} />
								{:else if what === 'wait_asset' && !iRecordedPayment && peerPaymentAsk !== null && isOffChainCoin(peerPaymentAsk.method)}
									<button
										type="button"
										class="min-h-11 rounded px-2 py-1 text-xs text-ink-600 underline decoration-dotted underline-offset-2 hover:text-ink-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-300 dark:hover:text-ink-100 sm:min-h-0"
										data-testid="step-add-txid"
										onclick={addTransactionId}
									>
										{$_('chat.step.add_txid')}
									</button>
								{/if}
								{#if legButtons !== null && legButtons.shareAssetAddress && what !== 'share_asset'}
									<button
										type="button"
										class="min-h-11 rounded px-2 py-1 text-xs text-ink-600 underline decoration-dotted underline-offset-2 hover:text-ink-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-300 dark:hover:text-ink-100 sm:min-h-0"
										onclick={() => openAddressShare(legPlan ? [legPlan.asset] : null)}
										aria-label={$_('chat.address.share_button_aria_asset', {
											values: { asset: legPlan?.asset.toUpperCase() ?? '' }
										}) as string}
									>
										{$_('chat.address.share_button_asset', {
											values: { asset: legPlan?.asset.toUpperCase() ?? '' }
										})}
									</button>
								{/if}
								{#if legButtons !== null && legButtons.shareAgain !== null && what !== 'rate' && what !== 'done'}
									<!-- v1.23.4 (independent review): his address is in the chat, so
									     the button is gone — but another of the accepted coins, or a
									     corrected address, is still one small link away. -->
									<button
										type="button"
										data-testid="share-address-again"
										class="min-h-11 rounded px-2 py-1 text-xs text-ink-600 underline decoration-dotted underline-offset-2 hover:text-ink-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-300 dark:hover:text-ink-100 sm:min-h-0"
										onclick={() =>
											legButtons?.shareAgain === 'asset'
												? openAddressShare(legPlan ? [legPlan.asset] : null)
												: openAddressShare(legPlan?.paymentAddressCoins ?? null, true)}
									>
										{$_('chat.address.share_another')}
									</button>
								{/if}
							</TradeStepCard>
						{/if}
						<!-- v1.24.19: a coin for money (bank, PayPal, cash): the same, one
						     step at a time ($lib/chat/moneyGuide). -->
						{#if moneyStepNow !== null && moneyFactsNow !== null && ways !== null && orderRecord}
							{@const what = moneyStepNow.what}
							<MoneyGuide
								bind:this={moneyGuide}
								{me}
								{peer}
								iSendAsset={iSendTheCoin}
								now={moneyStepNow}
								facts={moneyFactsNow}
								{ways}
								cash={inPerson}
								bind:meetChosen
								{shorter}
								currency={orderRecord.fiat_currency}
								min={orderRecord.amount_min}
								max={orderRecord.amount_max}
								coin={assetName}
								sendText={$_(moneyFlowLabels.payNow.key, {
									values: { ...moneyFlowLabels.payNow.values, asset: sendLabel }
								}) as string}
								sendAria={$_(moneyFlowLabels.payNowAria.key, {
									values: { ...moneyFlowLabels.payNowAria.values, asset: sendLabel }
								}) as string}
								sendBusy={payNowPending || payBlurtArgs !== null || showFundsSentModal}
								shareText={$_(moneyFlowLabels.shareAddress.key, {
									values: moneyFlowLabels.shareAddress.values
								}) as string}
								shareAria={$_(moneyFlowLabels.shareAddressAria.key, {
									values: moneyFlowLabels.shareAddressAria.values
								}) as string}
								rating={feedbackCardShown}
								post={sendFromModal}
								onSendCoin={startPayNow}
								onShareAsset={() => openAddressShare(null)}
								onRate={rateWith}
							>
								{#snippet links()}
									{#if iSendCryptoUnpaid && ['share_details', 'suggest_meet', 'wait_first', 'wait_meet', 'wait_money'].includes(what)}
										<!-- What they agreed on outside these steps: he can still send. -->
										<button
											type="button"
											data-testid="money-send-now"
											class="min-h-11 rounded px-2 py-1 text-xs text-ink-600 underline decoration-dotted underline-offset-2 hover:text-ink-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-300 dark:hover:text-ink-100 sm:min-h-0"
											onclick={startPayNow}
											disabled={payNowPending}
											aria-label={$_(moneyFlowLabels.payNowAria.key, {
												values: moneyFlowLabels.payNowAria.values
											}) as string}
										>
											{$_(moneyFlowLabels.payNow.key, { values: moneyFlowLabels.payNow.values })}
										</button>
									{:else if iReceiveCryptoUnpaid && orderChatAsset !== 'blurt' && what !== 'share_asset' && what !== 'pay_money'}
										<button
											type="button"
											data-testid={myAddressSharedHere ? 'share-address-again' : 'money-share-coin'}
											class="min-h-11 rounded px-2 py-1 text-xs text-ink-600 underline decoration-dotted underline-offset-2 hover:text-ink-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-300 dark:hover:text-ink-100 sm:min-h-0"
											onclick={() => openAddressShare(null)}
											aria-label={myAddressSharedHere
												? undefined
												: ($_(moneyFlowLabels.shareAddressAria.key, {
														values: moneyFlowLabels.shareAddressAria.values
													}) as string)}
										>
											{myAddressSharedHere
												? $_('chat.address.share_another')
												: $_(moneyFlowLabels.shareAddress.key, {
														values: moneyFlowLabels.shareAddress.values
													})}
										</button>
									{/if}
								{/snippet}
							</MoneyGuide>
						{/if}
						{#if showShareAddressButton}
							<button
								type="button"
								class="min-h-11 w-full rounded-lg border border-morphit-teal/40 px-4 py-2 text-sm font-semibold text-morphit-teal transition-colors hover:border-morphit-teal hover:bg-morphit-teal/5 dark:border-morphit-emerald/40 dark:text-morphit-emerald dark:hover:bg-morphit-emerald/10 sm:min-h-0 sm:w-auto sm:px-3 sm:py-1.5 sm:text-xs"
								onclick={() => openAddressShare(null)}
								aria-label={$_(moneyFlowLabels.shareAddressAria.key, {
									values: moneyFlowLabels.shareAddressAria.values
								}) as string}
							>
								{$_(moneyFlowLabels.shareAddress.key, {
									values: moneyFlowLabels.shareAddress.values
								})}
							</button>
						{/if}
						{#if openLeg?.payBlurt === 'button'}
							<button
								type="button"
								data-testid="pay-in-blurt"
								class="min-h-11 w-full rounded-lg border border-morphit-teal/40 px-4 py-2 text-sm font-semibold text-morphit-teal transition-colors hover:border-morphit-teal hover:bg-morphit-teal/5 dark:border-morphit-emerald/40 dark:text-morphit-emerald dark:hover:bg-morphit-emerald/10 sm:min-h-0 sm:w-auto sm:px-3 sm:py-1.5 sm:text-xs"
								onclick={startPayOpenBlurt}
								disabled={payNowPending}
								aria-busy={payNowPending}
							>
								{$_('chat.legs.pay_in_blurt', { values: { peer } })}
							</button>
						{:else if openLeg?.payBlurt === 'link'}
							<button
								type="button"
								data-testid="pay-in-blurt-link"
								class="min-h-11 rounded px-2 py-1 text-xs text-ink-600 underline decoration-dotted underline-offset-2 hover:text-ink-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-300 dark:hover:text-ink-100 sm:min-h-0"
								onclick={startPayOpenBlurt}
								disabled={payNowPending}
								aria-busy={payNowPending}
							>
								{$_('chat.legs.pay_in_blurt', { values: { peer } })}
							</button>
						{/if}
						{#if openLeg !== null && openLeg.shareCoins !== null}
							{#if openLeg.shareAgain}
								<button
									type="button"
									data-testid="share-payment-again"
									class="min-h-11 rounded px-2 py-1 text-xs text-ink-600 underline decoration-dotted underline-offset-2 hover:text-ink-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-300 dark:hover:text-ink-100 sm:min-h-0"
									onclick={() => openAddressShare(openLeg?.shareCoins ?? null, true)}
								>
									{$_('chat.address.share_another')}
								</button>
							{:else}
								<button
									type="button"
									data-testid="share-payment-address"
									class="min-h-11 w-full rounded-lg border border-morphit-teal/40 px-4 py-2 text-sm font-semibold text-morphit-teal transition-colors hover:border-morphit-teal hover:bg-morphit-teal/5 dark:border-morphit-emerald/40 dark:text-morphit-emerald dark:hover:bg-morphit-emerald/10 sm:min-h-0 sm:w-auto sm:px-3 sm:py-1.5 sm:text-xs"
									onclick={() => openAddressShare(openLeg?.shareCoins ?? null, true)}
								>
									{$_('chat.address.share_button_asset', {
										values: {
											asset: formatDisjunction(
												openLeg.shareCoins.map((c) => c.toUpperCase()),
												currentLang
											)
										}
									})}
								</button>
							{/if}
						{/if}
						{#if showShareAddressAgain}
							<!-- v1.23.4 (independent review): as above, for one-coin orders. -->
							<button
								type="button"
								data-testid="share-address-again"
								class="min-h-11 rounded px-2 py-1 text-xs text-ink-600 underline decoration-dotted underline-offset-2 hover:text-ink-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald dark:text-ink-300 dark:hover:text-ink-100 sm:min-h-0"
								onclick={() => openAddressShare(null)}
							>
								{$_('chat.address.share_another')}
							</button>
						{/if}
						<!-- the funds-sent / "Pay now" button initiates
						     (or records) MY crypto payment, so it's only relevant when
						     I'm the one SENDING the crypto (the peer is buying the
						     asset). Hidden when I'm the receiver, and hidden entirely
						     when there's no live order. ([7] reflows the click
						     below.) -->
						{#if showPayNowButton}
							<button
								type="button"
								class="min-h-11 w-full rounded-lg border border-morphit-teal/40 px-4 py-2 text-sm font-semibold text-morphit-teal transition-colors hover:border-morphit-teal hover:bg-morphit-teal/5 dark:border-morphit-emerald/40 dark:text-morphit-emerald dark:hover:bg-morphit-emerald/10 sm:min-h-0 sm:w-auto sm:px-3 sm:py-1.5 sm:text-xs"
								onclick={startPayNow}
								disabled={payNowPending}
								aria-busy={payNowPending}
								aria-label={$_(moneyFlowLabels.payNowAria.key, {
									values: moneyFlowLabels.payNowAria.values
								}) as string}
							>
								{$_(moneyFlowLabels.payNow.key, { values: moneyFlowLabels.payNow.values })}
							</button>
						{/if}
						<!-- physical-shipment +
						     mailing-address controls, shown only for a shippable trade
						     (barter / precious metals / cash-by-mail) and split by
						     direction: the crypto SENDER receives the physical payment
						     so they "Share mailing address"; the crypto RECEIVER is
						     paying with the physical item so they "Record shipment". A
						     plain crypto↔fiat in-person/online trade shows neither. -->
						{#if showShareMailingButton}
							<button
								type="button"
								class="inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg border border-morphit-teal/40 px-4 py-2 text-sm font-semibold text-morphit-teal transition-colors hover:border-morphit-teal hover:bg-morphit-teal/5 dark:border-morphit-emerald/40 dark:text-morphit-emerald dark:hover:bg-morphit-emerald/10 sm:min-h-0 sm:w-auto sm:px-3 sm:py-1.5 sm:text-xs"
								onclick={() => (showMailingAddressModal = true)}
								aria-label={$_('chat.mailing_address.button_aria') as string}
							>
								<EnvelopeIcon />
								{$_('chat.mailing_address.button')}
							</button>
						{/if}
						{#if showRecordShipmentButton}
							<button
								type="button"
								class="inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg border border-morphit-teal/40 px-4 py-2 text-sm font-semibold text-morphit-teal transition-colors hover:border-morphit-teal hover:bg-morphit-teal/5 dark:border-morphit-emerald/40 dark:text-morphit-emerald dark:hover:bg-morphit-emerald/10 sm:min-h-0 sm:w-auto sm:px-3 sm:py-1.5 sm:text-xs"
								onclick={() => (showShipmentModal = true)}
								aria-label={$_('chat.shipment.button_aria') as string}
							>
								<TruckIcon />
								{$_('chat.shipment.button')}
							</button>
						{/if}
					</div>
				</div>
			{/if}
			{#if admissionStatus === 'needs_fee' && orderPermlink}
				<!-- Q11: surface why the composer is open despite the
				     usual stranger-fee gate.  Friendly green note,
				     no CTA — just transparency about the bypass. -->
				<div
					class="flex-none border-t border-morphit-emerald/20 bg-morphit-emerald/5 px-4 py-2 text-xs text-morphit-emerald"
				>
					<p class="mx-auto max-w-2xl">
						🌱 {$_('chat.order_response_no_fee', { values: { peer } })}
					</p>
				</div>
			{/if}
			<ChatComposer
				{peer}
				{orderPermlink}
				onSend={handleSend}
				isLocked={locked}
				persistDraft={!lockOnLeave}
				prefill={composerPrefill}
			/>
		{/if}
	{:else}
		<!-- needs_fee (and no order context): show pay-to-message
		     affordance instead of the composer. -->
		<div
			class="flex-none border-t border-ink-200 bg-white px-4 py-3 dark:border-ink-800 dark:bg-ink-950"
		>
			<div class="mx-auto flex max-w-2xl flex-col gap-2">
				<p class="text-sm text-ink-600 dark:text-ink-300">
					{$_('chat.stranger_fee.pill_explain', { values: { peer } })}
				</p>
				<button
					type="button"
					onclick={onPayToMessage}
					disabled={locked}
					class="rounded-xl border-2 border-morphit-emerald bg-[var(--morphit-btn-face)] px-4 py-2 font-semibold text-morphit-btn-text transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
				>
					{$_('chat.stranger_fee.pill_cta')}
				</button>
				{#if locked}
					<p class="text-xs text-ink-500 dark:text-ink-500">
						{$_('chat.stranger_fee.pill_locked_hint')}
					</p>
				{/if}
			</div>
		</div>
	{/if}
</div>

{#if showStrangerFeeModal && $liveIdentity}
	<StrangerFeeModal live={$liveIdentity} {peer} onPaid={onFeePaid} onCancel={onFeeCancel} />
{/if}

{#if showAddressShareModal}
	<AddressShareModal
		{orderPermlink}
		allowedMethods={addressShareCoins ??
			barterAcceptedMethods ??
			(orderChatAsset ? [orderChatAsset] : undefined)}
		requireAmount={addressShareRequireAmount}
		orderValue={addressShareOrderValue}
		coinValue={coinValueNow}
		{orderRate}
		onShare={handleAddressShare}
		onCancel={() => (showAddressShareModal = false)}
	/>
{/if}

{#if showFundsSentModal}
	<FundsSentModal
		{orderPermlink}
		initialMethod={markSentArgs?.method ?? 'btc'}
		initialAmount={markSentArgs !== null ? (markSentArgs.amount ?? '') : payPrefillStr}
		lockedMethod={composerPayNowAsset}
		allowedMethods={barterAcceptedMethods}
		amountRequired={markSentArgs === null}
		payHint={payPrefillHint}
		{orderRate}
		{orderFiat}
		{peer}
		initialUsdtNetwork={/* propagate the USDT network from the
			   pill the user tapped, so they don't have to re-pick
			   the network they already saw in the chat header.
			   Validate via isUsdtNetwork to defend against a
			   garbage `network` value somehow arriving here (e.g.
			   from a malformed pre-cp26 payload); fall through to
			   null on mismatch so the picker re-prompts. */
		markSentArgs?.method === 'usdt' &&
		markSentArgs?.network !== undefined &&
		isUsdtNetwork(markSentArgs.network)
			? (markSentArgs.network as UsdtNetwork)
			: null}
		initialUsdcNetwork={/* same propagation path for USDC.
			   Guarded by method === 'usdc' so a wire-format
			   `network` value carried on a non-multi-network
			   asset (which the encoder forbids, but defense in
			   depth) can't accidentally route into the USDC
			   picker. */
		markSentArgs?.method === 'usdc' &&
		markSentArgs?.network !== undefined &&
		isUsdcNetwork(markSentArgs.network)
			? (markSentArgs.network as UsdcNetwork)
			: null}
		initialDaiNetwork={/* same propagation path for DAI.
			   Guarded by method === 'dai' for the same
			   defense-in-depth reasons.  DAI is the most
			   important case here because all 4 networks share
			   the EVM 0x address format — the network from the
			   pill is the ONLY way the buyer's modal can know
			   which chain to expect a txid on. */
		markSentArgs?.method === 'dai' &&
		markSentArgs?.network !== undefined &&
		isDaiNetwork(markSentArgs.network)
			? (markSentArgs.network as DaiNetwork)
			: null}
		onShare={handleFundsSent}
		onCancel={() => {
			showFundsSentModal = false;
			markSentArgs = null;
		}}
	/>
{/if}

<!-- physical-shipment + mailing-address modals.  See
     MailingAddressModal.svelte and ShipmentModal.svelte for the
     privacy + safety asides that surface to the user. -->
{#if showMailingAddressModal}
	<MailingAddressModal
		{orderPermlink}
		onShare={handleMailingAddressShare}
		onCancel={() => (showMailingAddressModal = false)}
	/>
{/if}

{#if showShipmentModal}
	<ShipmentModal
		{orderPermlink}
		onShare={handleShipmentShare}
		onCancel={() => (showShipmentModal = false)}
	/>
{/if}

{#if payBlurtArgs !== null}
	<PayBlurtModal
		recipient={payBlurtArgs.recipient}
		amount={payBlurtArgs.amount}
		amountEditable={payBlurtArgs.amountEditable ?? false}
		fiatPerUnit={payBlurtArgs.fiatPerUnit ?? blurtFiatPerUnit ?? undefined}
		suggested={payBlurtArgs.suggested ?? false}
		notice={payBlurtArgs.offList
			? ($_('chat.pay_blurt.off_list', { values: { peer } }) as string)
			: ''}
		orderRate={rateFor(orderRate, 'blurt', payBlurtArgs.orderPermlink)}
		orderPermlink={payBlurtArgs.orderPermlink}
		askedAmount={payBlurtArgs.askedAmount}
		rateSource={payRateSource}
		memo={payBlurtArgs.memo}
		payHint={orderRecord?.asset === 'BLURT' ? payPrefillHint : ''}
		onPaid={handlePaidBlurt}
		onCancel={handleCancelPayBlurt}
	/>
{/if}

<!-- Block / unblock confirmation dialog. Replaces the native
     confirm() with Morphit-styled ConfirmModal — native <dialog>
     element gives focus trap + backdrop + Escape dismiss for free.
     Renders only when pendingBlockAction is non-null; the
     pendingBlockAction field also discriminates the copy ("block"
     vs "unblock" subtree of translations). -->
{#if pendingBlockAction !== null}
	{@const action = pendingBlockAction}
	<ConfirmModal
		bind:open={blockConfirmOpen}
		title={$_(`chat.block.confirm.${action}.title`, {
			values: { peer }
		}) as string}
		body={$_(`chat.block.confirm.${action}.body`, {
			values: { peer }
		}) as string}
		confirmLabel={$_(`chat.block.confirm.${action}.yes`, {
			values: { peer }
		}) as string}
		cancelLabel={$_('common.cancel') as string}
		variant="destructive"
		busyLabel={$_('chat.block.busy') as string}
		onConfirm={onConfirmBlock}
		onCancel={onCancelBlock}
	/>
{/if}

<!-- v1.24.19: he copied the address and is back, or wrote that he paid. -->
<svelte:window onfocus={backFromPaying} />
<svelte:document onvisibilitychange={backFromPaying} />
<ConfirmModal
	bind:open={askSentOpen}
	title={$_('chat.step.ask_sent_title', { values: { coin: payCoinName } }) as string}
	body={$_('chat.step.ask_sent_text', { values: { peer, amount: askedText } }) as string}
	confirmLabel={$_('chat.step.ask_sent_yes') as string}
	cancelLabel={$_('chat.step.ask_sent_no') as string}
	variant="neutral"
	onConfirm={sayISent}
	onCancel={() => (askSentOpen = false)}
/>
<!-- v1.24.19: the buyer has paid and he is walking away without sending. -->
{#if leaveOpen}
	<ConfirmModal
		bind:open={leaveOpen}
		title={$_('chat.step.leave_title') as string}
		body={$_('chat.step.leave_text', { values: { peer, coin: assetName } }) as string}
		confirmLabel={$_(moneyFlowLabels.payNow.key, {
			values: { ...moneyFlowLabels.payNow.values, asset: sendLabel }
		}) as string}
		cancelLabel={$_('chat.step.leave_later') as string}
		variant="neutral"
		onConfirm={() => {
			leaveOpen = false;
			void startPayNow();
		}}
		onCancel={leaveAnyway}
		onDismiss={() => (leaveOpen = false)}
	/>
{/if}

<!-- Chat Security confirm (v1.23.2): "delete this chat from this computer
     after you leave?" Yes → lock on leaving this chat; No → stay unlocked (the
     default); Escape or a backdrop click changes nothing. -->
<ConfirmModal
	bind:open={chatSecurityConfirmOpen}
	title={$_('chat.security.confirm.title') as string}
	body={$_('chat.security.confirm.body') as string}
	confirmLabel={$_('chat.security.confirm.yes') as string}
	cancelLabel={$_('chat.security.confirm.no') as string}
	variant="neutral"
	onConfirm={onChatSecurityConfirm}
	onCancel={onChatSecurityCancel}
	onDismiss={onChatSecurityDismiss}
/>

<!-- Backlog item 11 — opt-in OOB fingerprint panel.
     Hidden by default; opened by the user from the conversation
     overflow menu.  Closing does NOT persist any verified-state
     anywhere — re-opening recomputes from scratch. -->
{#if verifyPeerOpen}
	<VerifyPeerPanel {me} {peer} onAccepted={onVerifyAccepted} onClose={closeVerifyPeer} />
{/if}

<style>
	.chat-conversation {
		/* this fills the immersive layout's flex-column
		   <main> (flex-1 min-h-0) instead of a fixed 100svh, so the sticky
		   header above it no longer pushes the composer below the fold.
		   min-height: 0 is critical — it lets the flex child (.chat-scroll)
		   scroll instead of forcing this column taller than its parent. */
		min-height: 0;
	}

	.chat-scroll {
		/* overflow-y-auto is Tailwind; this lets scrollbars style
		   consistently in WebKit. */
		overscroll-behavior: contain;
	}
</style>
