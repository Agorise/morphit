/**
 * v1.24.11 — the frozen-source watch. api.blurt.blog kept serving 0.00049487
 * after Hive-Engine went down while Cexius's BLURT traded around 0.0006: a
 * source whose reading has not changed for six hours while another source's
 * changed after it is left out until it moves again; the watch's memory
 * survives a restart.
 */
import { describe, expect, it } from 'vitest';

import {
	CompositeCachedPriceSource,
	FROZEN_AFTER_MS_DEFAULT,
	type PriceSourceStateRow,
	type PriceSourceStateStore
} from '$indexer/price/compositeSource';
import type { PriceFetch } from '$indexer/price/source';

const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-21T00:00:00Z');

/** A source whose answer the test sets. */
function feed(v: number | null): { v: number | null; fetch: PriceFetch } {
	const f: { v: number | null; fetch: PriceFetch } = { v, fetch: async () => f.v };
	return f;
}

function memoryStore(rows: PriceSourceStateRow[] = []) {
	const saved = new Map(rows.map((r) => [r.source, r]));
	const store: PriceSourceStateStore = {
		load: async () => [...saved.values()],
		save: async (r) => {
			saved.set(r.source, r);
		}
	};
	return { store, saved };
}

function blurtSource(
	cexius: { fetch: PriceFetch },
	blurtFeed: { fetch: PriceFetch },
	clock: { t: number },
	extra: Partial<ConstructorParameters<typeof CompositeCachedPriceSource>[0]> = {}
) {
	return new CompositeCachedPriceSource({
		primaryUpstreams: [
			{ name: 'cexius', fetch: cexius.fetch },
			{ name: 'blurt_price_feed', fetch: blurtFeed.fetch }
		],
		upstreams: [],
		fallbackUpstreams: [{ name: 'federated', fetch: async () => 0.00061 }],
		staticFloor: 0.002,
		refreshIntervalMs: 300_000,
		staleThresholdMs: 1e12,
		now: () => clock.t,
		setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
		clearInterval: () => undefined,
		...extra
	});
}

/** Refreshes every 30 minutes for `hours`, Cexius moving each time. */
async function run(
	s: CompositeCachedPriceSource,
	clock: { t: number },
	cexius: { v: number | null },
	hours: number,
	moving = true
) {
	for (let i = 0; i < hours * 2; i++) {
		clock.t += HOUR / 2;
		if (moving && cexius.v !== null) cexius.v = cexius.v === 0.0006 ? 0.00061 : 0.0006;
		await s.refreshOnce();
	}
}

describe('the frozen-source watch', () => {
	it('six hours unchanged while Cexius moved: the feed is frozen', async () => {
		const clock = { t: T0 };
		const cx = feed(0.0006);
		const bf = feed(0.00049487);
		const s = blurtSource(cx, bf, clock);
		await s.refreshOnce();
		await run(s, clock, cx, 5.5);
		expect(s.isFrozen('blurt_price_feed')).toBe(false);
		await run(s, clock, cx, 1);
		expect(FROZEN_AFTER_MS_DEFAULT).toBe(6 * HOUR);
		expect(s.isFrozen('blurt_price_feed')).toBe(true);
		expect(s.isFrozen('cexius')).toBe(false);
		expect(s.priceReadings().find((r) => r.source === 'blurt_price_feed')?.status).toBe('frozen');
	});
	it('while frozen it stays out when Cexius is down: the federation serves, not the frozen value', async () => {
		const clock = { t: T0 };
		const cx = feed(0.0006);
		const bf = feed(0.00049487);
		const s = blurtSource(cx, bf, clock);
		await s.refreshOnce();
		await run(s, clock, cx, 7);
		cx.v = null;
		clock.t += HOUR;
		await s.refreshOnce();
		expect(s.currentDetailed()).toMatchObject({ source: 'federated', price: 0.00061 });
		expect(s.priceReadings().map((r) => r.status)).toEqual(['down', 'frozen']);
	});
	it('it comes back as soon as its reading moves', async () => {
		const clock = { t: T0 };
		const cx = feed(0.0006);
		const bf = feed(0.00049487);
		const s = blurtSource(cx, bf, clock);
		await s.refreshOnce();
		await run(s, clock, cx, 7);
		cx.v = null;
		bf.v = 0.00059;
		clock.t += HOUR;
		await s.refreshOnce();
		expect(s.currentDetailed()).toMatchObject({ source: 'blurt_price_feed', price: 0.00059 });
	});
	it('a quiet market freezes nothing: nothing moved, nothing is judged', async () => {
		const clock = { t: T0 };
		const cx = feed(0.0006);
		const bf = feed(0.0006);
		const s = blurtSource(cx, bf, clock);
		await s.refreshOnce();
		await run(s, clock, cx, 12, false);
		expect(s.isFrozen('blurt_price_feed')).toBe(false);
		expect(s.isFrozen('cexius')).toBe(false);
	});
	it('the federation and morphit_native are never judged', async () => {
		const clock = { t: T0 };
		const cx = feed(0.0006);
		const s = new CompositeCachedPriceSource({
			primaryUpstreams: [
				{ name: 'federated', fetch: async () => 0.0005 },
				{ name: 'cexius', fetch: cx.fetch }
			],
			upstreams: [],
			staticFloor: 0.002,
			refreshIntervalMs: 300_000,
			now: () => clock.t,
			setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
			clearInterval: () => undefined
		});
		await s.refreshOnce();
		await run(s, clock, cx, 8);
		expect(s.isFrozen('federated')).toBe(false);
		expect(s.currentDetailed().source).toBe('federated');
	});
	it('…even from rows an older build left in the store, and they freeze nothing else', async () => {
		const clock = { t: T0 + 10 * HOUR };
		const mem = memoryStore([
			{ source: 'federated', lastValue: 0.0005, firstSeenAt: T0, lastChangeAt: T0 },
			{ source: 'morphit_native', lastValue: 0.0007, firstSeenAt: T0, lastChangeAt: T0 + 9 * HOUR },
			{ source: 'cexius', lastValue: 0.0006, firstSeenAt: T0, lastChangeAt: T0 + HOUR }
		]);
		const s = new CompositeCachedPriceSource({
			primaryUpstreams: [
				{ name: 'federated', fetch: async () => 0.0005 },
				{ name: 'cexius', fetch: async () => 0.0006 }
			],
			upstreams: [],
			staticFloor: 0.002,
			refreshIntervalMs: 300_000,
			now: () => clock.t,
			sourceState: mem.store,
			setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
			clearInterval: () => undefined
		});
		await s.refreshOnce();
		expect(s.isFrozen('federated')).toBe(false);
		expect(s.isFrozen('cexius')).toBe(false);
		// and it never writes them
		const writes: string[] = [];
		const t = new CompositeCachedPriceSource({
			primaryUpstreams: [{ name: 'federated', fetch: async () => 0.0005 }],
			upstreams: [],
			staticFloor: 0.002,
			refreshIntervalMs: 300_000,
			sourceState: { load: async () => [], save: async (r) => void writes.push(r.source) },
			setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
			clearInterval: () => undefined
		});
		await t.refreshOnce();
		expect(writes).toEqual([]);
	});
	it('a frozen aggregator is left out of the average too', async () => {
		const clock = { t: T0 };
		const moving = feed(100_000);
		const s = new CompositeCachedPriceSource({
			upstreams: [
				{ name: 'coingecko', fetch: moving.fetch },
				{ name: 'coinlore', fetch: async () => 50_000 }
			],
			outlierTolerance: 1,
			plausibleMin: 1_000,
			plausibleMax: 10_000_000,
			staticFloor: 60_000,
			refreshIntervalMs: 300_000,
			now: () => clock.t,
			setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
			clearInterval: () => undefined
		});
		await s.refreshOnce();
		expect(s.currentDetailed().price).toBe(75_000);
		for (let i = 0; i < 14; i++) {
			clock.t += HOUR / 2;
			moving.v = moving.v === 100_000 ? 100_001 : 100_000;
			await s.refreshOnce();
		}
		expect(s.isFrozen('coinlore')).toBe(true);
		expect(s.currentDetailed().price).toBeGreaterThanOrEqual(100_000);
	});
	it('remembers across a restart: a frozen feed stays out after a reboot', async () => {
		const clock = { t: T0 };
		const cx = feed(0.0006);
		const bf = feed(0.00049487);
		const mem = memoryStore();
		const first = blurtSource(cx, bf, clock, { sourceState: mem.store });
		await first.refreshOnce();
		await run(first, clock, cx, 7);
		await new Promise((r) => setImmediate(r));
		expect(mem.saved.get('blurt_price_feed')).toMatchObject({
			lastValue: 0.00049487,
			lastChangeAt: T0
		});
		// Reboot: a new source, the same store, Cexius down.
		cx.v = null;
		clock.t += HOUR;
		const second = blurtSource(cx, bf, clock, { sourceState: mem.store });
		await second.refreshOnce();
		expect(second.currentDetailed().source).toBe('federated');
		// Without the store the watch starts afresh and the frozen value would serve.
		const forgetful = blurtSource(cx, bf, clock);
		await forgetful.refreshOnce();
		expect(forgetful.currentDetailed().source).toBe('blurt_price_feed');
	});
	it('a failing store never stops the price', async () => {
		const clock = { t: T0 };
		const cx = feed(0.0006);
		const bf = feed(0.0005);
		const s = blurtSource(cx, bf, clock, {
			sourceState: {
				load: async () => {
					throw new Error('db down');
				},
				save: async () => {
					throw new Error('db down');
				}
			}
		});
		await s.refreshOnce();
		await new Promise((r) => setImmediate(r));
		expect(s.currentDetailed()).toMatchObject({ source: 'cexius', price: 0.0006 });
	});
});
