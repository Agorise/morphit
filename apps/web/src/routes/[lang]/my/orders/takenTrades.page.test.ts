// @vitest-environment jsdom
/**
 * v1.24.11 — "My orders" lists the trades made on other people's orders,
 * rendered by the REAL page (takenTrades.test.ts proves the rules): a
 * completed one from /v1/accounts/:me/trades, and one in progress from this
 * session's chat (receipts posted, the owner has not marked it complete).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readable } from 'svelte/store';

vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));
vi.mock('$app/stores', () => ({
	page: readable({ url: new URL('http://localhost/en/my/orders'), params: { lang: 'en' } })
}));
vi.mock('$app/navigation', () => ({
	goto: async () => {},
	afterNavigate: () => {},
	beforeNavigate: () => {}
}));
vi.mock('svelte-i18n', async (orig) => ({
	...((await orig()) as object),
	_: readable((k: string, o?: { values?: Record<string, unknown> }) =>
		o?.values ? `${k}${JSON.stringify(o.values)}` : k
	),
	locale: readable('en')
}));
vi.mock('$stores/identity', async (orig) => ({
	...((await orig()) as object),
	identity: readable({ account: 'kencode' }),
	isUnlocked: readable(true),
	isPairedReadOnly: readable(false),
	hasAnySession: readable(true)
}));
vi.mock('$blurt/ops/profile', async (orig) => ({
	...((await orig()) as object),
	getUserBlurtAccount: () => 'kencode'
}));

const calls: Record<string, number> = {};
const called = (n: string) => (calls[n] = (calls[n] ?? 0) + 1);
const mine = {
	account: 'kencode',
	permlink: 'order-mine',
	side: 'sell',
	asset: 'BTC',
	fiat_currency: 'USD',
	amount_min: 10,
	amount_max: 50,
	price_model: { kind: 'fixed', price: 1 },
	payment_methods: ['zelle'],
	location_region: null,
	accepted_assets: null,
	specific_barter_title: null,
	terms: null,
	created_at: new Date().toISOString(),
	updated_at: new Date().toISOString(),
	expires_at: null,
	status: 'live',
	fee_status: 'verified',
	completed_counterparty: null
};
vi.mock('$lib/indexer/client', async (orig) => ({
	...((await orig()) as object),
	getAccountOrderPages: async () => ({ items: [mine], complete: true }),
	getOrdersByAccount: async () => ({ ok: true, data: { items: [mine] } }),
	getOrderCounterpartyLists: async () => ({ ok: true, data: { owner: 'kencode', lists: {} } }),
	getAccountTrades: async () => {
		called('getAccountTrades');
		return {
			ok: true,
			data: {
				items: [
					{
						...mine,
						account: 'carol',
						permlink: 'order-done',
						status: 'completed',
						completed_counterparty: 'kencode'
					},
					{ ...mine, status: 'completed', completed_counterparty: 'bob' }
				]
			}
		};
	},
	getOrder: async (owner: string, permlink: string) => {
		called('getOrder');
		return {
			ok: true,
			data: {
				item: { ...mine, account: owner, permlink, side: 'buy', asset: 'BLURT', status: 'live' }
			}
		};
	}
}));
vi.mock('$lib/orders/views', () => ({ fetchOrderViewCounts: async () => null }));
vi.mock('$lib/orders/listingFee', () => ({ fetchListingFee: async () => null }));

afterEach(() => {
	document.body.innerHTML = '';
});

describe('My orders: trades on other people’s orders (v1.24.11)', () => {
	it('lists the completed one and the one waiting for its owner, each with a link to the chat', async () => {
		const { recordFundsSent, clearAllTradeStates } = await import('$lib/trades/tradeStatus');
		clearAllTradeStates();
		recordFundsSent({
			orderOwner: 'hafiz-relay',
			orderPermlink: 'order-npz246jx2v3u',
			peer: 'hafiz-relay',
			method: 'blurt',
			txid: 'a'.repeat(40),
			direction: 'outgoing'
		});
		const { mount, flushSync, unmount } = await import('svelte');
		const { default: Page } = await import('./+page.svelte');
		const target = document.createElement('div');
		document.body.appendChild(target);
		const app = mount(Page, { target, props: { data: {} } as never });
		await vi.waitFor(
			() => {
				flushSync();
				expect(target.querySelectorAll('[data-testid="my-orders-taken-row"]').length).toBe(2);
			},
			{ timeout: 10_000 }
		);
		const rows = [...target.querySelectorAll('[data-testid="my-orders-taken-row"]')];
		expect(rows[0]!.textContent).toContain('my_orders.taken.waiting');
		expect(rows[0]!.textContent).toContain('hafiz-relay');
		expect(rows[0]!.querySelector('a')!.getAttribute('href')).toBe(
			'/en/chat/hafiz-relay?order=order-npz246jx2v3u'
		);
		expect(rows[1]!.textContent).toContain('my_orders.taken.completed');
		expect(rows[1]!.textContent).toContain('carol');
		expect(calls.getOrder ?? 0).toBeGreaterThan(0);
		unmount(app);
	});
});
