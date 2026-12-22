/**
 * The frozen-source watch's memory (v1.24.11, migration v77).
 *
 * CompositeCachedPriceSource leaves out a price source whose reading has not
 * changed for six hours while another source's has (api.blurt.blog froze on
 * its last value when Hive-Engine went down). It needs each source's last
 * reading and when it last changed to survive a restart, or a restart would
 * let a frozen source back in for six hours. One row per (asset, fiat,
 * source) in `price_source_state`; local state, never part of a snapshot.
 * Saves are not awaited by the refresh, so an older one landing late never
 * overwrites a newer one (the upsert keeps the later last_change_at).
 */

import type { Database } from '$db/pool';
import type { PriceSourceStateRow, PriceSourceStateStore } from '$indexer/price/compositeSource';

interface Row {
	source: string;
	last_value: number | string;
	first_seen_at: Date;
	last_change_at: Date;
}

export function priceSourceStateStore(
	db: Database,
	asset: string,
	denominationFiat: string
): PriceSourceStateStore {
	const a = asset.toUpperCase();
	const f = denominationFiat.toUpperCase();
	return {
		async load(): Promise<PriceSourceStateRow[]> {
			const r = await db.query<Row>(
				`SELECT source, last_value, first_seen_at, last_change_at
				   FROM price_source_state
				  WHERE asset = $1 AND denomination_fiat = $2`,
				[a, f]
			);
			return r.rows
				.map((row) => ({
					source: row.source,
					lastValue: Number(row.last_value),
					firstSeenAt: new Date(row.first_seen_at).getTime(),
					lastChangeAt: new Date(row.last_change_at).getTime()
				}))
				.filter(
					(row) =>
						Number.isFinite(row.lastValue) &&
						Number.isFinite(row.firstSeenAt) &&
						Number.isFinite(row.lastChangeAt)
				);
		},
		async save(row: PriceSourceStateRow): Promise<void> {
			await db.query(
				`INSERT INTO price_source_state
				        (asset, denomination_fiat, source, last_value, first_seen_at, last_change_at)
				 VALUES ($1, $2, $3, $4, $5, $6)
				 ON CONFLICT (asset, denomination_fiat, source) DO UPDATE
				    SET last_value = EXCLUDED.last_value,
				        last_change_at = EXCLUDED.last_change_at
				  WHERE price_source_state.last_change_at <= EXCLUDED.last_change_at`,
				[a, f, row.source, row.lastValue, new Date(row.firstSeenAt), new Date(row.lastChangeAt)]
			);
		}
	};
}
