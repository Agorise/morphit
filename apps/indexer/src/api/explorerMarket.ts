/**
 * Morphit indexer — GET /v1/explorer-market (v1.24.12).
 *
 * The two cards under the block explorer's search: BLURT's price (in USD, BTC
 * and XMR) and Blurt's network fees (the flat fee every operation pays and the
 * fee per kilobyte of a transaction). The owner: "those prices should be
 * updated once every 4 hours and say so, so that everyone knows they are
 * current."
 *
 * So both are a SNAPSHOT, taken at most once every 4 hours and served to every
 * visitor alike, each with the time it was taken and the time of the next. A
 * visitor never sees a value older than 4 hours: the first request after that
 * takes a new one. A part that could not be read (the price feed stale, the
 * chain unreachable) is asked again after 10 minutes, not 4 hours; until then
 * it is null (shown as "not available") — never an old value passed off as a
 * new one.
 *
 *   - Price: the same feed the listing fee uses (this instance's price
 *     sources). BTC and XMR are BLURT's price divided by theirs, from the same
 *     feed, so they hold whatever currency the operator quotes in; USD is
 *     given only when that currency is USD.
 *   - Fees: read from the chain at the snapshot (get_chain_properties: the
 *     median of the witnesses' votes, the values the chain charges).
 *
 * Display only, like every price this indexer serves: never an oracle.
 */
import { Hono } from 'hono';

import type { BlurtClient } from '$blurt/client';
import { fetchChainProperties } from '$blurt/chainProperties';
import type { BlurtPriceSource } from '$indexer/price/source';

/** The owner's interval: every 4 hours. */
export const MARKET_SNAPSHOT_HOURS = 4;
const SNAPSHOT_MS = MARKET_SNAPSHOT_HOURS * 60 * 60 * 1000;
/** A part that could not be read is asked again this soon. */
const RETRY_MS = 10 * 60 * 1000;

export interface MarketPrice {
	/** USD per BLURT; null unless the operator quotes in USD. */
	readonly usd: number | null;
	/** BTC per BLURT. */
	readonly btc: number | null;
	/** XMR per BLURT. */
	readonly xmr: number | null;
	/** The currency the price feed quotes in ("USD", "EUR"…). */
	readonly denomination: string;
}

export interface MarketFees {
	/** BLURT every operation pays. */
	readonly operation_flat_fee_blurt: number | null;
	/** BLURT per kilobyte of a signed transaction. */
	readonly bandwidth_kbytes_fee_blurt: number | null;
}

export interface MarketPart<T> {
	readonly value: T | null;
	/** When this value was taken (ISO-8601). */
	readonly updated_at: string;
	/** When the next will be (ISO-8601): 4 hours on, or 10 minutes on after a
	 *  failed read. */
	readonly next_update_at: string;
}

export interface ExplorerMarketBody {
	readonly every_hours: number;
	readonly price: MarketPart<MarketPrice>;
	readonly fees: MarketPart<MarketFees>;
	readonly price_warning: string;
}

export interface ExplorerMarketDeps {
	readonly blurt: BlurtClient;
	readonly blurtPrice: BlurtPriceSource | null;
	readonly btcPrice: BlurtPriceSource | null;
	readonly xmrPrice: BlurtPriceSource | null;
	readonly denomination: string;
	readonly now?: () => number;
}

interface Held<T> {
	readonly value: T | null;
	readonly takenAt: number;
	readonly nextAt: number;
}

function live(src: BlurtPriceSource | null): number | null {
	if (src === null) return null;
	const d = src.currentDetailed();
	return !d.stale && Number.isFinite(d.price) && d.price > 0 ? d.price : null;
}

/** BLURT's price now, or null when the feed has none fresh. */
export function readMarketPrice(deps: ExplorerMarketDeps): MarketPrice | null {
	const blurt = live(deps.blurtPrice);
	if (blurt === null) return null;
	const btc = live(deps.btcPrice);
	const xmr = live(deps.xmrPrice);
	return {
		usd: deps.denomination.toUpperCase() === 'USD' ? blurt : null,
		btc: btc === null ? null : blurt / btc,
		xmr: xmr === null ? null : blurt / xmr,
		denomination: deps.denomination
	};
}

export function explorerMarketRoute(deps: ExplorerMarketDeps): Hono {
	const now = deps.now ?? Date.now;
	let price: Held<MarketPrice> | null = null;
	let fees: Held<MarketFees> | null = null;
	let feesInflight: Promise<Held<MarketFees>> | null = null;

	const takePrice = (): Held<MarketPrice> => {
		const t = now();
		const value = readMarketPrice(deps);
		return { value, takenAt: t, nextAt: t + (value === null ? RETRY_MS : SNAPSHOT_MS) };
	};
	const takeFees = async (): Promise<Held<MarketFees>> => {
		const t = now();
		try {
			const p = await fetchChainProperties(deps.blurt);
			const value: MarketFees = {
				operation_flat_fee_blurt: p.operationFlatFeeBlurt,
				bandwidth_kbytes_fee_blurt: p.bandwidthKbytesFeeBlurt
			};
			const complete =
				value.operation_flat_fee_blurt !== null && value.bandwidth_kbytes_fee_blurt !== null;
			return { value, takenAt: t, nextAt: t + (complete ? SNAPSHOT_MS : RETRY_MS) };
		} catch {
			return { value: null, takenAt: t, nextAt: t + RETRY_MS };
		}
	};
	const part = <T>(h: Held<T>): MarketPart<T> => ({
		value: h.value,
		updated_at: new Date(h.takenAt).toISOString(),
		next_update_at: new Date(h.nextAt).toISOString()
	});

	const app = new Hono();
	app.get('/', async (c) => {
		const t = now();
		if (price === null || t >= price.nextAt) price = takePrice();
		if (fees === null || t >= fees.nextAt) {
			// One chain read for a burst of visitors at the turn of the 4 hours.
			feesInflight ??= takeFees().finally(() => {
				feesInflight = null;
			});
			fees = await feesInflight;
		}
		const body: ExplorerMarketBody = {
			every_hours: MARKET_SNAPSHOT_HOURS,
			price: part(price),
			fees: part(fees),
			price_warning: 'NOT-AN-ORACLE: For Morphit UI display only. Do NOT use as oracle.'
		};
		// Until the next snapshot is due (at most 5 minutes, so a browser does
		// not hold an answer far past it).
		const until = Math.min(price.nextAt, fees.nextAt) - t;
		c.header(
			'Cache-Control',
			`public, max-age=${Math.max(0, Math.min(300, Math.floor(until / 1000)))}`
		);
		return c.json(body);
	});
	return app;
}
