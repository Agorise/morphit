// @vitest-environment jsdom
/** The notice for an account that got new keys elsewhere (v1.24.18). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

const h = vi.hoisted(() => ({
	path: '/en/orderbook',
	keys: (() => null) as () => unknown,
	asked: 0
}));
vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));
vi.mock('$app/stores', async () => {
	const { readable } = await import('svelte/store');
	return {
		page: readable({ data: { lang: 'en' }, url: new URL('https://x.test/') }, (set) => {
			set({ data: { lang: 'en' }, url: new URL('https://x.test' + h.path) });
		})
	};
});
vi.mock('svelte-i18n', async () => {
	const { readable } = await import('svelte/store');
	return {
		_: readable(
			(k: string, o?: { values?: Record<string, string> }) =>
				k + (o?.values ? ' ' + Object.values(o.values).join(' ') : '')
		)
	};
});
vi.mock('$stores/identity', async () => {
	const { writable } = await import('svelte/store');
	return { liveIdentity: writable(null) };
});
vi.mock('$blurt/ops/profile', async () => {
	const { writable } = await import('svelte/store');
	return { blurtAccountName: writable(null) };
});
// jsdom's byte arrays are not libsodium's; the real format is proved in
// sessionKeyStanding.test.ts.
vi.mock('$crypto/keygen', () => ({ formatPublicKeyBLT: async (k: Uint8Array) => 'BLT' + k[0] }));
vi.mock('$blurt/accountKeys', () => ({
	fetchAccountKeys: async () => {
		h.asked++;
		return h.keys();
	}
}));

import { liveIdentity } from '$stores/identity';
import { blurtAccountName } from '$blurt/ops/profile';
import Banner from './KeysChangedBanner.svelte';

const live = liveIdentity as unknown as { set(v: unknown): void };
const name = blurtAccountName as unknown as { set(v: string | null): void };

const OLD = 1;
const NEW = 2;
let view: ReturnType<typeof mount> | null = null;

/** The account's keys: `posting` lists these; the other roles are its own. */
const authorities = (...posting: number[]) => {
	const auth = (...ids: number[]) => ({
		weight_threshold: 1,
		account_auths: [],
		key_auths: ids.map((i) => ['BLT' + i, 1])
	});
	return { owner: auth(91), active: auth(92), posting: auth(...posting), memo_key: 'BLT93' };
};
async function shown(): Promise<HTMLElement | null> {
	live.set(null);
	const target = document.createElement('div');
	document.body.append(target);
	view = mount(Banner, { target });
	live.set({ posting: { publicKey: new Uint8Array([OLD]) } });
	name.set('alice');
	await vi.waitFor(() => expect(h.asked).toBeGreaterThan(0), { timeout: 5_000 });
	// The answer is in; what follows is promises only, then one render.
	for (let i = 0; i < 20; i++) await Promise.resolve();
	flushSync();
	return target.querySelector<HTMLElement>('[data-testid="keys-changed-banner"]');
}

beforeEach(() => {
	h.path = '/en/orderbook';
	h.asked = 0;
});
afterEach(() => {
	if (view) unmount(view);
	view = null;
	live.set(null);
	name.set(null);
	document.body.innerHTML = '';
});

describe('KeysChangedBanner', () => {
	it('the account has other keys now: says so, and leads to signing in with them', async () => {
		h.keys = () => authorities(NEW);
		const banner = await shown();
		expect(banner?.textContent).toContain('keys_changed.heading alice');
		expect(banner?.querySelector('a')?.getAttribute('href')).toBe('/en/onboarding/import');
	});
	it('silent while the key is one of the account’s, alone or beside another', async () => {
		h.keys = () => authorities(OLD);
		expect(await shown()).toBeNull();
		unmount(view!);
		h.asked = 0;
		h.keys = () => authorities(NEW, OLD);
		expect(await shown()).toBeNull();
	});
	it('silent when it could not find out', async () => {
		h.keys = () => {
			throw new Error('502');
		};
		expect(await shown()).toBeNull();
		unmount(view!);
		h.asked = 0;
		h.keys = () => null;
		expect(await shown()).toBeNull();
	});
	it('silent on the page where the new keys are typed in', async () => {
		h.path = '/en/onboarding/import';
		h.keys = () => authorities(NEW);
		expect(await shown()).toBeNull();
	});
});
