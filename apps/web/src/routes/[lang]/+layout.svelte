<script lang="ts">
	import '../../app.css';
	import { onMount } from 'svelte';
	import { _ } from 'svelte-i18n';
	import { page } from '$app/stores';
	import { markSeenAt } from '$lib/notifications';
	import { afterNavigate } from '$app/navigation';
	import LanguageSwitcher from '$components/LanguageSwitcher.svelte';
	import RssFeedPicker from '$components/RssFeedPicker.svelte';
	import UpdateBanner from '$components/UpdateBanner.svelte';
	import TamperAlertBanner from '$components/TamperAlertBanner.svelte';
	import OperatorBlockBanner from '$components/OperatorBlockBanner.svelte';
	import AltNetworkIcon from '$components/AltNetworkIcon.svelte';
	import AvatarMenu from '$components/AvatarMenu.svelte';
	import MorphitLogoBling from '$components/MorphitLogoBling.svelte';
	import { brandName } from '$lib/brand/brand';
	import PermissionBanner from '$components/PermissionBanner.svelte';
	import SeedBackupNudge from '$components/SeedBackupNudge.svelte';
	import InstallBanner from '$components/InstallBanner.svelte';
	import PairedReadOnlyBanner from '$components/PairedReadOnlyBanner.svelte';
	import InsecureContextNotice from '$components/InsecureContextNotice.svelte';
	import NeedsAccountNameBanner from '$components/NeedsAccountNameBanner.svelte';
	import KeysChangedBanner from '$components/KeysChangedBanner.svelte';
	import ToastRegion from '$components/ToastRegion.svelte';
	import { startAmbientChannels } from '$lib/notifications/ambient';
	import { bannerTriggered, clearBannerTrigger } from '$lib/notifications/native';
	import { isPairedReadOnly, isUnlocked, liveIdentity, lockSession } from '$stores/identity';
	import { initSettingsSync } from '$lib/settings/settingsSync';
	import { get } from 'svelte/store';
	import { startAutoLockTimer } from '$stores/autoLock';
	import { instance, initInstance } from '$stores/instance';
	import { resetForRoute as resetGlossarySeen } from '$stores/glossarySeen';
	import { initChainFee } from '$stores/chainFee';
	import { initRelease } from '$stores/release';
	import { getUserBlurtAccount } from '$blurt/ops/profile';
	import { startTradeEventListener, stopTradeEventListener } from '$lib/trades/tradeEventListener';
	import { startReviewAutoResend } from '$lib/feedback/autoResend';
	import { reviewsDue, startTradeFollowUp } from '$lib/trades/tradeFollowUp';
	import { showToast } from '$lib/stores/toast';
	import { crossPageTradeEventsEnabled } from '$lib/notifications/crossPageTradeEvents';
	import { offlinePresenceWhileUnlocked } from '$lib/notifications/offlinePresence';
	import { localePath } from '$i18n/path';
	import { DEFAULT_LOCALE, type LocaleCode } from '$i18n/locales';
	import { currentLocale } from '$i18n';

	interface Props {
		children: import('svelte').Snippet;
	}
	let { children }: Props = $props();

	// local helper that always wraps a path with
	// the current page's locale prefix.  Falls back to
	// DEFAULT_LOCALE when $page.data.lang is missing (defensive;
	// shouldn't happen under the [lang]/+layout.ts load() but
	// covers the brief window between route mount and load
	// resolve).  Used by every internal anchor and navigation
	// site in the nav/header/footer; see also: the deferred
	// internal-link audit in the backlog §A for the sweep of
	// per-page link sites still using bare hrefs.
	// Drive the locale prefix from the active-locale STORE, not
	// $page.data.lang.  The two are equal on every real navigation (the
	// [lang] load sets both), but the store ALSO updates on an in-place
	// locale swap (LanguageSwitcher's onboarding path, which uses
	// replaceState instead of navigating).  Reading the store keeps the
	// header nav links in sync during that swap; it's render-correct under
	// SSR/prerender because the layout load runs initI18nFor(code) before
	// render, so $currentLocale already equals the route locale.
	const currentLang = $derived($currentLocale);
	const lp = $derived((path: string) => localePath(path, currentLang));
	// Footer link + column-header styling, shared across the footer's 5 columns
	// (the maintainer). `ltr:tracking-widest` keeps the wide letter-spacing to LTR
	// only, so Arabic-script (Farsi) column headers don't get their connected
	// letters broken apart by letter-spacing.
	const footLink =
		'text-ink-600 hover:text-morphit-emerald dark:text-ink-300 dark:hover:text-morphit-emerald';
	const footHead =
		'mb-2.5 text-xs font-semibold uppercase ltr:tracking-widest text-ink-500 dark:text-ink-400';

	/** the chat CONVERSATION route (/[lang]/chat/[peer]) is an
	 *  immersive, full-viewport view: ConversationView fills the space
	 *  below the header, its composer stays pinned and visible, and the
	 *  marketing footer is suppressed. Without this the chat's own
	 *  viewport-height container plus the sticky header above it plus the
	 *  footer below it overflow the screen, pushing the Send button below
	 *  the fold. Matched by pathname SHAPE — exactly three segments with
	 *  `chat` in the middle (`/en/chat/alice` YES; the `/en/chat` inbox or
	 *  any other route NO), so EVERY non-chat route keeps the normal
	 *  min-h-[100dvh] + footer layout byte-for-byte unchanged. */
	const isImmersiveChat = $derived.by(() => {
		const parts = ($page.url?.pathname ?? '').split('/').filter(Boolean);
		return parts.length === 3 && parts[1] === 'chat';
	});

	// Tier-N a11y deferred — route-transition focus
	// management.  SvelteKit's default doesn't move focus on
	// client-side navigation, which is a documented SPA a11y
	// issue: a screen-reader user who navigates from /faq to
	// /orderbook hears nothing about the page change because
	// focus stayed on whatever they activated.  After every
	// successful navigation, move focus to the <main> region.
	// Screen readers announce "main, region" on focus, giving
	// the user an audible breadcrumb that the page changed.
	//
	// Why <main> and not the page's <h1>: focusing a heading is
	// the textbook ideal but requires every route to expose a
	// stable id on its h1, which is invasive across 30+ routes.
	// The <main> approach gives 90% of the value at near-zero
	// cost — the user hears the landmark, then arrow-keys or
	// Tab from there.  An afterNavigate hook running on EVERY
	// nav (including hash changes within a page) would be
	// noisy; we restrict to actual route changes by checking
	// `from?.url.pathname !== to?.url.pathname`.
	//
	// `tabindex="-1"` on <main> below makes it programmatically
	// focusable without putting it in the Tab order — keyboard
	// users still tab through the skip-link → header → page
	// content sequence as they did before.
	let mainEl = $state<HTMLElement | null>(null);

	afterNavigate((nav) => {
		if (!mainEl) return;
		// Skip the first page load (no `from`) and same-page
		// hash changes — those don't represent a route change.
		if (!nav.from) return;
		if (nav.from.url?.pathname === nav.to?.url?.pathname) return;
		// Ensure focus actually lands.  queueMicrotask so the
		// DOM has settled after the route swap.  preventScroll: the
		// a11y benefit is moving focus to the <main> landmark, NOT
		// scrolling — and a plain .focus() makes the browser scroll
		// <main> into view, which (with the `sticky top-0` header
		// overlaying the top) tucks the page's top heading UNDER the
		// header on every client-side navigation. SvelteKit already
		// resets a new page to the top, so we keep that and only move
		// focus, never scroll. (fixes "page loads slightly
		// scrolled, header text cut off" on link clicks.)
		queueMicrotask(() => mainEl?.focus({ preventScroll: true }));
	});

	// Start the ambient notification channels (title-bar prefix,
	// favicon canvas badge, App Badging API) on mount. These are
	// zero-permission channels that update in the user's peripheral
	// vision whenever unreadCount changes. See
	// docs/NOTIFICATIONS-DESIGN.md and apps/web/src/lib/notifications/.
	// v1.23.4 (independent review): the page shown, in view, reads the order
	// and feedback notifications that point to it (an order notification links
	// to its chat). Again whenever the tab comes back into view.
	$effect(() => {
		const path = $page.url.pathname;
		markSeenAt(path);
		const onVisible = (): void => markSeenAt(path);
		document.addEventListener('visibilitychange', onVisible);
		return () => document.removeEventListener('visibilitychange', onVisible);
	});

	onMount(() => {
		startAmbientChannels();
		// Fetch this instance's branding once.  The store will
		// re-render any subscribed component when the response
		// arrives (or stays at fallback if the fetch fails).
		void initInstance();
		// Phase G prep / task #10 — fetch the chain's current
		// account_creation_fee.  Renders in FAQ entries, signup
		// helpers, and anywhere else we'd otherwise hardcode
		// "100 BLURT".  Indexer caches 24h; we cache for the
		// session.
		void initChainFee();
		// Batch J — release-trust-anchor verification.  Fetches
		// the latest signed release op from chain (NOT via
		// indexer; indexer trust would be circular here),
		// verifies @morphit's posting pubkey on chain matches our
		// pinned constant, validates the payload, and runs a
		// SHA-256 check on the running bundle's assets against
		// the signed manifest.  Surfaces stale-build banner +
		// tamper-alert banner if either check fails.  Silent on
		// chain-RPC unreachable (no positive evidence).
		void initRelease();
	});

	// Auto-lock idle timer. Starts when the user becomes unlocked;
	// Reset the per-route glossary-tooltip seen-set whenever
	// the route changes, so the "first appearance per page"
	// rule for `<Term>` underlines applies fresh per page.
	// Cheap effect — Set construction + one comparison; runs
	// only on actual pathname change (resetForRoute is a no-op
	// when the pathname matches).
	$effect(() => {
		resetGlossarySeen($page.url?.pathname ?? '');
	});

	// Auto-lock: starts when the user becomes unlocked,
	// stops when they lock or sign out. On timeout (default 9 hours
	// of idle, configurable), fires lockSession() which clears
	// in-memory keys but preserves the persisted keystore. Uses
	// $effect so the teardown runs when isUnlocked flips to false
	// OR when the component unmounts.
	$effect(() => {
		if (!$isUnlocked) return;
		const stop = startAutoLockTimer(() => {
			lockSession();
		});
		return stop;
	});

	// v1.5.0 — settings-to-chain mirror. Same lifecycle as auto-lock: on
	// unlock, fetch + apply the on-chain settings blob, then watch the local
	// settings stores and broadcast (debounced, encrypted) on change; teardown
	// on lock. Best-effort — a signed-out or read-only session just keeps its
	// device-local settings.
	$effect(() => {
		if (!$isUnlocked) return;
		return initSettingsSync();
	});

	// Settings → Offline Notifications: while she is signed in with offline
	// notices on, tell this site's relay once a minute that the site is open, so
	// it does not send her a notice about a message she can see arrive. Memory
	// only on the relay; stops on lock or sign-out (also while its first
	// answers are on their way). Loaded on demand. See offlinePresence.ts.
	$effect(() => {
		if (!$isUnlocked) return;
		return offlinePresenceWhileUnlocked();
	});

	// Phase F.5 — Global trade-event listener.  Driven by the ONE
	// account-wide chat-activity stream (v1.21.14 full chat audit, W-H2:
	// it used to hold a chat stream open per recent peer), so
	// trade-status updates flow into the tradeStatus store
	// regardless of which page the user is on.  Cross-page toasts
	// fire from this listener; /my/orders badges read from the
	// store reactively.
	//
	// Same lifecycle as auto-lock: start on unlock, teardown on
	// lock.  Self-suppressing if no blurt account on file.
	//
	// Phase F.5 audit fix (F-23) — also gated by user opt-in
	// preference.  Privacy-conscious users can disable the
	// listener entirely (no ambient decryption); chat-page service
	// still handles trade events when the user is on /chat/<peer>.
	$effect(() => {
		if (!$isUnlocked) {
			stopTradeEventListener();
			return;
		}
		if (!$crossPageTradeEventsEnabled) {
			stopTradeEventListener();
			return;
		}
		const account = getUserBlurtAccount();
		if (account === null) return;
		startTradeEventListener(account);
		// (No recent-peers hook any more: every peer's activity reaches the
		// listener through the account-wide stream.)
		return () => {
			stopTradeEventListener();
		};
	});

	// v1.24.14: a review that did not count when it was sent (the other side had
	// not finished the trade yet) is sent in again by the app, on any page, once
	// it would count: nobody is asked to write it twice.
	$effect(() => {
		if (!$isUnlocked || $isPairedReadOnly) return;
		const account = getUserBlurtAccount();
		if (account === null) return;
		return startReviewAutoResend(account, {
			live: () => get(liveIdentity),
			// Loaded when needed: it brings the signing code with it.
			send: async (live, review) => {
				const { broadcastFeedback } = await import('$blurt/ops/feedback');
				return broadcastFeedback(live, review);
			}
		});
	});

	// v1.24.14: after a trade, on any page: finish the reader's own order when
	// the chain shows it is done (his partner's review waits for that), and know
	// which trades still wait for the reader's review.
	const signedInAs = $derived($isUnlocked && !$isPairedReadOnly ? getUserBlurtAccount() : null);
	$effect(() => {
		const account = signedInAs;
		if (account === null) return;
		return startTradeFollowUp(account, {
			live: () => get(liveIdentity),
			threadOpen: (peer, permlink) =>
				get(page).url.pathname.endsWith(`/chat/${peer}`) &&
				get(page).url.searchParams.get('order') === permlink,
			onFinished: (peer) =>
				showToast(get(_)('chat.trade_done.auto_completed', { values: { peer } }), 'success')
		});
	});
	/** The "How did your trade go?" bar: not in a conversation, not on My orders. */
	const rateBarHere = $derived(
		!isImmersiveChat && !($page.url?.pathname ?? '').endsWith('/my/orders')
	);

	const loadRateTraderBar = () =>
		import('$components/RateTraderBar.svelte').then((m) => m.default);

	const navLinks: { href: string; key: string; shortKey?: string }[] = $derived([
		{ href: lp('/orderbook'), key: 'nav.orderbook' },
		{ href: lp('/post'), key: 'nav.post_now', shortKey: 'nav.post' },
		{ href: lp('/chat'), key: 'nav.messages' },
		{ href: lp('/faq'), key: 'nav.faq' }
	]);

	function isActive(href: string): boolean {
		// both `href` and `path` now carry the
		// locale prefix (e.g. /de/orderbook), so the existing
		// startsWith test still works.  Old comment preserved
		// for the no-prefix design: the test was startsWith
		// rather than equal so /faq highlighted for both /faq
		// and /faq#fees.
		const path = $page.url?.pathname ?? '';
		return path.startsWith(href);
	}
</script>

<div class="flex flex-col {isImmersiveChat ? 'h-[100svh]' : 'min-h-[100dvh]'}">
	<!-- Skip link for keyboard users -->
	<a
		href="#main"
		class="sr-only focus:not-sr-only focus:absolute focus:start-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-morphit-btn focus:px-4 focus:py-2 focus:text-morphit-btn-text"
	>
		{$_('a11y.skip_to_content')}
	</a>

	<header
		data-site-header
		class="sticky top-0 z-40 border-b border-ink-100 bg-white/80 backdrop-blur-md dark:border-ink-800 dark:bg-ink-950/80"
	>
		<div class="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3 md:px-6">
			<!-- Wide wordmark logo, hyperlinked to the locale home.  MUST be
			     locale-prefixed (`lp('/')` → e.g. `/en`), NOT a bare `/`:
			     a bare `/` leaves the [lang] subtree for the root
			     detection-redirect shell, which redirects via
			     `window.location.replace` — a FULL PAGE RELOAD that drops
			     the in-memory identity session (a "Remember me" keystore is
			     encrypted-at-rest, so a hard reload lands the user locked).
			     Keeping the logo inside [lang] makes it a client-side nav,
			     exactly like the primary nav links, so it preserves the
			     session.  `shine` enables a subtle occasional glint
			     (every ~15s) tracing the wordmark — pure CSS, masked to the
			     wordmark shape, removed under prefers-reduced-motion.  (The
			     hero logo on the homepage uses the same component WITHOUT
			     `shine`, so it stays completely static.) -->
			<a
				href={lp('/')}
				class="flex items-center rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald"
			>
				<MorphitLogoBling heightPx={32} shine priority />
			</a>

			<!-- px-3 until lg: at 768 px the French and Russian labels pushed the
			     Start button off the screen with px-4 (v1.21.8). -->
			<nav aria-label={$_('a11y.nav_primary') as string} class="hidden gap-1 md:flex">
				{#each navLinks as link (link.href)}
					<a
						href={link.href}
						class="rounded-xl px-3 py-2 font-medium transition hover:bg-ink-100 lg:px-4 dark:hover:bg-ink-800 {isActive(
							link.href
						)
							? 'text-morphit-emerald'
							: 'text-ink-700 dark:text-ink-200'}"
						aria-current={isActive(link.href) ? 'page' : undefined}
					>
						{$_(link.key)}
					</a>
				{/each}
			</nav>

			<div class="flex items-center gap-2">
				<!--
					AvatarMenu renders either:
					- Signed in: avatar identicon with unread-count badge
					  overlay + dropdown containing the notifications
					  fly-out, My orders, Settings, and Sign out.
					- Signed out: the "Sign in / Register" CTA button.
					(The language switcher moved to the footer's bottom
					 line, sharing the copyright row.)
				-->
				<AvatarMenu />
			</div>
		</div>

		<!-- Mobile nav -->
		<nav aria-label={$_('a11y.nav_mobile') as string} class="border-t border-ink-100 dark:border-ink-800 md:hidden">
			<!-- flex-auto + min-w-0 + break-words + the smaller type under
			     360 px: the four labels in Russian, German, Polish, Spanish or
			     Italian are wider than a 320 px phone at the desktop padding,
			     and pushed the last one off the screen (v1.21.8). flex-auto,
			     not flex-1: each link gets room by its own label's width, so a
			     long one is not cut in the middle of a word to fit an equal
			     share. -->
			<div class="mx-auto flex max-w-7xl items-center justify-around px-2 py-1">
				{#each navLinks as link (link.href)}
					<a
						href={link.href}
						class="min-w-0 flex-auto break-words rounded-lg px-1 py-2 text-center text-sm font-medium max-[359px]:text-xs sm:px-3 {isActive(link.href)
							? 'text-morphit-emerald'
							: 'text-ink-600 dark:text-ink-300'}"
						aria-current={isActive(link.href) ? 'page' : undefined}
					>
						{$_(link.shortKey ?? link.key)}
					</a>
				{/each}
				<!-- No sign-in link here on purpose. The AvatarMenu in the
				     header is visible on mobile too (no md:hidden) and already
				     renders the "Sign in / Register" CTA when signed out — a
				     mobile-nav link as well showed the same label twice (the
				     bright button top-right PLUS a text link right under it).
				     The header AvatarMenu is the single canonical entry point;
				     the primary navLinks above (Orderbook, FAQ, Messages, Post
				     now) stay the same signed-in or signed-out. -->
			</div>
		</nav>
	</header>

	<!-- Paired-readonly persistent banner.  Visible only when the
	     current session was established via QR-pair from a phone
	     (ADR-0022) — keeps the user aware that this device can
	     READ everything but can't BROADCAST anything; signing
	     happens on the phone. -->
	<PairedReadOnlyBanner />
	<InsecureContextNotice />

	<!-- Signed-in-but-no-account-name persistent banner.  Visible when
	     the session is fully unlocked but no Blurt account name has been
	     set yet (signup step 4 skipped, or an import whose auto-resolve
	     couldn't determine the name).  Keeps that state from reading as a
	     bug — see the component for the full rationale. -->
	<NeedsAccountNameBanner />
	<!-- The account got new keys elsewhere; this browser holds the old ones. -->
	<KeysChangedBanner />

	{#if $bannerTriggered}
		<PermissionBanner category={$bannerTriggered.category} onClose={clearBannerTrigger} />
	{/if}

	<!-- Seed-backup nudge.  Self-rendering: appears only when the
	     user has had a persisted keystore for 7+ days without
	     dismissing.  See $lib/crypto/persistentKeystore for the
	     localStorage anchors. -->
	<InstallBanner />
	<SeedBackupNudge />
	{#if signedInAs !== null && rateBarHere && $reviewsDue.some((d) => !d.reviewed)}
		{#await loadRateTraderBar() then RateTraderBar}
			<RateTraderBar account={signedInAs} {lp} />
		{/await}
	{/if}

	<main
		bind:this={mainEl}
		id="main"
		tabindex="-1"
		class="flex-1 focus:outline-none {isImmersiveChat ? 'flex min-h-0 flex-col' : ''}"
	>
		{@render children()}
	</main>

	<!-- the footer is suppressed on the immersive chat route:
	     rendered below a viewport-tall conversation it would force the
	     page to scroll past the composer, hiding the Send button. -->
	{#if !isImmersiveChat}
		<footer class="mt-16 border-t border-ink-100 bg-ink-50 py-10 dark:border-ink-800 dark:bg-ink-950">
		<div class="mx-auto flex max-w-7xl flex-col items-center gap-6 px-4 text-center md:px-6">
			<!-- Footer brand: full wide wordmark only. Small mark + "Morphit" text removed.
			     same occasional letterform "bling" glint (shine) as the top-left
			     header, no extra effects. (The former animate-morphit-hue-shift was dropped
			     at the request so the footer matches the header exactly — only the display
			     height differs.) variant="footer" → /brand/site-logo-footer.svg: identical to
			     the header logo on a canonical build, but an operator can give the footer its
			     own wordmark (docs/BRANDING.md). One file, served network-first by the
			     service worker (the stored copy only offline), so it is never a logo
			     the site no longer has. -->
			<a
				href={lp('/')}
				class="flex items-center rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-morphit-emerald"
			>
				<MorphitLogoBling heightPx={40} variant="footer" shine />
			</a>

			<div class="flex flex-col items-center gap-3">
				<ul class="flex flex-wrap justify-center gap-2">
					{#if $instance.alt_networks.tor}
						<li>
							<a
								href="http://{$instance.alt_networks.tor}"
								class="chip"
								title={$_('footer.alt_network_address', {
									values: { address: $instance.alt_networks.tor }
								})}
								rel="noopener noreferrer"
								target="_blank"
							>
								<AltNetworkIcon
									network="tor"
									size={20}
									class="h-5 w-5 text-ink-800 dark:text-ink-100"
								/>
								{$_('footer.tor')}
							</a>
						</li>
					{/if}
					{#if $instance.alt_networks.lokinet}
						<li>
							<a
								href="http://{$instance.alt_networks.lokinet}"
								class="chip"
								title={$_('footer.alt_network_address', {
									values: { address: $instance.alt_networks.lokinet }
								})}
								rel="noopener noreferrer"
								target="_blank"
							>
								<AltNetworkIcon
									network="lokinet"
									size={20}
									class="h-5 w-5 text-ink-800 dark:text-ink-100"
								/>
								{$_('footer.lokinet')}
							</a>
						</li>
					{/if}
					{#if $instance.alt_networks.i2p_b32}
						<li>
							<a
								href="http://{$instance.alt_networks.i2p_b32}"
								class="chip"
								title={$_('footer.alt_network_address', {
									values: { address: $instance.alt_networks.i2p_b32 }
								})}
								rel="noopener noreferrer"
								target="_blank"
							>
								<AltNetworkIcon
									network="i2p"
									size={20}
									class="h-5 w-5 text-ink-800 dark:text-ink-100"
								/>
								{$_('footer.i2p_b32')}
							</a>
						</li>
					{/if}
					{#if $instance.alt_networks.i2p_name}
						<li>
							<a
								href="http://{$instance.alt_networks.i2p_name}"
								class="chip"
								title={$_('footer.alt_network_address', {
									values: { address: $instance.alt_networks.i2p_name }
								})}
								rel="noopener noreferrer"
								target="_blank"
							>
								<AltNetworkIcon
									network="i2p"
									size={20}
									class="h-5 w-5 text-ink-800 dark:text-ink-100"
								/>
								{$_('footer.i2p_name')}
							</a>
						</li>
					{/if}
					{#if $instance.alt_networks.ens}
						<li>
							<a
								href="https://{$instance.alt_networks.ens}"
								class="chip"
								title={$_('footer.alt_network_address', {
									values: { address: $instance.alt_networks.ens }
								})}
								rel="noopener noreferrer"
								target="_blank"
							>
								<AltNetworkIcon
									network="ens"
									size={20}
									class="h-5 w-5 text-ink-800 dark:text-ink-100"
								/>
								{$_('footer.ens')}
							</a>
						</li>
					{/if}
					{#if $instance.alt_networks.nostr}
						<li>
							<a
								href="nostr:{$instance.alt_networks.nostr}"
								class="chip"
								title={$_('footer.alt_network_address', {
									values: { address: $instance.alt_networks.nostr }
								})}
								rel="noopener noreferrer"
								target="_blank"
							>
								<AltNetworkIcon
									network="nostr"
									size={20}
									class="h-5 w-5 text-ink-800 dark:text-ink-100"
								/>
								{$_('footer.nostr')}
							</a>
						</li>
					{/if}
					<!--
						No-JS pill. Previously intended as `?nojs=1` — a server-side
						hydration-suppression switch. The site is prerendered + hydrated
						today, which means disabling JS in the browser already yields the
						same outcome (the static HTML is emitted regardless); a per-request
						switch needs a Phase 5 architectural change (per-request SSR). The
						pill links to the FAQ entry that explains this so the link is
						informative rather than broken.
					-->
					<li>
						<a href={lp('/faq#no_js_limits')} title={$_('footer.no_js_title')} class="chip">
							<svg
								class="h-4 w-4"
								viewBox="0 0 24 24"
								xmlns="http://www.w3.org/2000/svg"
								aria-hidden="true"
							>
								<rect x="1.5" y="1.5" width="21" height="21" rx="3" fill="#F7DF1E" />
								<text
									x="12"
									y="17"
									text-anchor="middle"
									font-family="system-ui,sans-serif"
									font-size="10"
									font-weight="900"
									fill="#000">JS</text
								>
								<circle cx="12" cy="12" r="10" fill="none" stroke="#DC2626" stroke-width="2.2" />
								<line
									x1="5"
									y1="19"
									x2="19"
									y2="5"
									stroke="#DC2626"
									stroke-width="2.2"
									stroke-linecap="round"
								/>
							</svg>
							{$_('footer.no_js')}
						</a>
					</li>
					<!--
						RSS pill: full orderbook feed. The indexer serves
						/rss/orderbook.xml (and the per-asset / per-account
						feeds under /rss/orderbook/*). Operators following the
						canonical loopback-proxy topology must add an nginx
						`location /rss/` block proxying to the indexer — see
						OPERATIONS.md §14 for the proxy template and §24 for
						the RSS-specific routing. Without that block, this
						link 404s.
						Privacy tradeoff documented in FAQ entry `rss_feeds`.
					-->
					<li>
						<RssFeedPicker
							base="/rss/orderbook"
							label={$_('footer.rss_title')}
							text={$_('footer.rss')}
							triggerClass="chip"
							iconClass="h-4 w-4"
						/>
					</li>
				</ul>
			</div>

			<nav aria-label={$_('a11y.nav_footer') as string} class="grid w-full max-w-4xl grid-cols-2 gap-x-6 gap-y-8 text-sm sm:grid-cols-3 lg:grid-cols-5">
				<div>
					<h2 class={footHead}>{$_('footer.col_federation')}</h2>
					<ul class="space-y-1.5">
						<li><a href={lp('/operators')} class={footLink}>{$_('footer.operators')}</a></li>
						<li><a href={lp('/instances')} class={footLink}>{$_('footer.instances')}</a></li>
						<li><a href={lp('/run-a-node')} class={footLink}>{$_('footer.run_a_node')}</a></li>
						<li><a href={lp('/compare')} class={footLink} title={$_('footer.compare_title')}>{$_('footer.compare')}</a></li>
						<li><a href={lp('/witnesses')} class={footLink}>{$_('footer.witnesses')}</a></li>
					</ul>
				</div>
				<div>
					<h2 class={footHead}>{$_('footer.col_resources')}</h2>
					<ul class="space-y-1.5">
						<li><a href={lp('/download')} class={footLink}>{$_('footer.download')}</a></li>
						<li><a href={lp('/stats')} class={footLink} title={$_('footer.stats_title')}>{$_('footer.stats')}</a></li>
						<li><a href="{lp('/faq')}?q=wallet_developer_api&lang={currentLang}" class={footLink} title={$_('footer.api_title')}>{$_('footer.api')}</a></li>
						<li><a href="/licenses.txt" data-sveltekit-reload class={footLink} title={$_('footer.licenses_title')} rel="noopener">{$_('footer.licenses')}</a></li>
					</ul>
				</div>
				<div>
					<h2 class={footHead}>{$_('footer.col_security')}</h2>
					<ul class="space-y-1.5">
						<li><a href={lp('/security')} class={footLink}>{$_('footer.security')}</a></li>
						<li><a href={lp('/privacy-terms')} class={footLink}>{$_('nav.privacy_terms')}</a></li>
						<li>
							<a href="/canary.txt" data-sveltekit-reload class={footLink} title={$_('footer.canary_title')} rel="noopener">{$_('footer.canary')}</a>
							<span class="text-ink-400 dark:text-ink-600" aria-hidden="true">·</span>
							<a href="/pgp_keys.asc" data-sveltekit-reload class={footLink} title={$_('footer.pgp_keys_title')} rel="noopener">{$_('footer.pgp_keys')}</a>
						</li>
						<li><a href={lp('/security#bounty')} class={footLink}>{$_('footer.bounty')}</a></li>
					</ul>
				</div>
				<div>
					<h2 class={footHead}>{$_('footer.col_media')}</h2>
					<ul class="space-y-1.5">
						<li><a href="/morphit-mediakit.zip" data-sveltekit-reload class={footLink} title={$_('footer.mediakit_title')} rel="noopener">{$_('footer.mediakit')}</a></li>
						<li><a href={lp('/about-this-instance')} class={footLink} title={$_('footer.about_title')}>{$_('footer.about')}</a></li>
						<li><a href={lp('/plan')} class={footLink}>{$_('footer.plan')}</a></li>
					</ul>
				</div>
				<div>
					<h2 class={footHead}>{$_('footer.col_support')}</h2>
					<ul class="space-y-1.5">
						<li><a href={lp('/faq')} class={footLink}>{$_('nav.faq')}</a></li>
						<li><a href={lp('/glossary')} class={footLink}>{$_('nav.glossary')}</a></li>
						<li><a href={lp('/cheat-sheet')} class={footLink}>{$_('nav.cheat_sheet')}</a></li>
						<li><a href={lp('/explorer')} class={footLink}>{$_('footer.explorer')}</a></li>
						<li><a href="{lp('/instances')}?highlight=current" class={footLink} title={$_('footer.contact_operator')}>{$_('footer.contact')}</a></li>
					</ul>
				</div>
			</nav>

			<div class="flex w-full items-end justify-between gap-3">
				<p class="min-w-0 text-xs text-ink-500">
					<a
						href="{lp('/faq')}?q=why_agpl&lang={currentLang}"
						class="underline decoration-dotted underline-offset-2 transition-colors hover:text-morphit-emerald hover:no-underline"
						title={$_('footer.agpl_title')}>AGPL-3.0</a
					> · #noaggression #countereconomics
				</p>
				<!-- Language switcher lives here: shares the copyright
				     row at the far end (bottom-right in LTR, bottom-left in RTL —
				     the reading-direction end). dropped flex-wrap on the
				     row + min-w-0 on the copyright so on a narrow phone the
				     copyright text wraps INSIDE its own paragraph instead of
				     bumping the switcher onto a new line below it. the row
				     is items-end and the switcher gets pb-0.5, so the BOTTOM of the
				     switcher sits on (a hair above) the AGPL line rather than
				     hanging below it. dropUp so its menu opens upward, not below
				     the fold. -->
				<div class="flex-none pb-0.5">
					<LanguageSwitcher dropUp />
				</div>
			</div>
		</div>
	</footer>
	{/if}

	<UpdateBanner />
	<TamperAlertBanner />
	<OperatorBlockBanner />
	<ToastRegion />
</div>
