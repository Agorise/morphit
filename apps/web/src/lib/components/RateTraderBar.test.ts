// @vitest-environment jsdom
/** v1.24.14: "How did your BLURT trade with @alice go?" on every page. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
	_: readable((k: string, o?: { values?: Record<string, unknown> }) =>
		o?.values ? `${k}(${Object.values(o.values).join(',')})` : k
	)
}));
import { reviewsDue } from '$lib/trades/tradeFollowUp';
import { setPersonStorageTier } from '$lib/storage/personStorage';
import { RATE_LATER_MS, tradeToRate } from '$lib/feedback/rateLater';
import { _resetSentReviewsForTests, rememberSentReview } from '$lib/feedback/sentReviews';

const trade = (over: object = {}) =>
	({
		peer: 'alice',
		order_owner: 'bob',
		order_permlink: 'order-1',
		order_status: 'live',
		side: 'buy',
		asset: 'BLURT',
		completed_counterparty: null,
		done_at: '2026-12-25T20:00:00.000Z',
		reviewed: false,
		peer_reviewed: true,
		blurt_in: 500,
		nameable: true,
		...over
	}) as never;

beforeEach(() => setPersonStorageTier('local'));

let close = (): void => undefined;
async function show() {
	const { mount, flushSync, unmount } = await import('svelte');
	const { default: Bar } = await import('./RateTraderBar.svelte');
	const target = document.createElement('div');
	document.body.appendChild(target);
	const app = mount(Bar, { target, props: { account: 'bob', lp: (p: string) => `/es${p}` } });
	flushSync();
	close = () => void unmount(app);
	return { target, flushSync, bar: () => target.querySelector('[data-testid="rate-trader-bar"]') };
}
afterEach(() => {
	close();
	reviewsDue.set([]);
	localStorage.clear();
	_resetSentReviewsForTests();
	document.body.innerHTML = '';
});

describe('RateTraderBar', () => {
	it('names the trade; a star opens its chat with the card and that star picked', async () => {
		reviewsDue.set([trade()]);
		const v = await show();
		expect(v.bar()!.textContent).toContain('rate_bar.question(alice,BLURT)');
		const hrefs = [...v.bar()!.querySelectorAll('a')].map((a) => a.getAttribute('href'));
		expect(hrefs[0]).toBe('/es/@bob/order-1');
		expect(hrefs.slice(1)).toEqual(
			[1, 2, 3, 4, 5].map((n) => `/es/chat/alice?order=order-1&rate=1&stars=${n}`)
		);
	});

	it('goods have no coin to name', async () => {
		reviewsDue.set([trade({ asset: 'BARTER' })]);
		expect((await show()).bar()!.textContent).toContain('rate_bar.question_goods(alice)');
	});

	it('gone the moment a review was sent, from here or known to the instance', async () => {
		reviewsDue.set([trade({ reviewed: true })]);
		const v = await show();
		expect(v.bar()).toBeNull();
		reviewsDue.set([trade()]);
		v.flushSync();
		expect(v.bar()).not.toBeNull();
		rememberSentReview({
			reviewer: 'bob',
			subject: 'alice',
			order_permlink: 'order-1',
			rating: 5,
			comment: null,
			trx_id: 'c'.repeat(40),
			sent_at: new Date().toISOString()
		});
		v.flushSync();
		expect(v.bar()).toBeNull();
	});

	it('v1.24.19: not while the BLURT he bought has not come', async () => {
		reviewsDue.set([trade({ awaiting_blurt: true })]);
		const v = await show();
		expect(v.bar()).toBeNull();
		reviewsDue.set([trade({ awaiting_blurt: false })]);
		v.flushSync();
		expect(v.bar()).not.toBeNull();
	});

	it('"Later" puts that trade off until tomorrow, and asks about the next', async () => {
		reviewsDue.set([trade(), trade({ peer: 'carol', order_permlink: 'order-2' })]);
		const v = await show();
		v.bar()!.querySelector('button')!.click();
		v.flushSync();
		expect(v.bar()!.textContent).toContain('carol');
		v.bar()!.querySelector('button')!.click();
		v.flushSync();
		expect(v.bar()).toBeNull();
		const no = () => false;
		expect(tradeToRate('bob', [trade()], no)).toBeNull();
		expect(tradeToRate('bob', [trade()], no, Date.now() + RATE_LATER_MS + 1000)).not.toBeNull();
		// Another account on this device is asked for itself.
		expect(tradeToRate('dave', [trade()], no)).not.toBeNull();
	});
});
