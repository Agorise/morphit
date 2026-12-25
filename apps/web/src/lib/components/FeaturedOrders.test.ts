// @vitest-environment jsdom
/**
 * Featured order cards (v1.24.13): the Message button ordinary orderbook cards
 * have, under the same rule (not on your own order, nor a poster you blocked or
 * hid), the expiry and price on the badge's row, and the title using the
 * card's whole width. The badge's sparkle is decoration only.
 *
 * `_` is the identity, so texts are asserted by key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readable, writable } from 'svelte/store';

vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));
vi.mock('$app/stores', () => ({
	page: readable({ data: { lang: 'en' }, params: { lang: 'en' }, url: new URL('http://x/en') })
}));
vi.mock('svelte-i18n', async (orig) => ({
	...((await orig()) as object),
	_: readable((k: string) => k),
	locale: readable('en')
}));
const env = vi.hoisted(() => ({
	me: null as string | null,
	views: [] as string[],
	blocked: null as unknown as { set: (s: Set<string>) => void },
	hidden: null as unknown as { set: (s: Set<string>) => void }
}));
vi.mock('$blurt/ops/profile', async (orig) => ({
	...((await orig()) as object),
	getUserBlurtAccount: () => env.me
}));
vi.mock('$lib/chat/blocks', () => {
	const s = writable(new Set<string>());
	env.blocked = s;
	return { blockedAccounts: s, loadBlocks: async () => {} };
});
vi.mock('$lib/utils/hiddenAccounts', () => {
	const s = writable(new Set<string>());
	env.hidden = s;
	return { hiddenAccounts: s };
});
vi.mock('$lib/orders/views', () => ({
	recordOrderView: async (a: string, p: string) => void env.views.push(`${a}/${p}`)
}));
vi.mock('$lib/indexer/profileCache', async (orig) => ({
	...((await orig()) as object),
	getProfilesBatch: async (a: string[]) => new Map(a.map((x) => [x, null]))
}));
const DAY = 86_400_000;
vi.mock('$lib/indexer/client', async (orig) => ({
	...((await orig()) as object),
	getFeaturedOrderbook: async () => ({
		ok: true,
		data: {
			max_slots: 3,
			featured: [
				{
					order: {
						account: 'Ann',
						permlink: 'o 1',
						side: 'sell',
						asset: 'XMR',
						fiat_currency: 'USD',
						amount_min: 10,
						amount_max: 100,
						price_model: { kind: 'spread', percent: 3 },
						location_region: null,
						payment_methods: ['zelle'],
						terms: null,
						status: 'live',
						created_at: new Date(Date.now() - DAY).toISOString(),
						updated_at: new Date(Date.now() - DAY).toISOString(),
						expires_at: new Date(Date.now() + 9 * DAY).toISOString()
					},
					bid: {}
				}
			]
		}
	})
}));

const apps: unknown[] = [];
beforeEach(() => {
	env.me = null;
	env.views.length = 0;
	env.blocked?.set(new Set());
	env.hidden?.set(new Set());
});
afterEach(async () => {
	const { unmount } = await import('svelte');
	for (const a of apps.splice(0)) await unmount(a as never);
	document.body.innerHTML = '';
});
async function render(): Promise<HTMLElement> {
	const { mount, flushSync } = await import('svelte');
	const { default: FeaturedOrders } = await import('./FeaturedOrders.svelte');
	const target = document.createElement('div');
	document.body.appendChild(target);
	apps.push(mount(FeaturedOrders, { target, props: { variant: 'stack' } }));
	await vi.waitFor(() => {
		flushSync();
		expect(target.querySelector('[data-testid="featured-badge"]')).not.toBeNull();
	});
	return target;
}
const chatLinks = (t: HTMLElement): HTMLAnchorElement[] => [
	...t.querySelectorAll<HTMLAnchorElement>('a[href*="/chat/"]')
];

describe('Message button on a featured card', () => {
	it('signed out: there, on desktop and on phones, for this very order', async () => {
		const t = await render();
		expect(chatLinks(t).map((a) => a.getAttribute('href'))).toEqual([
			'/en/chat/Ann?order=o%201',
			'/en/chat/Ann?order=o%201'
		]);
		chatLinks(t)[0]!.addEventListener('click', (e) => e.preventDefault());
		chatLinks(t)[0]!.click();
		expect(env.views).toEqual(['Ann/o 1']);
	});

	it('not on your own order', async () => {
		env.me = 'Ann';
		expect(chatLinks(await render())).toEqual([]);
	});

	it.each(['blocked', 'hidden'] as const)('not for a poster you have %s', async (how) => {
		const t = await render();
		expect(chatLinks(t).length).toBe(2);
		env[how].set(new Set(['ann']));
		(await import('svelte')).flushSync();
		expect(chatLinks(t)).toEqual([]);
	});
});

describe('the featured card', () => {
	it('keeps no space free beside its title: the expiry and price are on the row above', async () => {
		const t = await render();
		expect(t.querySelector('h3')!.className).not.toContain('pr-36');
		const row = t.querySelector('[data-testid="card-facts"]')!;
		expect(row.className).toContain('flex-row-reverse');
		expect(row.querySelector('.order-expiry-chip')).not.toBeNull();
		expect(row.textContent).toContain('orderbook.price_model');
		expect(row.querySelector('a')).toBeNull();
	});

	it('the badge says its word and nothing else, and lets clicks through to the card', async () => {
		const badge = (await render()).querySelector<HTMLElement>('[data-testid="featured-badge"]')!;
		expect(badge.textContent?.trim()).toBe('🎉 featured.badge');
		expect(badge.className).toContain('pointer-events-none');
		const glints = [...badge.querySelectorAll('svg')];
		expect(glints.length).toBe(7);
		for (const g of glints) expect(g.getAttribute('aria-hidden')).toBe('true');
	});
});
