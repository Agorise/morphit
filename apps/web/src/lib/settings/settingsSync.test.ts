// @vitest-environment jsdom
/**
 * The settings mirror never publishes settings it has not read: a
 * failed read of the on-chain blob leaves this device's settings as they are
 * and blocks broadcasts until a read succeeds (retried), instead of resetting
 * them to defaults and publishing those for every device.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));

const sent: { hidden: string[] }[] = [];
let settingsReply: () => unknown = () => ({ ok: false, code: 'timeout', message: 'timeout' });
vi.mock('$stores/identity', async () => {
	const { writable } = await import('svelte/store');
	return {
		identity: writable({
			state: 'unlocked',
			live: { posting: { privateKey: new Uint8Array(32), publicKey: new Uint8Array(33) } }
		})
	};
});
vi.mock('$blurt/ops/profile', () => ({ getUserBlurtAccount: () => 'alice' }));
vi.mock('$lib/indexer/client', () => ({ getUserSettings: async () => settingsReply() }));
vi.mock('$lib/settings/settingsCrypto', () => ({
	/** 'locked with another key': what the old posting key encrypted. */
	decryptSettingsState: async (_k: unknown, _a: unknown, enc: string) =>
		enc === 'locked with another key' ? null : JSON.parse(enc)
}));
let standing: () => string = () => 'current';
vi.mock('$blurt/sessionKeyStanding', () => ({ sessionKeyStanding: async () => standing() }));
vi.mock('$blurt/ops/settings', () => ({
	broadcastSettings: async (_live: unknown, state: { hidden: string[] }) => {
		sent.push(state);
		return { block_num: 1, trx_id: 'x' };
	}
}));

import { get } from 'svelte/store';
import { initSettingsSync } from './settingsSync';
import { clearAllHidden, hideAccount, hiddenAccounts } from '$lib/utils/hiddenAccounts';
import { setPreference } from '$stores/userPreferences';

beforeEach(() => {
	sent.length = 0;
	vi.useFakeTimers();
	clearAllHidden();
	hideAccount('scammer1');
	hideAccount('scammer2');
});
afterEach(() => vi.useRealTimers());

describe('settingsSync', () => {
	it('a failed read keeps local settings and publishes nothing', async () => {
		settingsReply = () => ({ ok: false, code: 'timeout', message: 'timeout' });
		const stop = initSettingsSync();
		await vi.advanceTimersByTimeAsync(100);
		expect([...get(hiddenAccounts)].sort()).toEqual(['scammer1', 'scammer2']);
		setPreference('fiat', 'EUR');
		await vi.advanceTimersByTimeAsync(5_000);
		expect(sent).toEqual([]);
		stop();
	});

	it('the read is retried; once it succeeds the restored settings are what gets published', async () => {
		let calls = 0;
		settingsReply = () => {
			calls++;
			return calls < 2
				? { ok: false, code: 'timeout', message: 'timeout' }
				: {
						ok: true,
						data: { enc: JSON.stringify({ hidden: ['scammer1', 'scammer2', 'spammer3'] }) }
					};
		};
		const stop = initSettingsSync();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(calls).toBeGreaterThanOrEqual(2);
		expect([...get(hiddenAccounts)].sort()).toEqual(['scammer1', 'scammer2', 'spammer3']);
		setPreference('fiat', 'EUR');
		await vi.advanceTimersByTimeAsync(5_000);
		expect(sent.at(-1)?.hidden.sort()).toEqual(['scammer1', 'scammer2', 'spammer3']);
		stop();
	});

	it('new keys (v1.24.18): what the old key locked cannot be read; settings are saved again', async () => {
		standing = () => 'current';
		settingsReply = () => ({ ok: true, data: { enc: 'locked with another key' } });
		const stop = initSettingsSync();
		await vi.advanceTimersByTimeAsync(100);
		// What this device holds stays, and nothing goes out by itself.
		expect([...get(hiddenAccounts)].sort()).toEqual(['scammer1', 'scammer2']);
		await vi.advanceTimersByTimeAsync(200_000);
		expect(sent).toEqual([]);
		hideAccount('spammer3');
		await vi.advanceTimersByTimeAsync(5_000);
		expect(sent.at(-1)?.hidden.sort()).toEqual(['scammer1', 'scammer2', 'spammer3']);
		stop();
	});

	it('…but not from a session whose own key is the old one, or while that is not known', async () => {
		for (const answer of [
			() => 'replaced',
			() => 'unknown',
			() => {
				throw new Error('502');
			}
		]) {
			standing = answer;
			settingsReply = () => ({ ok: true, data: { enc: 'locked with another key' } });
			const stop = initSettingsSync();
			await vi.advanceTimersByTimeAsync(200_000);
			hideAccount('spammer3');
			await vi.advanceTimersByTimeAsync(5_000);
			expect(sent).toEqual([]);
			stop();
		}
	});

	// Whatever is saved here stays on the chain for good, locked only with the
	// posting key: if that ever leaks, all of it is read. So a new field is a
	// decision: preferences and switches only, never a key, a password, an
	// address or a link to one.
	it('holds these fields and no others', async () => {
		settingsReply = () => ({ ok: true, data: { enc: null } });
		const stop = initSettingsSync();
		await vi.advanceTimersByTimeAsync(100);
		setPreference('fiat', 'EUR');
		setPreference('region', 'Lisbon');
		hideAccount('spammer3');
		await vi.advanceTimersByTimeAsync(5_000);
		const paths = (o: unknown, at = ''): string[] =>
			typeof o === 'object' && o !== null && !Array.isArray(o)
				? Object.entries(o).flatMap(([k, v]) => paths(v, at ? `${at}.${k}` : k))
				: [at];
		expect(paths(sent.at(-1)).sort()).toEqual([
			'hidden',
			'notifications.categories.chat',
			'notifications.categories.feedback',
			'notifications.categories.order',
			'notifications.channels.audio',
			'notifications.channels.native',
			'notifications.channels.push',
			'notifications.channels.vibrate',
			'notifications.pushPrivacy',
			'notifications.quietHours.enabled',
			'notifications.quietHours.from',
			'notifications.quietHours.to',
			'preferences.fiat',
			'preferences.region',
			'privacy.crossPageTradeEvents',
			'syndication.firstTradeAnnounce',
			'syndication.orderBlogDefault'
		]);
		stop();
	});

	it('an account with no blob yet starts from defaults (nothing inherited)', async () => {
		settingsReply = () => ({ ok: true, data: { enc: null } });
		const stop = initSettingsSync();
		await vi.advanceTimersByTimeAsync(100);
		expect([...get(hiddenAccounts)]).toEqual([]);
		stop();
	});
});
