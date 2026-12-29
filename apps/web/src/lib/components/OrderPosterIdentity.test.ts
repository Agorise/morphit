// @vitest-environment jsdom
/**
 * While the poster's profile is loading, the order's "posted by" row shows a
 * placeholder — not the bare @handle that then swaps to the display name,
 * the same rule IdentityLabel follows.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readable } from 'svelte/store';

vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));
vi.mock('svelte-i18n', async (orig) => ({
	...((await orig()) as object),
	_: readable((k: string) => k),
	locale: readable('en')
}));
vi.mock('$blurt/postingKeyResolver', () => ({ resolvePostingKey: async () => null }));

afterEach(() => {
	document.body.innerHTML = '';
});

async function render(
	pending: boolean,
	displayName: string | null,
	more: { large?: boolean; bio?: string | null; order?: object } = {}
): Promise<HTMLElement> {
	const { mount, flushSync } = await import('svelte');
	const { default: OrderPosterIdentity } = await import('./OrderPosterIdentity.svelte');
	const target = document.createElement('div');
	document.body.appendChild(target);
	mount(OrderPosterIdentity, {
		target,
		props: {
			order: { account: 'alice', posting_pubkey: null, ...more.order } as never,
			large: more.large,
			bio: more.bio,
			pending,
			displayName,
			profileHref: '/en/@alice'
		}
	});
	flushSync();
	return target;
}

describe('OrderPosterIdentity name while the profile loads', () => {
	it('pending: no @handle link yet', async () => {
		const t = await render(true, null);
		expect(t.querySelector('a[href="/en/@alice"]')).toBeNull();
		expect(t.textContent).not.toContain('@alice');
	});
	it('resolved without a display name: the @handle', async () => {
		const t = await render(false, null);
		expect(t.querySelector('a[href="/en/@alice"]')?.textContent?.trim()).toBe('@alice');
	});
	it('resolved with a display name: the name', async () => {
		const t = await render(false, 'Alice A.');
		expect(t.querySelector('a[href="/en/@alice"]')?.textContent?.trim()).toBe('Alice A.');
	});
});

describe("the order page's own card (large)", () => {
	const order = {
		posting_pubkey: 'BLT8eGZMnabcdefghijkoAVo',
		is_new_trader: true,
		reputation_score: 3.41,
		feedback_count: 5,
		trade_count: 3
	};
	it('shows the short bio, as text and in its own direction', async () => {
		const bio = 'Fast <img src=x onerror=alert(1)> سریع';
		const t = await render(false, 'Alice A.', { large: true, bio, order });
		const p = t.querySelector('[data-testid="poster-bio"] p')!;
		expect(p.textContent?.trim()).toBe(bio);
		// Nothing in it became an element: one <bdi> around plain text.
		expect(p.querySelectorAll('*')).toHaveLength(1);
		expect(p.firstElementChild!.tagName).toBe('BDI');
	});
	it('no bio: no empty quote', async () => {
		for (const bio of [null, ''])
			expect(
				(await render(false, 'A', { large: true, bio, order })).querySelector(
					'[data-testid="poster-bio"]'
				)
			).toBeNull();
	});
	it('says what an order card says, a size up; an order card never shows a bio', async () => {
		const big = await render(false, 'Alice A.', { large: true, order });
		const card = await render(false, 'Alice A.', { bio: 'Hello', order });
		const words = (t: HTMLElement) => t.textContent!.replace(/\s+/g, '');
		for (const part of ['AliceA.', '3.41', '(5)', 'trades_only', '(BLT8eGZMn', '🌱']) {
			expect(words(big)).toContain(part);
			expect(words(card)).toContain(part);
		}
		expect(big.querySelector('.rating-chip')!.classList).toContain('text-[13px]');
		expect(card.querySelector('.rating-chip')!.classList).toContain('text-xs');
		expect(card.querySelector('[data-testid="poster-bio"]')).toBeNull();
	});
	it('pending: no @handle yet either', async () => {
		const t = await render(true, null, { large: true, order });
		expect(t.textContent).not.toContain('@alice');
	});
});
