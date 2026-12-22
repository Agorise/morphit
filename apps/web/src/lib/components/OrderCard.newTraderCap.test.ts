// @vitest-environment jsdom
/**
 * v1.24.11 (ADR-0055 M6) — the orderbook card marks a new account's order
 * over its size cap: "New account, large order: trade a small part first".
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
vi.mock('$blurt/ops/profile', async (orig) => ({
	...((await orig()) as object),
	getUserBlurtAccount: () => null
}));

const { flushSync, mount, unmount } = await import('svelte');
const { default: OrderCard } = await import('./OrderCard.svelte');

let app: ReturnType<typeof mount> | null = null;
afterEach(() => {
	if (app) unmount(app);
	app = null;
	document.body.innerHTML = '';
});
function card(trades: number | undefined, max: number) {
	const target = document.createElement('div');
	document.body.appendChild(target);
	app = mount(OrderCard, {
		target,
		props: {
			order: {
				account: 'fresh',
				permlink: 'p1',
				side: 'sell',
				asset: 'BTC',
				fiat_currency: 'USD',
				amount_min: 10,
				amount_max: max,
				price_model: { kind: 'fixed', price: 60000 },
				location_region: null,
				payment_methods: ['zelle'],
				terms: null,
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
				status: 'live',
				...(trades === undefined ? {} : { trade_count: trades })
			}
		} as never
	});
	flushSync();
	return target.querySelector('[data-testid="order-new-trader-cap"]');
}

describe('OrderCard: a new account’s large order (M6)', () => {
	it('no trades, a $300 order: marked', () => {
		expect(card(0, 300)?.textContent).toContain('orderbook.card.new_trader_large');
	});
	it('within the cap, or a trader with 5 trades: not marked', () => {
		expect(card(0, 100)).toBeNull();
		unmount(app!);
		app = null;
		expect(card(5, 5000)).toBeNull();
	});
	it('the trade count unknown (an older instance): not marked', () => {
		expect(card(undefined, 5000)).toBeNull();
	});
});
