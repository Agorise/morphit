// @vitest-environment jsdom
/**
 * Every coin amount in the chat says what it is worth in USD: at the order's
 * own price for the order's coin, else at this site's live price, and nothing
 * at all when that is not known.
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
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/stores', () => ({
	page: readable({
		params: { lang: 'en' },
		data: { lang: 'en' },
		url: new URL('https://m.example/en/chat/bob')
	})
}));
vi.mock('svelte-i18n', () => ({
	_: readable((k: string, o?: { values?: Record<string, unknown> }) =>
		o?.values ? `${k} ${JSON.stringify(o.values)}` : k
	),
	locale: readable('en'),
	date: readable(() => ''),
	time: readable(() => ''),
	number: readable((n: number) => String(n))
}));
vi.mock('$net/chainRelay', () => ({
	ChainRelayError: class extends Error {},
	chainRelay: async () => null
}));
const prices = writable<Record<string, { usd: number; fetchedAt: number } | null>>({});
const asked: string[] = [];
vi.mock('$lib/prices', async (orig) => ({
	...((await orig()) as object),
	priceStore: { subscribe: prices.subscribe },
	getPrice: async (s: string) => void asked.push(s)
}));

import { encodeAddressPayload } from '$lib/chat/payload';
import { fiatFor, rateFor } from '$lib/chat/orderRate';
import { formatUsdValue } from '$i18n/formatters';
const { mount, unmount, flushSync } = await import('svelte');

const live = (usd: number) => ({ usd, fetchedAt: Date.now() });
const RATE = { permlink: 'order-1', coin: 'xmr', usd: 403.33, fixed: false };
let app: ReturnType<typeof mount> | null = null;
beforeEach(() => {
	asked.length = 0;
	prices.set({ XMR: live(380) });
});
afterEach(() => {
	if (app) unmount(app);
	app = null;
	document.body.innerHTML = '';
	vi.useRealTimers();
});
const shown = (t: HTMLElement) =>
	[...t.querySelectorAll('[data-testid="usd-value"]')].map((e) => e.textContent);
async function show(component: string, props: Record<string, unknown>) {
	const { default: C } =
		component === 'UsdValue'
			? await import('./UsdValue.svelte')
			: component === 'ChatMessage'
				? await import('./ChatMessage.svelte')
				: component === 'AddressShareModal'
					? await import('./AddressShareModal.svelte')
					: await import('./FundsSentModal.svelte');
	const target = document.createElement('div');
	document.body.append(target);
	app = mount(C as never, { target, props: props as never });
	flushSync();
	return target;
}

describe('UsdValue', () => {
	it('the live price, asked of this site', async () => {
		const t = await show('UsdValue', { coin: 'xmr', amount: '0.024793685681' });
		expect(shown(t)).toEqual(['≈ 9.42 USD']);
		expect(asked).toEqual(['XMR']);
		prices.set({ XMR: live(400) });
		flushSync();
		expect(shown(t)).toEqual(['≈ 9.92 USD']);
	});
	it("the order's own price wins, and needs no live one", async () => {
		const t = await show('UsdValue', { coin: 'xmr', amount: '0.024793685681', rate: RATE });
		expect(shown(t)).toEqual(['≈ 10.00 USD']);
		expect(asked).toEqual([]);
	});
	it("an order's own currency comes first, with the USD behind it", async () => {
		const fiat = { permlink: 'order-1', currency: 'INR', perUsd: 90 };
		const t = await show('UsdValue', { coin: 'xmr', amount: '0.0125', rate: { usd: 400 }, fiat });
		expect(shown(t)).toEqual(['≈ 450 INR (5.00 USD)']);
		expect(fiatFor(fiat, 'order-1')).toBe(fiat);
		expect(fiatFor(fiat, 'order-2')).toBeNull();
	});
	it.each([
		['no price', { XMR: null }, '1'],
		['an old price', { XMR: { usd: 380, fetchedAt: Date.now() - 11 * 60_000 } }, '1'],
		['no amount', { XMR: live(380) }, undefined],
		['not a number', { XMR: live(380) }, 'abc'],
		['nothing', { XMR: live(380) }, '0']
	])('%s: shows nothing', async (_n, p, amount) => {
		prices.set(p as never);
		expect(shown(await show('UsdValue', { coin: 'xmr', amount }))).toEqual([]);
	});
	it('an old message says that the price is of today, unless the price is fixed', async () => {
		const since = new Date(Date.now() - 25 * 3_600_000);
		const t = await show('UsdValue', { coin: 'xmr', amount: '1', since });
		expect(shown(t)).toEqual(['chat.usd_today {"usd":"380.00 USD"}']);
		unmount(app!);
		app = null;
		const f = await show('UsdValue', {
			coin: 'xmr',
			amount: '1',
			since,
			rate: { ...RATE, fixed: true }
		});
		expect(shown(f)).toEqual(['≈ 403.33 USD']);
	});
	it('cents, always two, and never "0.00"', () => {
		expect([9.9, 1234.567, 0.004, 0.01, NaN].map(formatUsdValue)).toEqual([
			'9.90 USD',
			'1,234.57 USD',
			'<0.01 USD',
			'0.01 USD',
			''
		]);
	});
	it("the order's price is for its own coin, in its own messages", () => {
		expect(rateFor(RATE, 'xmr', 'order-1')).toBe(RATE);
		expect(rateFor(RATE, 'XMR', 'order-1')).toBe(RATE);
		expect(rateFor(RATE, 'btc', 'order-1')).toBeNull();
		expect(rateFor(RATE, 'xmr', 'order-2')).toBeNull();
		expect(rateFor(RATE, 'xmr', undefined)).toBeNull();
		expect(rateFor(null, 'xmr', 'order-1')).toBeNull();
	});
});

describe('in the chat', () => {
	const message = (text: string, over = {}) => ({
		id: 1,
		clientTag: null,
		sender: 'bob',
		state: 'confirmed',
		createdAt: new Date(),
		orderPermlink: 'order-1',
		trxId: null,
		error: null,
		decryptFailed: false,
		localSeq: 7,
		text,
		...over
	});
	const ask = (over = {}) =>
		encodeAddressPayload({
			v: 1,
			kind: 'morphit_addr',
			method: 'xmr',
			address: '8' + 'A'.repeat(94),
			amount: '0.024793685681',
			...over
		} as never);

	it.each([
		['this order', {}, '≈ 10.00 USD'],
		['another order', { orderPermlink: 'order-2' }, '≈ 9.42 USD']
	])('the amount asked, %s', async (_n, over, want) => {
		const t = await show('ChatMessage', {
			message: message(ask(over)),
			me: 'alice',
			peer: 'bob',
			orderRate: RATE
		});
		expect(t.querySelector('[data-testid="address-ask-amount"]')!.textContent).toContain(want);
	});
	it('the amount sent, and what arrived when it is less', async () => {
		const text = JSON.stringify({
			v: 1,
			kind: 'morphit_funds_sent',
			method: 'xmr',
			txid: 'a'.repeat(64),
			amount: '1'
		});
		const t = await show('ChatMessage', {
			message: message(text),
			me: 'alice',
			peer: 'bob',
			paymentCheck: {
				txid: 'a'.repeat(64),
				state: { phase: 'seen', short: true, amount: '0.5', confirmations: 1, required: 10 }
			}
		});
		expect(shown(t)).toEqual(['≈ 380.00 USD', '≈ 190.00 USD']);
	});
	it.each([
		['USD', 0],
		['BRL', 1]
	])('the share window of an order in %s', async (currency, lines) => {
		const t = await show('AddressShareModal', {
			allowedMethods: ['xmr'],
			orderPermlink: 'order-1',
			peer: 'bob',
			orderValue: { amount: 10, currency },
			coinValue: async () => (currency === 'USD' ? 403.33 : 2200),
			orderRate: RATE,
			onShare: () => {},
			onCancel: () => {}
		});
		await vi.waitFor(() => {
			flushSync();
			expect(t.textContent).toContain(currency === 'USD' ? '≈10 USD' : '≈10 BRL');
		});
		flushSync();
		// USD orders already say it: once is enough.
		expect(shown(t)).toHaveLength(lines);
	});
	it('the window where the buyer says what he sent', async () => {
		const t = await show('FundsSentModal', {
			initialMethod: 'xmr',
			initialAmount: '0.024793685681',
			orderPermlink: 'order-1',
			peer: 'bob',
			orderRate: RATE,
			onShare: () => {},
			onCancel: () => {}
		});
		expect(shown(t)).toEqual(['≈ 10.00 USD']);
	});
});
