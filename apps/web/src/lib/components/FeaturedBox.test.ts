// @vitest-environment jsdom
/**
 * The "🎉 Featured" box on the orderbook: the featured orders and nothing else.
 * v1.24.13 took out the clearing-price history that sat under them (sentence,
 * bar chart, 7/30/90-day buttons). The orders it shows are handed to the page
 * (which leaves them out of its list) and the page's flash reaches them.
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
vi.mock('svelte-i18n', () => ({
	_: readable((k: string) => k),
	locale: readable('en')
}));
const stub = vi.hoisted(() => ({
	live: 1,
	mounts: 0,
	props: null as null | { flashKeys?: ReadonlySet<string> }
}));
vi.mock('$components/FeaturedOrders.svelte', () => ({
	default: (
		_anchor: unknown,
		props: {
			oncount?: (n: number) => void;
			onkeys?: (k: readonly string[]) => void;
			flashKeys?: ReadonlySet<string>;
		}
	) => {
		stub.props = props;
		stub.mounts++;
		props.oncount?.(stub.live);
		props.onkeys?.(stub.live > 0 ? ['ann/o1'] : []);
	}
}));

afterEach(() => {
	document.body.innerHTML = '';
});

async function mountCard(extra: Record<string, unknown> = {}) {
	const { mount, flushSync } = await import('svelte');
	const { default: Card } = await import('./FeaturedBox.svelte');
	const target = document.createElement('div');
	document.body.appendChild(target);
	mount(Card, { target, props: extra });
	await new Promise((r) => setTimeout(r, 10));
	flushSync();
	return target;
}

describe('FeaturedBox', () => {
	it('shows the featured orders, and hands their keys up and the flash down', async () => {
		stub.live = 1;
		const keys = vi.fn();
		const flash = new Set(['ann/o1']);
		const target = await mountCard({ onFeaturedKeys: keys, flashKeys: flash });
		expect(target.querySelector('section')?.classList.contains('hidden')).toBe(false);
		expect(keys).toHaveBeenCalledWith(['ann/o1']);
		expect(stub.props?.flashKeys).toBe(flash);
	});

	it('has nothing but its heading and the orders: no price sentence, chart or day buttons', async () => {
		stub.live = 1;
		const target = await mountCard();
		expect(target.textContent?.trim()).toBe('featured.box_heading');
		expect(target.querySelector('button, svg, [role="img"]')).toBeNull();
	});

	it('is hidden when nothing is featured, with the orders still mounted to report the first', async () => {
		stub.live = 0;
		stub.mounts = 0;
		const target = await mountCard();
		expect(target.querySelector('section')?.classList.contains('hidden')).toBe(true);
		expect(stub.mounts).toBe(1);
	});
});
