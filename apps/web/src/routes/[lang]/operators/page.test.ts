// @vitest-environment jsdom
/**
 * Operators page (v1.24.13): an operator whose fees account IS the Morphit
 * treasury (morphit.io) shows its earnings like every other card — no
 * "Paid to the Morphit treasury" line under them — and the amount with its
 * "BLURT" is one unbreakable unit (a 4-digit total used to wrap onto two
 * lines). How the two figures sit (stacked or side by side) follows the
 * card's width, in the page's style block; a real browser measured it at
 * 240–420 px cards, which jsdom cannot.
 *
 * `_` is the identity, so texts are asserted by key.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readable } from 'svelte/store';

vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));
vi.mock('$app/stores', () => ({
	page: readable({ data: { lang: 'en' }, params: { lang: 'en' } })
}));
vi.mock('svelte-i18n', async (orig) => ({
	...((await orig()) as object),
	_: readable((k: string) => k),
	locale: readable('en')
}));
vi.mock('$components/Head.svelte', () => ({ default: () => {} }));
vi.mock('$components/IdentityLabel.svelte', () => ({ default: () => {} }));
vi.mock('$lib/indexer/profileCache', () => ({ getProfilesBatch: async () => new Map() }));
vi.mock('$indexer/client', () => ({
	getInstances: async () => ({ ok: true, data: { instances: [] } }),
	getOperators: async () => ({
		ok: true,
		data: {
			operators: [
				{
					account: 'morphit-relay',
					tag: 'morphit.io',
					display_name: 'Nederland FTW',
					contact_url: null,
					registered_at: '2026-09-03T04:17:06.811Z',
					is_active: true,
					fee_account: 'morphit-fees',
					stats: { cumulative_blurt_earned: 5799.343, total_orders_attributed: 40 }
				},
				{
					account: 'hafiz-relay',
					tag: 'hafiz-relay',
					display_name: 'Hafiz Barter',
					contact_url: null,
					registered_at: '2026-12-20T19:53:31.608Z',
					is_active: true,
					fee_account: 'hafiz-fees',
					stats: { cumulative_blurt_earned: 225, total_orders_attributed: 3 }
				}
			]
		}
	})
}));

afterEach(() => {
	document.body.innerHTML = '';
});

async function render(): Promise<HTMLElement> {
	const { mount, flushSync } = await import('svelte');
	const { default: Page } = await import('./+page.svelte');
	const target = document.createElement('div');
	document.body.appendChild(target);
	mount(Page, { target });
	await vi.waitFor(() => {
		flushSync();
		expect(target.querySelectorAll('[data-testid="operator-earnings"]').length).toBe(2);
	});
	return target;
}

describe('operators page', () => {
	it('no "Paid to the Morphit treasury" line, not even for the treasury-funded operator', async () => {
		const t = await render();
		expect(t.textContent).not.toContain('operators.earnings_to_treasury');
		// Each card's figures are its two labels and two values, nothing more.
		for (const dl of t.querySelectorAll('[data-testid="operator-stats"]')) {
			expect(dl.querySelectorAll('dt').length).toBe(2);
			expect(dl.querySelectorAll('dd').length).toBe(2);
		}
	});

	it('the amount and its "BLURT" are one unit that never wraps', async () => {
		const t = await render();
		const earnings = [...t.querySelectorAll<HTMLElement>('[data-testid="operator-earnings"]')];
		expect(earnings.map((e) => e.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
			'5,799.343 BLURT',
			'225 BLURT'
		]);
		for (const e of earnings) expect(e.classList.contains('whitespace-nowrap')).toBe(true);
	});
});
