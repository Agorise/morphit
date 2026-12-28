/**
 * Morphit — service worker
 *
 * ─── Installation goal: total decoupling from the install origin ─────────
 *
 * After the PWA is installed, the running app should never need to contact
 * the origin it was installed from for rendering. Every HTML/JS/CSS/font/
 * image/icon ships in the precache. Data goes to the instance's own indexer
 * and relay (same origin) — not through this service worker.
 *
 * ─── Update policy: auto-activate + network-first navigation ──────────────
 *
 * **SECURITY CHANGE (was: pin-on-install, opt-in upgrade).** The previous
 * model snapshotted the build into a versioned cache and served the app
 * CACHE-ONLY, refusing to upgrade until the user consented — the goal was
 * that a compromised origin could not silently replace the installed
 * bundle. In practice that model black-paged real users: on mobile, Cache
 * Storage gets partially evicted under storage pressure, so after a deploy
 * the surviving cached shell referenced hashed chunks the origin had
 * already rotated away. The cache-only chunk then 404'd on the network
 * fallback, the dynamic import threw, nothing hydrated — and because the
 * app never booted, the in-app "update available" / "reload" banners could
 * not render to rescue the user. (Reproduces as: blank page in a normal
 * tab, fine in a private window which has no service worker.)
 *
 * The model here — consent-gated AND eviction-safe, so no trade-off is needed:
 *   • install precaches best-effort but does NOT skipWaiting(): while a
 *     controller already exists, a freshly installed worker SITS IN "waiting"
 *     so the in-app UpdateBanner can offer "Load it now / Later" and the user
 *     upgrades on their own schedule — never mid-form, never mid-read.
 *     skipWaiting() fires only from the APPLY_UPDATE message (user consent).
 *   • navigations are network-first (fresh shell ⇒ its chunk names always
 *     exist on the origin), cached shell only as the OFFLINE fallback — THIS
 *     is the stuck-tab rescue: a full load always boots from a fresh shell,
 *     so a waiting (un-consented) worker can never strand anyone.
 *   • hashed/immutable assets stay cache-first and self-heal on eviction.
 *   • activate purges old caches and claims clients (after a consented
 *     skipWaiting, or on first install where there is no prior worker).
 *
 * No consent is given up: the origin cannot silently swap a user's running
 * bundle — an upgrade waits for the "Load it now" click (or a cold start, once
 * every tab on the old worker is closed). The backstop against a hostile
 * operator remains the chain-signed release manifest + the running-bundle
 * SHA-256 check (TamperAlertBanner / $stores/release) — defence-in-depth
 * inside the app, not a hard guarantee against a malicious bundle.
 *
 * ─── What does hit the network ───────────────────────────────────────────
 *
 *   • Data endpoints (/v1, /relay, /rss, /verify.json, /canary.txt) are
 *     never cached here — see isDynamicDataPath.
 *   • EVERY navigation (the HTML document) is NETWORK-FIRST, prerendered
 *     route or not; the cached copy is only the offline fallback.
 *   • Operator-replaceable brand assets are network-first (the stored copy
 *     only when the server does not answer, and never for the app's own
 *     ?fresh=1 read — the Blurt post): answerBrandRequest.
 *   • Other same-origin GETs (hashed chunks, /static) are cache-first and
 *     refetched on a miss.
 *
 * ─── Update UI ────────────────────────────────────────────────────────────
 *
 *   The message surface (`CHECK_UPDATE`, `APPLY_UPDATE`, `RELEASE_INFO`)
 *   drives UpdateBanner.svelte's "Load it now / Later" snackbar.
 *
 * ─── Reload stash key ─────────────────────────────────────────────────────
 *
 *   `RELOAD_STASH_PUT` / `RELOAD_STASH_TAKE` keep the key of a Remember-me
 *   session's encrypted reload stash in this worker's MEMORY (never in a
 *   cache or storage), for at most 30 s, handed out once — see
 *   $lib/auth/reloadStash.
 */

/// <reference lib="webworker" />
/// <reference types="@sveltejs/kit" />

import { build, files, prerendered, version } from '$service-worker';
import { sanitizeClickPath } from '$lib/notifications/sanitizeClickPath';
import {
	answerBrandRequest,
	answerServerCopyRequest,
	isDynamicDataPath,
	isBrandOverridablePath,
	wantsServerCopy
} from '$lib/net/dynamicPaths';
import { DEFAULT_BRAND_NAME, sanitizeBrandName } from '$lib/brand/brandName';
import { chatPushTabMessage, chatPeerMatches } from '$lib/notifications/chatThread';
import { ReloadStashKeys, SW_STASH_PUT, SW_STASH_TAKE } from '$lib/auth/reloadStash';
import { isSilencedAt, readSilenceState } from '$lib/notifications/silenceState';

declare const self: ServiceWorkerGlobalScope;

/**
 * Versioned cache key. SvelteKit's `version` is a build-time hash of the
 * output; a new deploy produces a new cache and the old one is purged on
 * activation (after user consent).
 */
const CACHE = `morphit-${version}`;

/** Longest the worker waits for the server's copy of an operator-replaceable
 *  brand file (logo, icons, manifest, brand.json, theme.css) before answering
 *  504 (theme.css: its stored copy) — see answerBrandRequest. */
const BRAND_REFRESH_TIMEOUT_MS = 30_000;

/**
 * Everything SvelteKit knows about shipping to the browser:
 *
 *   build        → hashed JS/CSS chunks (the app bundle)
 *   files        → /static/* (brand SVGs, icons, fonts, manifest)
 *   prerendered  → HTML for every SSG'd route (/, /faq, /orderbook, etc.)
 *
 * Concatenating these gives us an exhaustive list of every byte the
 * client needs to run fully offline.
 */
const PRECACHE_ASSETS: readonly string[] = [...build, ...files, ...prerendered];

/** Requests we never cache — writes, dynamic data, the SW itself. */
function isCacheable(req: Request): boolean {
	if (req.method !== 'GET') return false;
	const url = new URL(req.url);
	if (url.origin !== self.location.origin) return false;
	// The service worker file itself must not be cached by the service worker.
	if (url.pathname === '/service-worker.js') return false;
	// Dynamic same-origin data (indexer/relay API, feeds, verify.json,
	// canary) must NEVER be cache-first — a hit would pin stale bytes
	// (e.g. an operator's updated /v1/instance branding) until a hard
	// reload. These fall through to the network, where each caller's
	// own `cache:` directive governs freshness. See $lib/net/dynamicPaths.
	if (isDynamicDataPath(url.pathname)) return false;
	return true;
}

/** The page-bootstrap scripts the precached pages reference. */
const BOOT_SCRIPT_RE = /\/_app\/immutable\/boot\/[0-9a-f]{20}\.js/g;

async function precacheBootScripts(cache: Cache): Promise<void> {
	const boot = new Set<string>();
	for (const page of prerendered) {
		try {
			const res = await cache.match(page);
			if (res === undefined) continue;
			for (const m of (await res.text()).matchAll(BOOT_SCRIPT_RE)) boot.add(m[0]);
		} catch {
			/* one unreadable page must not stop the rest */
		}
	}
	await Promise.allSettled([...boot].map((u) => cache.add(u)));
}

self.addEventListener('install', (event: ExtendableEvent) => {
	event.waitUntil(
		(async () => {
			const cache = await caches.open(CACHE);
			// Best-effort precache: cache assets INDIVIDUALLY and tolerate
			// per-asset failures. `cache.addAll()` is atomic — a single 404
			// (e.g. a manifest entry that didn't deploy) rejects the whole
			// batch, the install fails, and users stay pinned to an older
			// worker. allSettled lets the rest of the bundle precache.
			await Promise.allSettled(PRECACHE_ASSETS.map((a) => cache.add(a)));
			// Each page's bootstrap lives in its own /_app/immutable/boot/ file
			// (the build moves it out of the HTML so the CSP needs no inline
			// script). Those files are made after this worker's asset list, so
			// read them off the pages just cached: every cached page must also
			// boot offline.
			await Promise.allSettled([precacheBootScripts(cache)]);
			// DO NOT skipWaiting() here. While a controller already exists, a
			// freshly installed worker must SIT IN "waiting" so the in-app
			// UpdateBanner can surface "Load it now / Later" and the user
			// upgrades on THEIR schedule — never auto-reloading them mid-form
			// or mid-read. skipWaiting() runs only from the APPLY_UPDATE message
			// handler below, i.e. after the user clicks "Load it now".
			//
			// This does NOT reintroduce the stale-shell black page that a
			// previous build added skipWaiting() to dodge — that rescue comes
			// from NETWORK-FIRST navigation (see the fetch handler), which
			// always refetches the shell from the origin on a full load, so its
			// hashed chunks can never point at rotated-away files. A waiting
			// worker also activates on its own once every tab on the old worker
			// is closed, so choosing "Later" still lands the update on the next
			// cold start.
		})()
	);
});

self.addEventListener('activate', (event: ExtendableEvent) => {
	event.waitUntil(
		(async () => {
			// Delete every cache not for this version.
			const keys = await caches.keys();
			await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
			await self.clients.claim();
		})()
	);
});

/**
 * A top-level navigation request has redirect mode "manual" — the
 * browser, not the SW, is meant to follow any redirect. Returning a
 * *followed* redirect response (`redirected === true`) for such a
 * request is a hard network error ("a redirected response was used for
 * a request whose redirect mode is not 'follow'") and the page fails
 * with ERR_FAILED. That can happen when a prerendered route got cached
 * during a deploy window in which the server briefly 301'd it (e.g. a
 * trailing-slash redirect). Rebuild any redirected response as a plain,
 * non-redirected one so the navigation still resolves. `opaqueredirect`
 * responses have `redirected === false`, so they pass through untouched
 * and the browser follows them normally.
 */
function cleanRedirect(res: Response): Response {
	if (!res.redirected) return res;
	return new Response(res.body, {
		status: res.status,
		statusText: res.statusText,
		headers: res.headers
	});
}

self.addEventListener('fetch', (event: FetchEvent) => {
	const req = event.request;

	// The phone's share menu hands a shop's bill to the installed app
	// (`share_target` in the manifest). Answered here, with the bill moved behind
	// the #: neither the POST nor the bill ever reaches the server. The page
	// reads and checks it ($lib/blurt/shopBill).
	if (req.method === 'POST' && new URL(req.url).pathname === '/pay') {
		event.respondWith(
			(async () => {
				const form = await req.formData().catch(() => new FormData());
				const shared = ['text', 'url', 'title']
					.map((k) => form.get(k))
					.filter((v): v is string => typeof v === 'string')
					.join(' ')
					.slice(0, 2000);
				return Response.redirect(
					new URL(`/pay#${encodeURIComponent(shared)}`, self.location.origin).href,
					303
				);
			})()
		);
		return;
	}

	// Pass through non-GET, cross-origin, and opt-outs.
	if (!isCacheable(req)) return;

	const url = new URL(req.url);

	event.respondWith(
		(async () => {
			const cache = await caches.open(CACHE);

			// ── Navigations (the HTML document) → NETWORK-FIRST ──────────
			// Always try the server first so the shell matches the deployed
			// version; its hashed chunks then resolve from cache (below) or
			// from the network on a miss. This is what prevents the
			// stale-shell / dead-chunk black page: after a deploy, a cached
			// old shell would reference chunk hashes the server has rotated
			// away — fetching the shell fresh guarantees the chunk names it
			// asks for actually exist on the origin. Offline (network throws):
			// fall back to the cached shell — exact route HTML first, then the
			// root — so the user still sees the app, never a browser error.
			if (req.mode === 'navigate') {
				try {
					// cache:'reload' forces the shell to come from the ORIGIN,
					// bypassing the browser HTTP cache, on every full navigation.
					// Network-first alone wasn't enough: a reload right after a
					// deploy could be answered from a stale HTTP-cached index.html,
					// which both reports the OLD version AND references chunk hashes
					// the origin has rotated away — so the update UI re-detected the
					// mismatch and re-offered ("Load it now twice" on mobile). This
					// is catch-protected: if the forced fetch throws (offline), we
					// still fall back to the cached shell below, never a browser
					// error. Hashed chunks stay cache-first (immutable).
					return cleanRedirect(await fetch(req, { cache: 'reload' }));
				} catch {
					const cached =
						(await cache.match(req, { ignoreSearch: true })) ??
						(await cache.match(url.pathname)) ??
						(await cache.match('/'));
					if (cached) return cleanRedirect(cached);
					return new Response('Offline — no cached copy of this page.', {
						status: 503,
						headers: { 'Content-Type': 'text/plain; charset=utf-8' }
					});
				}
			}

			// ── Operator-replaceable brand assets → NETWORK-FIRST ──────────
			// Per-instance branding (docs/BRANDING.md): the logo, favicon, app
			// icons, manifest, /brand/brand.json and /brand/theme.css keep their
			// URL when an operator brands or re-brands the site. The server's
			// copy whenever it answers, the stored one only offline — so no
			// visitor ever sees a look the site no longer has (v1.21.8; they were
			// stale-while-revalidate, and a visitor who had seen the site before
			// it was branded got Morphit's look for a whole page load).
			if (isBrandOverridablePath(url.pathname)) {
				// Bounded, so a hung server cannot hold the page (or keep the
				// worker alive); answerBrandRequest raises the bound to the
				// hidden-transport floor on a .onion/.i2p/.loki origin.
				return answerBrandRequest(req, {
					cache,
					fetch: (r, init) => fetch(r, init),
					timeoutMs: BRAND_REFRESH_TIMEOUT_MS
				});
			}

			// ── The page asked for the server's copy → NETWORK-FIRST ──────
			// A fetch() with cache 'no-cache' / 'reload' / 'no-store' (the
			// build-integrity check hashing index.html and this worker's own
			// file): a stored copy may be another release's, so it is used
			// only offline (vigilante.trading, 2026-10-30). Hashed files keep
			// cache-first: their name changes with their bytes, so a stored
			// copy is always right (and a reload re-downloads nothing).
			if (wantsServerCopy(req) && !url.pathname.startsWith('/_app/immutable/')) {
				return answerServerCopyRequest(req, { cache, fetch: (r) => fetch(r) });
			}

			// ── Everything else (hashed JS/CSS, /static/*) → CACHE-FIRST ──
			// These are content-addressed / immutable, so a cache hit is
			// always correct and fast. On a miss (first sight, or the entry
			// was evicted under storage pressure) fetch from the network and
			// repopulate the cache, so the precache SELF-HEALS after eviction
			// instead of leaving a hole that 404s.
			const hit = await cache.match(req, { ignoreSearch: true });
			if (hit) return hit;
			try {
				const fresh = await fetch(req);
				if (fresh.ok && fresh.status === 200) {
					event.waitUntil(cache.put(req, fresh.clone()).catch(() => {}));
				}
				return fresh;
			} catch {
				return new Response('Offline — resource unavailable.', {
					status: 503,
					headers: { 'Content-Type': 'text/plain; charset=utf-8' }
				});
			}
		})()
	);
});

/**
 * Message protocol with the running page.
 *
 *   page → SW: `{ type: 'CHECK_UPDATE' }`
 *     SW replies with `{ type: 'RELEASE_INFO', installed: version }`.
 *   page → SW: `{ type: 'APPLY_UPDATE' }`
 *     SW calls skipWaiting() so the waiting worker (with the new cache)
 *     takes over on the next navigation / reload.
 *
 *   page → SW: `{ type: 'RELOAD_STASH_PUT', id, key }` / `{ type:
 *     'RELOAD_STASH_TAKE', id }` + a MessagePort — the reload-stash key
 *     (see the header); TAKE replies `{ key }` (or `{ key: null }`) on the
 *     port.
 *
 * APPLY_UPDATE is sent only after the user clicked "Load it now".
 */
const reloadStashKeys = new ReloadStashKeys();

self.addEventListener('message', (event: ExtendableMessageEvent) => {
	const data = event.data;
	if (!data || typeof data.type !== 'string') return;

	if (data.type === SW_STASH_PUT) {
		reloadStashKeys.put(data.id, data.key, Date.now());
		return;
	}
	if (data.type === SW_STASH_TAKE) {
		const port = event.ports[0];
		const key = reloadStashKeys.take(data.id, Date.now());
		try {
			port?.postMessage({ key });
		} finally {
			key?.fill(0);
		}
		return;
	}

	if (data.type === 'CHECK_UPDATE') {
		event.source?.postMessage({ type: 'RELEASE_INFO', installed: version });
		return;
	}
	if (data.type === 'APPLY_UPDATE') {
		self.skipWaiting();
		return;
	}
});

// ─── Web Push ───────────────────────────────────
//
// `push` fires when the operator's relay delivers an encrypted
// payload via the browser's push service.  The web-push library
// on the relay side encrypts payloads per RFC 8291; the browser
// decrypts before raising this event, so we receive plaintext
// `event.data`.
//
// Payload shape (relay's PushSender):
//   {
//     title:      string,
//     body:       string,
//     category:   'order' | 'chat' | 'feedback',
//     clickPath:  string | null,   // path within instance origin
//     eventId:    string,           // queue-row id, dedup key
//     eventAt:    string            // ISO timestamp
//   }
//
// We never log payload content (privacy-preserving) and we never
// raise a notification for malformed payloads — silently dropping
// is safer than guessing wrong.
/** (The v1.5.0 rule — same thread, same ?order, focused tab — was
 *  replaced by the one below; v1.21.14 full chat audit doc fix.)
 *
 *  true when a tab is viewing a chat thread with the SAME
 *  PEER a chat push targets. While the user is actually chatting with that person
 *  there's no reason to pop a system notification for them, only for someone
 *  else who is trying to reach them. So we deliberately match on the PEER
 *  and ignore the ?order scope: a per-thread match would still interrupt you
 *  with the same person's message in a different order thread. A different peer
 *  never matches, so their notifications still come through. Locale-robust —
 *  compares the peer extracted from the `/chat/<peer>` segment, not the whole
 *  locale-prefixed pathname, so a push minted under one locale still suppresses
 *  for a tab browsing in another. */

/** v1.5.0 — extract the (peer, order) a chat push targets from its
 *  clickPath (/[lang]/chat/[peer]?order=[permlink]), so the badge-poke can
 *  tell tabs WHICH archived thread just woke and un-archive it immediately —
 *  without waiting ~irreversibility for the durable indexer to surface the
 *  message. Stays on-device (postMessage to same-origin tabs only). */
// chatThreadFromClickPath / chatPeerMatches now live in
// $lib/notifications/chatThread so the page can take a notification DOWN using
// exactly the rule the worker used to decide whether to put it UP.

/** The instance's brand name from the precached /brand/brand.json
 *  (docs/BRANDING.md); "Morphit" if it is absent or unreadable. Cache only —
 *  a push can arrive offline. Same validation as $lib/brand/brandName. */
async function cachedBrandName(): Promise<string> {
	try {
		const res = await caches.match('/brand/brand.json', { ignoreSearch: true });
		if (res) {
			const body: unknown = await res.json();
			const name =
				body !== null && typeof body === 'object'
					? sanitizeBrandName((body as { name?: unknown }).name)
					: null;
			if (name) return name;
		}
	} catch {
		/* fall through to the default */
	}
	return DEFAULT_BRAND_NAME;
}

self.addEventListener('push', (event: PushEvent) => {
	let payload: {
		title?: unknown;
		body?: unknown;
		category?: unknown;
		clickPath?: unknown;
		eventId?: unknown;
		eventAt?: unknown;
	};
	try {
		const text = event.data?.text();
		if (!text) return;
		payload = JSON.parse(text);
	} catch {
		// Malformed payload — drop silently.  Never log content.
		return;
	}

	// Fallback title = the instance's brand (docs/BRANDING.md). The indexer
	// always sends a localized title, so this only covers a malformed payload;
	// it reads the precached /brand/brand.json, never the network.
	const payloadTitle = typeof payload.title === 'string' ? payload.title : null;
	const body = typeof payload.body === 'string' ? payload.body : '';
	const category =
		payload.category === 'order' || payload.category === 'chat' || payload.category === 'feedback'
			? payload.category
			: 'order';
	const clickPath = typeof payload.clickPath === 'string' ? payload.clickPath : '/';
	const tag =
		typeof payload.eventId === 'string'
			? `morphit-${category}-${payload.eventId}`
			: `morphit-${category}`;

	event.waitUntil(
		(async () => {
			// v1.5.0 — suppress a redundant OS notification when a tab of this
			// device is already on a chat thread with this PEER (peer, not the
			// exact order thread) — open, whether focused or visible or not; see
			// the reasoning below.
			//
			// ALSO suppress the 'order' category. An order-SCOPED
			// chat message (someone messaging you from your order card) is sent with
			// category='order' — it carries the order signal and deep-links to
			// /chat/<peer> — NOT 'chat'. So while both parties were actively in the
			// SAME chatroom, every reply still popped an OS notification: the
			// suppression only ran for 'chat'. The fastchat badge poke below already
			// parses BOTH categories for exactly this reason; the suppression now
			// matches it. This only ever fires when an OPEN tab is on
			// /chat/<same-peer> (chatPeerMatches), so a true order-LIFECYCLE push —
			// which deep-links to the order page, not /chat/<peer> — never matches
			// and still notifies. Feedback always notifies. In-page badges are
			// unaffected — no regression.
			let activelyViewing = false;
			if (category === 'chat' || category === 'order') {
				try {
					const openWindows = await self.clients.matchAll({
						type: 'window',
						includeUncontrolled: true
					});
					// HAVING THE THREAD OPEN IS THE SIGNAL; visibility is
					// not. A later change extended this to the 'order' category and the maintainer STILL got a
					// pop on every reply, because the surviving
					// `visibilityState === 'visible'` gate fails in the ordinary case: two
					// participants in one conversation are, on any single machine, two tabs
					// — and only ONE tab can be 'visible' at a time, so the other was
					// judged "not looking" and notified, every message, mid-conversation.
					// The same gate misfires whenever someone reads on their phone while a
					// desktop tab holds the thread.
					//
					// The maintainer's rule: "if both users are in the same chatroom with each other,
					// then there is no need to keep giving each user a system notification
					// … of course if some other user is pinging me … I definitely want to
					// get notified then, but not notified about the guy I am already
					// chatting with." So: an OPEN /chat/<peer> client suppresses that
					// peer's chat pushes. Every other peer, and every order-lifecycle or
					// feedback push, still notifies normally.
					//
					// SCOPE OF THE TRADE-OFF, stated plainly: a tab left open on a thread
					// and abandoned will not raise an OS notification for THAT peer on
					// THAT device. Suppression is per-device (each SW decides on its own
					// clients), so a phone with the thread closed still notifies; the
					// in-page badge, the inbox card and the unread count are all
					// untouched. Missing a chat ping you have on screen is the cost of not
					// being buzzed about the message you are already reading.
					activelyViewing = openWindows.some((c) => chatPeerMatches(c.url, clickPath));
				} catch {
					// matchAll unavailable — default to showing the notification.
				}
			}
			if (!activelyViewing) {
				// Quiet hours / "Silence everything" (recorded by the page): the
				// notification still has to be shown — a browser shows a generic
				// one of its own when a push shows none — but silent.
				const silence = await readSilenceState();
				const silent = silence !== null && isSilencedAt(silence, new Date());
				await self.registration.showNotification(payloadTitle ?? (await cachedBrandName()), {
					body,
					tag, // dedup key — same eventId across devices doesn't double-notify
					data: { clickPath, category },
					silent,
					// `requireInteraction: false` so notifications auto-dismiss
					// after the OS-default window; "loud about orders, silent
					// about chat noise" is governed at the relay side by the
					// per-category enqueue, not by SW config.
					requireInteraction: false
				});
			}

			// fast badge. The SW is NOT throttled, so on every push we
			// poke every open Morphit tab to repaint its in-page unread badges
			// (favicon + avatar dots) immediately, even a backgrounded tab whose
			// own EventSource/poll the browser has throttled. This is the
			// Element-style "badge an inactive tab" behaviour. Metadata only
			// (the category), never the notification content.
			try {
				const tabs = await self.clients.matchAll({
					type: 'window',
					includeUncontrolled: true
				});
				// v1.7.5 — parse for BOTH chat-ish categories, not just 'chat'.
				//
				// This was the other half of the maintainer's ~1-minute dark badge, and the two
				// halves were a perfect inversion: the server sets category='order'
				// for an order-scoped message — and THAT is the clickPath that
				// carries the peer — while category='chat' went with `/en/chat`,
				// which carried none. So the branch that had the peer was never
				// parsed, and the branch that was parsed had no peer. Every chat push
				// therefore reached the page with no thread, the page's
				// `if (data.peer)` guard dropped it, and the whole v1.5.5/cp474 fast
				// badge + archived-resurrect path was dead code in production.
				//
				// Both categories name a chat thread; only the ?order scope differs.
				// v1.24.1 — with the message's own time (chatPushTabMessage).
				const tabMessage = chatPushTabMessage(category, clickPath, payload.eventAt);
				for (const client of tabs) client.postMessage(tabMessage);
			} catch {
				// Best-effort; the notification already showed.
			}

			// OS app-badge for an installed PWA (dock / taskbar / home
			// screen). A focused page sets the precise count itself; setting a
			// generic badge here keeps it prompt while backgrounded. Guarded —
			// the Badging API is not in every browser's service worker scope.
			try {
				const nav = self.navigator as unknown as {
					setAppBadge?: () => Promise<void>;
				};
				if (typeof nav.setAppBadge === 'function') {
					await nav.setAppBadge();
				}
			} catch {
				// Badging unsupported — ignore.
			}
		})()
	);
});

// Open or focus a Morphit tab at the notification's clickPath.
self.addEventListener('notificationclick', (event: NotificationEvent) => {
	event.notification.close();

	const data = event.notification.data as { clickPath?: unknown } | undefined;

	// SECURITY: clickPath comes from the push payload,
	// which the operator's relay generates.  A malicious or
	// compromised operator could craft `clickPath: '//evil.com/'`
	// (protocol-relative URL) — `new URL(path, origin)` would then
	// resolve to a cross-origin URL, and `clients.openWindow()`
	// would open the user's browser at the attacker URL.
	// Same risk with `javascript:` schemes, `data:` URLs, etc.
	//
	// The sanitizer below resolves the input and rejects anything
	// not resolving to our own http(s) origin — including a path such
	// as `/.//evil.com` that only turns cross-origin when resolved a
	// second time, as on the next line — falling back to '/'.
	// Neither `WindowClient.navigate()` (it navigates, then resolves
	// null for a cross-origin result) nor `clients.openWindow()`
	// refuses a cross-origin URL, so this check is the only defense
	// against the operator-phishing primitive.
	//
	// Sanitizer is extracted to $lib/notifications/sanitizeClickPath
	// so the validation logic can be unit-tested.
	const safePath = sanitizeClickPath(data?.clickPath, self.location.origin);
	const targetUrl = new URL(safePath, self.location.origin).toString();

	event.waitUntil(
		(async () => {
			const clientList = await self.clients.matchAll({
				type: 'window',
				includeUncontrolled: true
			});
			// Prefer an already-open Morphit tab.  Focus it and
			// navigate it to the target URL.
			for (const client of clientList) {
				const url = new URL(client.url);
				if (url.origin === self.location.origin) {
					await (client as WindowClient).focus();
					await (client as WindowClient).navigate(targetUrl);
					return;
				}
			}
			// No open tab — open a new one.
			await self.clients.openWindow(targetUrl);
		})()
	);
});

export {};
