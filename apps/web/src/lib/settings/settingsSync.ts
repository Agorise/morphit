/**
 * settingsSync — mirror the user's device-local settings to chain (v1.5.0),
 * modeled on chatFolders.ts.
 *
 * On sign-in we FETCH + DECRYPT the on-chain settings blob and APPLY it to the
 * local stores; on any subsequent settings change we AGGREGATE the local stores
 * and schedule a debounced ENCRYPTED broadcast. Encrypted with a posting-key-
 * derived key, so the operator only ever stores an opaque blob.
 *
 * Best-effort: a failed broadcast never breaks the app; the local stores keep
 * the change this session. A `ready` gate ensures the initial restore (and the
 * initial subscribe fire) never echo straight back out as a broadcast, and
 * nothing is published until the on-chain blob has been READ: a failed read
 * leaves the local stores as they are, keeps broadcasts off and retries. (A
 * blob is the whole settings state, so publishing before reading it would
 * replace every device's settings with whatever this one holds.)
 *
 * v1.24.18 — the one blob that is never going to be read: the account got new
 * keys (perhaps in PalmPay, which opens with the same 12 words) and the blob is
 * locked with the old one. It counted as a failed read, so that person's
 * settings were never saved again, silently. Once the chain confirms that this
 * session's key IS the account's, the device's settings stand and the next
 * change is saved, locked with the new key.
 */
import { get } from 'svelte/store';
import { identity } from '$stores/identity';
import { getUserBlurtAccount } from '$blurt/ops/profile';
import { getUserSettings } from '$lib/indexer/client';
import { decryptSettingsState } from '$lib/settings/settingsCrypto';
import { broadcastSettings, type UserSettingsState } from '$blurt/ops/settings';
import {
	userPreferences,
	setPreference,
	clearPreferences,
	getPreferencesSnapshot,
	type UserPreferences
} from '$stores/userPreferences';
import { hiddenAccounts, hideAccount, clearAllHidden } from '$lib/utils/hiddenAccounts';
import {
	notificationPrefs,
	setCategory,
	setChannel,
	setPushPrivacy,
	setQuietHours,
	resetNotificationPrefsToDefaults,
	type NotificationPrefs
} from '$lib/notifications/preferences';
import {
	crossPageTradeEventsEnabled,
	enableCrossPageTradeEvents,
	disableCrossPageTradeEvents
} from '$lib/notifications/crossPageTradeEvents';
import {
	firstTradeAnnounce,
	orderBlogDefault,
	setFirstTradeAnnounce,
	setOrderBlogDefault
} from '$lib/utils/syndicationPrefs';

/** Coalesce rapid consecutive settings edits into a single broadcast. */
const BROADCAST_DEBOUNCE_MS = 4000;

function isObj(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// No broadcasts until the initial on-chain restore has completed, so the
// restore's own store writes (and each store's initial subscribe fire) don't
// echo back out as a broadcast.
let ready = false;
let broadcastTimer: ReturnType<typeof setTimeout> | null = null;

/** The account whose settings the mirrored stores hold (this session). */
let restoredFor: string | null = null;

/** Waits before re-reading the blob after a failed read. */
const RETRY_DELAYS_MS = [5_000, 15_000, 45_000, 120_000] as const;

/** Read the current local settings into the on-chain blob shape. Sections are
 *  added here as each settings surface is wired into the mirror. */
function aggregate(): UserSettingsState {
	const n = get(notificationPrefs);
	return {
		// v1.8.11 — syndication joins the mirror. The blob shape has reserved a
		// `syndication` slot since v1.5.0 but nothing ever filled it, so these
		// two account-level opt-ins lived only in GLOBAL localStorage keys:
		// they leaked between accounts on a shared browser and did not follow
		// the user to a new one, unlike every other setting on that screen.
		syndication: {
			firstTradeAnnounce: get(firstTradeAnnounce),
			orderBlogDefault: get(orderBlogDefault)
		},
		preferences: getPreferencesSnapshot(),
		hidden: [...get(hiddenAccounts)],
		notifications: {
			categories: n.categories,
			channels: n.channels,
			pushPrivacy: n.pushPrivacy,
			quietHours: n.quietHours
			// mutedUntil excluded — a transient kill-switch, not a synced preference.
		},
		privacy: {
			crossPageTradeEvents: get(crossPageTradeEventsEnabled)
			// "Shared-address history" is device-only by design (the addresses
			// never leave the browser) — deliberately NOT mirrored.
		}
		// syndication (Blurt.media / Nostr URLs) lives in the on-chain profile
		// json_metadata — already synced there, so not mirrored here.
	};
}

async function broadcastNow(): Promise<void> {
	const id = get(identity);
	if (id.state !== 'unlocked') return;
	try {
		await broadcastSettings(id.live, aggregate());
	} catch {
		/* best-effort — the local stores keep the change this session */
	}
}

function scheduleBroadcast(): void {
	if (!ready) return;
	if (broadcastTimer !== null) clearTimeout(broadcastTimer);
	broadcastTimer = setTimeout(() => {
		broadcastTimer = null;
		void broadcastNow();
	}, BROADCAST_DEBOUNCE_MS);
}

/** Apply a decrypted on-chain settings blob to the local stores. Runs with
 *  `ready === false` so these writes never trigger a re-broadcast. Every field
 *  is validated + optional — an absent/garbage section leaves the device value
 *  untouched. */
/**
 * Return every mirrored store to factory defaults.
 *
 * v1.8.11 — THE BUG THIS FIXES. `applyRestored` below only ever applies
 * the fields a blob actually CONTAINS, and it is only reached when a blob
 * exists at all. So an account that has never broadcast its settings — a brand
 * new one, or one that simply hasn't changed anything yet — restored NOTHING,
 * and these device-local stores silently kept whatever the PREVIOUS account
 * left in them. `morphit.userPreferences.v1` is not even account-scoped, so
 * the maintainer watched his @tester3 region ("Your place or mine, whatever.") appear in
 * a fresh @testowner session.
 *
 * Resetting FIRST makes "nothing on chain" mean factory defaults rather than
 * "inherit the last person". It also fixes the subtler PARTIAL case: a blob
 * holding only `preferences` used to leave the previous account's notification
 * settings and hidden-account list untouched.
 *
 * Called inside the `ready` gate, so these writes never echo back out as a
 * broadcast and cannot overwrite the on-chain blob with defaults. Called only
 * once the blob has been READ (or when the session's account changes): a
 * failed read must not wipe this device's settings.
 */
function resetMirroredStores(): void {
	clearPreferences();
	clearAllHidden();
	resetNotificationPrefsToDefaults();
	// Cross-page trade events default to OFF: it is a privacy-affecting
	// convenience, so a fresh account must opt IN rather than inherit an
	// opt-in it never made.
	disableCrossPageTradeEvents();
	// Both syndication opt-ins default OFF. They publish on the user's behalf,
	// so a fresh account must opt IN rather than inherit an opt-in it never
	// made — the same reasoning as cross-page trade events above.
	setFirstTradeAnnounce(false);
	setOrderBlogDefault(false);
}

function applyRestored(state: UserSettingsState): void {
	if (state.preferences && typeof state.preferences === 'object') {
		const p = state.preferences as Partial<UserPreferences>;
		if (typeof p.fiat === 'string') setPreference('fiat', p.fiat);
		if (typeof p.region === 'string') setPreference('region', p.region);
	}
	if (Array.isArray(state.hidden)) {
		clearAllHidden();
		for (const a of state.hidden) {
			if (typeof a === 'string' && a.length > 0) hideAccount(a);
		}
	}
	if (isObj(state.notifications)) {
		const n = state.notifications;
		const cats = isObj(n.categories) ? n.categories : {};
		for (const k of ['order', 'chat', 'feedback'] as const) {
			if (typeof cats[k] === 'boolean') setCategory(k, cats[k] as boolean);
		}
		const chans = isObj(n.channels) ? n.channels : {};
		for (const k of ['native', 'push', 'audio', 'vibrate'] as const) {
			if (typeof chans[k] === 'boolean') setChannel(k, chans[k] as boolean);
		}
		if (n.pushPrivacy === 'standard' || n.pushPrivacy === 'off') {
			setPushPrivacy(n.pushPrivacy);
		}
		if (isObj(n.quietHours)) {
			const q = n.quietHours;
			const patch: Partial<NotificationPrefs['quietHours']> = {};
			if (typeof q.enabled === 'boolean') patch.enabled = q.enabled;
			if (typeof q.from === 'string') patch.from = q.from;
			if (typeof q.to === 'string') patch.to = q.to;
			setQuietHours(patch);
		}
	}
	if (isObj(state.syndication)) {
		const sy = state.syndication;
		if (typeof sy.firstTradeAnnounce === 'boolean') setFirstTradeAnnounce(sy.firstTradeAnnounce);
		if (typeof sy.orderBlogDefault === 'boolean') setOrderBlogDefault(sy.orderBlogDefault);
	}
	if (isObj(state.privacy)) {
		const pv = state.privacy;
		if (typeof pv.crossPageTradeEvents === 'boolean') {
			if (pv.crossPageTradeEvents) enableCrossPageTradeEvents();
			else disableCrossPageTradeEvents();
		}
	}
}

/**
 * Start the settings mirror for the signed-in user: fetch + apply the on-chain
 * blob, then watch the local stores and broadcast (debounced) on change.
 * Returns a teardown. Intended to be started once per session (e.g. from the
 * root layout when unlocked).
 */
export function initSettingsSync(): () => void {
	// Watch every mirrored store. Changes AFTER the restore schedule a
	// broadcast; the initial subscribe fire + the restore's writes are gated
	// out by `ready`.
	const unsubs = [
		userPreferences.subscribe(() => scheduleBroadcast()),
		hiddenAccounts.subscribe(() => scheduleBroadcast()),
		notificationPrefs.subscribe(() => scheduleBroadcast()),
		crossPageTradeEventsEnabled.subscribe(() => scheduleBroadcast()),
		firstTradeAnnounce.subscribe(() => scheduleBroadcast()),
		orderBlogDefault.subscribe(() => scheduleBroadcast())
	];

	let stopped = false;
	let retryTimer: ReturnType<typeof setTimeout> | null = null;

	/** Read + apply the blob. True once it was read (applied, or there is
	 *  none); false when the read or the decryption failed. */
	async function restore(): Promise<boolean> {
		const id = get(identity);
		const account = getUserBlurtAccount();
		if (id.state !== 'unlocked' || !account) return false;
		// Another account in this session: its settings must not stay on screen
		// for this one, whatever the read does. (Still no broadcast.)
		if (restoredFor !== null && restoredFor !== account) {
			resetMirroredStores();
			restoredFor = null;
		}
		try {
			const r = await getUserSettings(account);
			if (!r.ok) return r.code === 'not_found' ? (resetAfterRead(account), true) : false;
			if (r.data.enc === null) {
				// Never saved: factory defaults, not the previous account's values.
				resetAfterRead(account);
				return true;
			}
			const state = await decryptSettingsState(id.live.posting.privateKey, account, r.data.enc);
			if (state === null || typeof state !== 'object') {
				return await lockedWithAnOldKey(id.live.posting.publicKey, account);
			}
			// Clear first: a partial blob must not inherit the other sections.
			resetMirroredStores();
			applyRestored(state as UserSettingsState);
			restoredFor = account;
			return true;
		} catch {
			return false;
		}
	}

	/** The blob does not open: true when that is for good (see the header).
	 *  Throws when the chain could not be asked: a failed read, tried again. */
	async function lockedWithAnOldKey(publicKey: Uint8Array, account: string): Promise<boolean> {
		const { sessionKeyStanding } = await import('$blurt/sessionKeyStanding');
		if ((await sessionKeyStanding(publicKey, account)) !== 'current') return false;
		restoredFor = account;
		return true;
	}

	function resetAfterRead(account: string): void {
		resetMirroredStores();
		restoredFor = account;
	}

	async function attempt(n: number): Promise<void> {
		const ok = await restore();
		if (stopped) return;
		if (ok) {
			ready = true;
			return;
		}
		// Not read: keep this device's settings and keep broadcasts off.
		const delay = RETRY_DELAYS_MS[n];
		if (delay === undefined) return;
		retryTimer = setTimeout(() => {
			retryTimer = null;
			void attempt(n + 1);
		}, delay);
	}

	void attempt(0);

	return () => {
		stopped = true;
		for (const u of unsubs) u();
		if (broadcastTimer !== null) {
			clearTimeout(broadcastTimer);
			broadcastTimer = null;
		}
		if (retryTimer !== null) {
			clearTimeout(retryTimer);
			retryTimer = null;
		}
		ready = false;
	};
}
