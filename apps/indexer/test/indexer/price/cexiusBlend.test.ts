/**
 * v1.24.11 — BLURT's price is the median of Cexius's BLURT/USDT trades of the
 * last 24 hours, then api.blurt.blog (only when Cexius gives no price), with
 * no aggregators. (v1.24.0 to v1.24.10 averaged the feed with Cexius's ticker.)
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CompositeCachedPriceSource } from '$indexer/price/compositeSource';
import {
	CEXIUS_TRADES_PAGE_SIZE,
	CEXIUS_TRADES_WINDOW_MS,
	MAX_PAGES_PER_CALL,
	createCexiusTradesFetcher,
	medianPrice,
	parseCexiusTrade
} from '$indexer/price/cexiusTradesFetcher';
import {
	createPriceSource,
	createAssetPriceSource,
	CP130_ASSET_DEFAULTS
} from '$indexer/price/factory';
import { DisagreementMonitor, runDisagreementCheckCycle } from '$indexer/price/disagreementMonitor';
import type { PriceFetch } from '$indexer/price/source';
import { fakeConfig } from '../../testutils/context';

/** One trade as cexius.com served it for BLURT-USDT on 2026-12-21. */
const REAL = {
	amount: '321.4478',
	base: 'BLURT',
	base_unit: 'BLURT',
	base_volume: '321.4478',
	created_at: '2026-12-21T16:01:47Z',
	id: '11f8ea72-6d81-48d0-971f-8fb975d2fbde',
	maker_order_side: 'sell',
	maker_side: '',
	market: 'BLURT-USDT',
	market_id: 'BLURT-USDT',
	price: '0.00060007',
	quote: 'USDT',
	quote_unit: 'USDT',
	quote_volume: '0.192891181346',
	side: 'unknown',
	timestamp: '',
	trade_id: '11f8ea72-6d81-48d0-971f-8fb975d2fbde',
	type: 'unknown'
};
const NOW = Date.parse('2026-12-21T18:00:00Z');
const HOUR = 3_600_000;

/** A trade `hoursAgo` before NOW at `price`. */
function trade(id: string, price: number, hoursAgo: number): Record<string, string> {
	return {
		...REAL,
		id,
		trade_id: id,
		price: String(price),
		created_at: new Date(NOW - hoursAgo * HOUR).toISOString()
	};
}

/** A fake Cexius: `book` newest first, served 100 a page; records the pages asked. */
function cexius(book: () => Array<Record<string, unknown>>, opts: { down?: () => boolean } = {}) {
	const asked: string[] = [];
	const fetchImpl = (async (u: string) => {
		asked.push(u);
		if (opts.down?.()) throw new Error('connect ETIMEDOUT');
		const page = Number(new URL(u).searchParams.get('page'));
		const limit = Number(new URL(u).searchParams.get('limit'));
		const all = book();
		return new Response(JSON.stringify(all.slice((page - 1) * limit, page * limit)), {
			status: 200
		});
	}) as unknown as typeof fetch;
	return { asked, fetchImpl };
}

afterEach(() => vi.unstubAllGlobals());

describe('a Cexius trade', () => {
	it('reads the served shape: string id, string price, ISO time', () => {
		expect(parseCexiusTrade(REAL, 'BLURT-USDT')).toEqual({
			id: '11f8ea72-6d81-48d0-971f-8fb975d2fbde',
			price: 0.00060007,
			at: Date.parse('2026-12-21T16:01:47Z')
		});
	});
	it('reads the documented shape too: trade_id, unix-seconds timestamp', () => {
		expect(
			parseCexiusTrade(
				{ trade_id: 42, price: 0.0006, timestamp: 1798307000, market: 'BLURT-USDT' },
				'BLURT-USDT'
			)
		).toEqual({ id: '42', price: 0.0006, at: 1798307000 * 1000 });
	});
	it('refuses another market, another quote, no id, no time, and anything but a positive price', () => {
		expect(parseCexiusTrade(REAL, 'BTC-USDT')).toBeNull();
		expect(parseCexiusTrade({ ...REAL, quote_unit: 'BTC' }, 'BLURT-USDT')).toBeNull();
		expect(parseCexiusTrade({ ...REAL, id: '', trade_id: '' }, 'BLURT-USDT')).toBeNull();
		expect(parseCexiusTrade({ ...REAL, created_at: '', timestamp: '' }, 'BLURT-USDT')).toBeNull();
		for (const price of ['0', '-1', 'abc', '', null, undefined, {}])
			expect(parseCexiusTrade({ ...REAL, price }, 'BLURT-USDT'), String(price)).toBeNull();
		for (const body of [null, [], 'x', 1, {}])
			expect(parseCexiusTrade(body, 'BLURT-USDT')).toBeNull();
	});
	it('the median: the middle one, the mean of the middle two, none for none', () => {
		expect(medianPrice([3, 1, 2])).toBe(2);
		expect(medianPrice([4, 1, 3, 2])).toBe(2.5);
		expect(medianPrice([])).toBeNull();
	});
});

describe('the Cexius trades price', () => {
	const make = (fetchImpl: typeof fetch, now: () => number = () => NOW) =>
		createCexiusTradesFetcher({
			baseUrl: 'https://cexius.com/api/v2/',
			market: 'BLURT-USDT',
			timeoutMs: 1000,
			fetchImpl,
			now
		});

	it('is the median of the last 24 hours: one odd trade does not move it, an old one does not count', async () => {
		const book = [
			trade('a', 0.0006, 1),
			trade('b', 0.0012, 2), // one odd trade at twice the price
			trade('c', 0.00062, 3),
			trade('d', 0.00058, 20),
			trade('old', 0.0003, 25) // outside the window
		];
		const c = cexius(() => book);
		expect(await make(c.fetchImpl)()).toBe(0.00061);
		expect(c.asked).toEqual([
			'https://cexius.com/api/v2/markets/BLURT-USDT/trades?limit=100&page=1'
		]);
	});
	it('a market with no trade in 24 hours gives no price', async () => {
		const c = cexius(() => [trade('old', 0.0006, 30)]);
		expect(await make(c.fetchImpl)()).toBeNull();
		const empty = cexius(() => []);
		expect(await make(empty.fetchImpl)()).toBeNull();
	});
	it('pages back until a trade older than the window, then asks one page per refresh', async () => {
		let book = Array.from({ length: 250 }, (_, i) => trade(`t${i}`, 0.0006, i * 0.08)); // 0 … 19.9 h
		book.push(trade('old', 0.0006, 26));
		const c = cexius(() => book);
		const f = make(c.fetchImpl);
		expect(await f()).toBe(0.0006);
		expect(c.asked.length).toBe(3);
		c.asked.length = 0;
		book = [trade('new', 0.0009, 0), ...book];
		expect(await f()).toBe(0.0006);
		expect(c.asked.length).toBe(1);
	});
	it('a first fill longer than one call goes on where it stopped', async () => {
		const n = (MAX_PAGES_PER_CALL + 5) * CEXIUS_TRADES_PAGE_SIZE;
		const book = Array.from({ length: n }, (_, i) =>
			trade(
				`t${i}`,
				i < MAX_PAGES_PER_CALL * CEXIUS_TRADES_PAGE_SIZE ? 0.0006 : 0.0009,
				(i / n) * 23
			)
		);
		const c = cexius(() => book);
		const f = make(c.fetchImpl);
		expect(await f()).toBe(0.0006);
		expect(c.asked.length).toBe(MAX_PAGES_PER_CALL);
		c.asked.length = 0;
		await f();
		expect(c.asked[0]).toContain(`page=${MAX_PAGES_PER_CALL + 1}`);
		// 3000 at 0.0006 and 500 at 0.0009: the median is still 0.0006
		expect(await f()).toBe(0.0006);
	});
	it('when Cexius does not answer, the trades it remembers from the last 24 hours still count', async () => {
		let down = false;
		let now = NOW;
		const c = cexius(() => [trade('a', 0.0006, 1), trade('b', 0.0007, 2)], { down: () => down });
		const f = make(c.fetchImpl, () => now);
		expect(await f()).toBe(0.00065);
		down = true;
		expect(await f()).toBe(0.00065);
		now = NOW + 23 * HOUR; // 'b' is now 25 h old
		expect(await f()).toBe(0.0006);
		now = NOW + 30 * HOUR;
		expect(await f()).toBeNull();
		// Never reached, nothing remembered: no price.
		const never = cexius(() => [], { down: () => true });
		expect(await make(never.fetchImpl)()).toBeNull();
	});
	it('never throws: an error status or a wrong shape counts as no answer', async () => {
		for (const res of [
			new Response('busy', { status: 503 }),
			new Response('{"ticker":{}}', { status: 200 }),
			new Response('[{"x":1}]', { status: 200 }),
			new Response('not json', { status: 200 })
		]) {
			const f = make((async () => res) as unknown as typeof fetch);
			expect(await f()).toBeNull();
		}
		expect(CEXIUS_TRADES_WINDOW_MS).toBe(24 * HOUR);
	});
});

const ok =
	(v: number): PriceFetch =>
	async () =>
		v;
const down: PriceFetch = async () => null;

function source(primaries: Array<{ name: string; fetch: PriceFetch }>) {
	return new CompositeCachedPriceSource({
		primaryUpstreams: primaries,
		upstreams: [],
		staticFloor: 0.002,
		refreshIntervalMs: 60_000,
		setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
		clearInterval: () => undefined
	});
}

describe('BLURT’s primary sources, in order', () => {
	it('Cexius first: the feed is asked too but not used, and says standby', async () => {
		const s = source([
			{ name: 'cexius', fetch: ok(0.0006) },
			{ name: 'blurt_price_feed', fetch: ok(0.00049487) }
		]);
		await s.refreshOnce();
		expect(s.currentDetailed()).toMatchObject({ source: 'cexius', price: 0.0006 });
		expect(s.priceReadings()).toEqual([
			{ source: 'cexius', price: 0.0006, status: 'used' },
			{ source: 'blurt_price_feed', price: 0.00049487, status: 'standby' }
		]);
	});
	it('the feed when Cexius gives no price', async () => {
		const s = source([
			{ name: 'cexius', fetch: down },
			{ name: 'blurt_price_feed', fetch: ok(0.0005) }
		]);
		await s.refreshOnce();
		expect(s.currentDetailed()).toMatchObject({ source: 'blurt_price_feed', price: 0.0005 });
		expect(s.priceReadings().map((r) => r.status)).toEqual(['down', 'used']);
	});
	it('BTC/XMR’s pricenodes then the federation keep their order', async () => {
		const s = new CompositeCachedPriceSource({
			primaryUpstreams: [
				{ name: 'pricenodes', fetch: down },
				{ name: 'federated', fetch: ok(70_000) }
			],
			upstreams: [],
			plausibleMin: 1_000,
			plausibleMax: 10_000_000,
			staticFloor: 60_000,
			refreshIntervalMs: 60_000,
			setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
			clearInterval: () => undefined
		});
		await s.refreshOnce();
		expect(s.currentDetailed()).toMatchObject({ source: 'federated', price: 70_000 });
	});
});

describe('the factory', () => {
	function stubFetch(prices: { blurt?: number | null; cexius?: number | null }) {
		const asked: string[] = [];
		vi.stubGlobal('fetch', async (u: string) => {
			asked.push(String(u));
			if (String(u).startsWith('https://api.blurt.blog/') && prices.blurt != null)
				return new Response(JSON.stringify({ price_usd: prices.blurt }), { status: 200 });
			if (String(u).startsWith('https://cexius.com/') && prices.cexius != null)
				return new Response(
					JSON.stringify([
						{ ...REAL, price: String(prices.cexius), created_at: new Date().toISOString() }
					]),
					{ status: 200 }
				);
			throw new Error('connect ETIMEDOUT');
		});
		return asked;
	}
	const urls = {
		blurtPriceFeedUrl: 'https://api.blurt.blog/price_info',
		cexiusBaseUrl: 'https://cexius.com/api/v2'
	};
	const names = (s: unknown): string[] =>
		(s as { sourceStatus(): { name: string }[] }).sourceStatus().map((x) => x.name);

	it('BLURT: Cexius’s trades first, then the feed, and no aggregators at all', async () => {
		const asked = stubFetch({ blurt: 0.00049487, cexius: 0.0006 });
		const s = createPriceSource(fakeConfig(urls));
		expect(names(s)).toEqual(['cexius', 'blurt_price_feed']);
		await (s as unknown as { refreshOnce(): Promise<void> }).refreshOnce();
		expect(s.currentDetailed()).toMatchObject({ source: 'cexius', price: 0.0006 });
		expect(asked).toContain('https://cexius.com/api/v2/markets/BLURT-USDT/trades?limit=100&page=1');
		expect(asked.some((u) => /coingecko|coinpaprika|cryptocompare/.test(u))).toBe(false);
	});
	it('the feed when Cexius is down', async () => {
		stubFetch({ blurt: 0.0005, cexius: null });
		const s = createPriceSource(fakeConfig(urls));
		await (s as unknown as { refreshOnce(): Promise<void> }).refreshOnce();
		expect(s.currentDetailed()).toMatchObject({ source: 'blurt_price_feed', price: 0.0005 });
	});
	it('leaves Cexius out when its URL is blank, and both on a non-USD instance', () => {
		expect(names(createPriceSource(fakeConfig({ ...urls, cexiusBaseUrl: '' })))).toEqual([
			'blurt_price_feed'
		]);
		const eur = names(createPriceSource(fakeConfig({ ...urls, priceFeedDenominationFiat: 'EUR' })));
		expect(eur).not.toContain('cexius');
		expect(eur).not.toContain('blurt_price_feed');
	});
	it('BTC keeps its aggregators and never asks Cexius', () => {
		const btc = names(createAssetPriceSource(fakeConfig(urls), { ...CP130_ASSET_DEFAULTS.BTC! }));
		expect(btc).toContain('coingecko');
		expect(btc).not.toContain('cexius');
		expect(CP130_ASSET_DEFAULTS.BLURT!.aggregators).toBe(false);
	});
});

describe('the disagreement monitor', () => {
	it('compares native against a price from the primary sources', async () => {
		for (const src of ['primary_avg', 'blurt_price_feed', 'cexius', 'pricenodes']) {
			const r = await runDisagreementCheckCycle(
				{
					monitor: new DisagreementMonitor('BLURT', 'USD'),
					nativeFetch: async () => 0.002,
					priceSource: {
						current: () => 0.0008,
						currentDetailed: () => ({
							price: 0.0008,
							source: src,
							updated_at: new Date(),
							stale: false
						})
					} as never
				},
				new Date('2026-11-09T00:00:00Z')
			);
			expect(r.external_source, src).toBe(src);
			expect(r.active, src).toBe(true);
		}
	});
});
