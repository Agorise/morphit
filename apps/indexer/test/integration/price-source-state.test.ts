/**
 * v1.24.11 — the frozen-source watch's memory in Postgres (migration v77,
 * price_source_state): rows round-trip per asset and fiat, and a frozen feed
 * stays out after a restart that reads them back.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CompositeCachedPriceSource } from '../../src/indexer/price/compositeSource';
import { priceSourceStateStore } from '../../src/indexer/price/priceSourceState';
import { INTEGRATION_ENABLED, setupWithMigrations, type IntegrationFixture } from './harness';

const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-21T00:00:00Z');

describe.skipIf(!INTEGRATION_ENABLED)('price_source_state (v77)', () => {
	let fx: IntegrationFixture;
	beforeAll(async () => {
		fx = await setupWithMigrations();
	});
	afterAll(async () => {
		if (fx) await fx.teardown();
	});
	beforeEach(async () => {
		await fx.db.query(`TRUNCATE price_source_state`);
	});

	it('saves, updates and loads a source per asset and fiat', async () => {
		const blurt = priceSourceStateStore(fx.db, 'blurt', 'usd');
		const btc = priceSourceStateStore(fx.db, 'BTC', 'USD');
		await blurt.save({ source: 'cexius', lastValue: 0.0006, firstSeenAt: T0, lastChangeAt: T0 });
		await blurt.save({
			source: 'cexius',
			lastValue: 0.00061,
			firstSeenAt: T0 + HOUR,
			lastChangeAt: T0 + HOUR
		});
		await btc.save({ source: 'pricenodes', lastValue: 90_000, firstSeenAt: T0, lastChangeAt: T0 });
		// an older save landing late does not overwrite a newer one
		await blurt.save({ source: 'cexius', lastValue: 0.0006, firstSeenAt: T0, lastChangeAt: T0 });
		expect(await blurt.load()).toEqual([
			// first_seen_at keeps the first sighting
			{ source: 'cexius', lastValue: 0.00061, firstSeenAt: T0, lastChangeAt: T0 + HOUR }
		]);
		expect((await btc.load()).map((r) => r.source)).toEqual(['pricenodes']);
		const row = await fx.db.query(
			`SELECT asset, denomination_fiat FROM price_source_state WHERE source = 'cexius'`
		);
		expect(row.rows[0]).toEqual({ asset: 'BLURT', denomination_fiat: 'USD' });
	});

	it('a frozen feed stays out after a restart', async () => {
		const clock = { t: T0 };
		let cexius: number | null = 0.0006;
		const make = () =>
			new CompositeCachedPriceSource({
				primaryUpstreams: [
					{ name: 'cexius', fetch: async () => cexius },
					{ name: 'blurt_price_feed', fetch: async () => 0.00049487 }
				],
				upstreams: [],
				staticFloor: 0.002,
				refreshIntervalMs: 300_000,
				staleThresholdMs: 1e12,
				now: () => clock.t,
				sourceState: priceSourceStateStore(fx.db, 'BLURT', 'USD'),
				setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
				clearInterval: () => undefined
			});
		const first = make();
		await first.refreshOnce();
		for (let i = 0; i < 14; i++) {
			clock.t += HOUR / 2;
			cexius = cexius === 0.0006 ? 0.00061 : 0.0006;
			await first.refreshOnce();
		}
		expect(first.isFrozen('blurt_price_feed')).toBe(true);
		// Let the saves land (they are not awaited by the refresh, and a test
		// fires all of them within a few milliseconds): the feed's first
		// sighting and Cexius's last change are both stored.
		const want = `blurt_price_feed@${T0} cexius@${clock.t}`;
		for (let i = 0; i < 500; i++) {
			const r = await fx.db.query<{ source: string; last_change_at: Date }>(
				`SELECT source, last_change_at FROM price_source_state ORDER BY source`
			);
			if (
				r.rows.map((x) => `${x.source}@${new Date(x.last_change_at).getTime()}`).join(' ') === want
			)
				break;
			await new Promise((res) => setImmediate(res));
		}
		cexius = null;
		clock.t += HOUR;
		const second = make();
		await second.refreshOnce();
		expect(second.isFrozen('blurt_price_feed')).toBe(true);
		expect(second.currentDetailed().source).toBe('static_floor');
	});
});
