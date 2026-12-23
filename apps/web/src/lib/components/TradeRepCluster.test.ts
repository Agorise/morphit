// @vitest-environment jsdom
/**
 * v1.24.12 — the reputation line (the owner's pick, "option A"): five gold
 * stars filled to the score, the score, "(reviews)" and "N trades", each count
 * explaining itself in a tooltip on hover (computer) or tap (phone).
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
vi.mock('$app/stores', () => ({
	page: readable({ url: new URL('http://localhost/en/orderbook'), params: { lang: 'en' } })
}));
vi.mock('svelte-i18n', async (orig) => ({
	...((await orig()) as object),
	_: readable((k: string, o?: { values?: Record<string, unknown> }) =>
		o?.values ? `${k}${JSON.stringify(o.values)}` : k
	),
	locale: readable('en')
}));

const { flushSync, mount, unmount } = await import('svelte');
const { default: TradeRepCluster } = await import('./TradeRepCluster.svelte');

let apps: ReturnType<typeof mount>[] = [];
afterEach(() => {
	for (const a of apps) unmount(a);
	apps = [];
	document.body.innerHTML = '';
});

function render(props: { tradeCount: number; rating?: number | null; ratingCount?: number }) {
	const target = document.createElement('div');
	document.body.appendChild(target);
	apps.push(mount(TradeRepCluster, { target, props }));
	flushSync();
	return target;
}

/** Per star: 'full', 'empty', or the clip width (of 24) of a part-filled one. */
function starFills(t: HTMLElement): (string | number)[] {
	return [...t.querySelectorAll('svg')].map((s) => {
		if (s.querySelectorAll('path.fill-amber-400').length === 0) return 'empty';
		const rect = s.querySelector('clipPath rect');
		return rect ? Math.round(Number(rect.getAttribute('width')) * 100) / 100 : 'full';
	});
}

const tooltip = () => document.querySelector('[role="tooltip"]');

describe('TradeRepCluster: five gold stars', () => {
	it('4.62 from 23 reviews: four full stars and most of the fifth, the score, (23)', () => {
		const t = render({ tradeCount: 41, rating: 4.62, ratingCount: 23 });
		expect(starFills(t)).toEqual(['full', 'full', 'full', 'full', 14.88]);
		expect(t.textContent).toContain('4.62');
		expect(t.querySelector('[data-testid="rating-review-count"]')?.textContent).toBe('(23)');
	});

	it('3.15: three full, a sliver, one empty', () => {
		const t = render({ tradeCount: 2, rating: 3.15, ratingCount: 2 });
		expect(starFills(t)).toEqual(['full', 'full', 'full', 3.6, 'empty']);
	});

	it('the stars are gold, never green', () => {
		const t = render({ tradeCount: 41, rating: 4.62, ratingCount: 23 });
		// (the keyboard focus ring is the brand colour; no star or text is)
		expect(t.innerHTML).not.toMatch(/(?:^|[\s"])(?:text|fill|stroke|bg)-morphit-emerald/);
		expect(t.querySelectorAll('svg path.fill-amber-400').length).toBe(5);
	});

	it('stay on one line: one nowrap chunk', () => {
		const t = render({ tradeCount: 41, rating: 4.62, ratingCount: 23 });
		const chunk = t.firstElementChild as HTMLElement;
		expect(chunk.className).toMatch(/whitespace-nowrap/);
		expect(chunk.className).toMatch(/flex-none/);
	});
});

describe('TradeRepCluster: the counts explain themselves', () => {
	it('hovering (23) shows what the review count means', () => {
		const t = render({ tradeCount: 41, rating: 4.62, ratingCount: 23 });
		const count = t.querySelector<HTMLElement>('[data-testid="rating-review-count"]')!;
		count.parentElement!.dispatchEvent(new MouseEvent('mouseenter'));
		flushSync();
		expect(tooltip()?.textContent).toContain('reputation.reviews_tip');
		expect(tooltip()?.textContent).toContain('"n":23');
	});

	it('hovering "41 trades" shows what the trade count means', () => {
		const t = render({ tradeCount: 41, rating: 4.62, ratingCount: 23 });
		const trades = t.querySelector<HTMLElement>('[data-testid="rep-trade-count"]')!;
		expect(trades.textContent).toContain('orderbook.card.trades_only');
		trades.parentElement!.dispatchEvent(new MouseEvent('mouseenter'));
		flushSync();
		expect(tooltip()?.textContent).toContain('reputation.trades_tip');
		expect(tooltip()?.textContent).toContain('"n":41');
	});

	it('a tap (no hover on a phone) opens it, and the tap does not also open the order', () => {
		const t = render({ tradeCount: 41, rating: 4.62, ratingCount: 23 });
		const tap = new MouseEvent('click', { bubbles: true, cancelable: true });
		t.querySelector<HTMLElement>('[data-testid="rep-trade-count"]')!.dispatchEvent(tap);
		flushSync();
		expect(tooltip()?.textContent).toContain('reputation.trades_tip');
		expect(tap.defaultPrevented).toBe(true);
	});

	it('a tap on (23) opens its explanation too', () => {
		const t = render({ tradeCount: 41, rating: 4.62, ratingCount: 23 });
		const tap = new MouseEvent('click', { bubbles: true, cancelable: true });
		t.querySelector<HTMLElement>('[data-testid="rating-review-count"]')!.dispatchEvent(tap);
		flushSync();
		expect(tooltip()?.textContent).toContain('reputation.reviews_tip');
		expect(tap.defaultPrevented).toBe(true);
	});

	it('screen readers get the same explanation', () => {
		const t = render({ tradeCount: 41, rating: 4.62, ratingCount: 23 });
		expect(
			t.querySelector('[data-testid="rating-review-count"]')?.getAttribute('aria-label')
		).toContain('reputation.reviews_tip');
		expect(
			t.querySelector('[data-testid="rep-trade-count"]')?.getAttribute('aria-label')
		).toContain('reputation.trades_tip');
	});
});

describe('TradeRepCluster: what shows', () => {
	it('no trades and no reviews: nothing at all', () => {
		const t = render({ tradeCount: 0, rating: null, ratingCount: 0 });
		expect(t.textContent?.trim()).toBe('');
	});

	it('trades but no reviews: only the trade count, no stars', () => {
		const t = render({ tradeCount: 3, rating: null, ratingCount: 0 });
		expect(t.querySelectorAll('svg').length).toBe(0);
		expect(t.querySelector('[data-testid="rep-trade-count"]')).not.toBeNull();
	});

	it('reviews but no trades: the stars, no trade count', () => {
		const t = render({ tradeCount: 0, rating: 5, ratingCount: 1 });
		expect(starFills(t)).toEqual(['full', 'full', 'full', 'full', 'full']);
		expect(t.querySelector('[data-testid="rep-trade-count"]')).toBeNull();
	});
});
