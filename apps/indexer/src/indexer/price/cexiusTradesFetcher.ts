/**
 * Cexius BLURT/USDT trades → BLURT's price (v1.24.11).
 *
 * Hive-Engine was hacked and went down in December 2026, and
 * api.blurt.blog/price_info (which reads only Hive-Engine's market) froze on
 * its last value. Cexius (cexius.com) is the market that still trades BLURT.
 * Its ticker's "last" is ONE trade, however small or old; so the price is the
 * MEDIAN of Cexius's BLURT/USDT trades of the last 24 hours: one odd trade
 * cannot move it, and a market where nobody traded for a day gives no price
 * (null), never a stale one.
 *
 * Endpoint: GET {base}/markets/{market}/trades?limit=100&page=N
 *           (base https://cexius.com/api/v2; newest first)
 * Response: [ { "id": "11f8ea72-…", "trade_id": "11f8ea72-…",
 *               "market": "BLURT-USDT", "price": "0.00060007",
 *               "amount": "321.4478", "quote_unit": "USDT",
 *               "created_at": "2026-12-21T16:01:47Z", "timestamp": "", … }, … ]
 *   (Every value is a string. The API docs also show `timestamp` as unix
 *   seconds; either time is read.)
 *
 * Each call pages back until it meets a trade it already has, or one older
 * than the window, or a short page (at most MAX_PAGES_PER_CALL pages, so a
 * first call on a busy market stays bounded; the next calls fill the rest).
 * Trades are remembered by id for the window (at most MAX_REMEMBERED), so a
 * refresh normally asks for one page. When Cexius does not answer, the
 * remembered window still gives its median: those trades really happened
 * within the last 24 hours.
 *
 * Quoted in USDT (USDT≈USD), so it is used only when the instance prices in
 * USD. Contract: never throws; returns a positive number or null.
 */

import { logger } from '$log';
import type { PriceFetch } from '$indexer/price/source';
import {
	priceUpstreamFetchInit,
	priceUpstreamHeaders,
	readPriceBodyCapped
} from '$indexer/price/priceFetchUtil';

const log = logger('price-cexius');

/** The trades a price is made of: those of the last 24 hours. */
export const CEXIUS_TRADES_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Trades asked for per page (Cexius's own maximum is 1000). */
export const CEXIUS_TRADES_PAGE_SIZE = 100;
/** Pages asked for in one call at most. */
export const MAX_PAGES_PER_CALL = 30;
/** Trades remembered at most (the newest kept). */
export const MAX_REMEMBERED = 10_000;
/** A page of 100 trades is about 55 KB; room for a wordier answer. */
const TRADES_PAGE_MAX_BYTES = 512 * 1024;

export interface CexiusTradesConfig {
	/** Base URL. Default: https://cexius.com/api/v2 */
	readonly baseUrl: string;
	/** Market id, e.g. 'BLURT-USDT'. */
	readonly market: string;
	/** Per request. */
	readonly timeoutMs: number;
	readonly fetchImpl?: typeof globalThis.fetch;
	/** Clock (tests). */
	readonly now?: () => number;
	/** Window (tests); default CEXIUS_TRADES_WINDOW_MS. */
	readonly windowMs?: number;
}

export interface CexiusTrade {
	readonly id: string;
	readonly price: number;
	/** ms since the epoch. */
	readonly at: number;
}

function timeOf(t: Record<string, unknown>): number | null {
	if (typeof t.created_at === 'string' && t.created_at !== '') {
		const ms = Date.parse(t.created_at);
		if (Number.isFinite(ms)) return ms;
	}
	const ts = t.timestamp;
	if (
		(typeof ts === 'number' || (typeof ts === 'string' && ts.trim() !== '')) &&
		Number.isFinite(Number(ts))
	) {
		const n = Number(ts);
		if (n > 0) return n > 1e12 ? n : n * 1000;
	}
	return null;
}

/** One trade of a Cexius trades answer for `market`, or null. PURE. */
export function parseCexiusTrade(raw: unknown, market: string): CexiusTrade | null {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
	const t = raw as Record<string, unknown>;
	const m = t.market ?? t.market_id;
	if (m !== undefined && m !== market) return null;
	if (t.quote_unit !== undefined && t.quote_unit !== 'USDT') return null;
	const rawId = t.id ?? t.trade_id;
	if (typeof rawId !== 'string' && typeof rawId !== 'number') return null;
	const id = String(rawId);
	if (id === '') return null;
	if (typeof t.price !== 'string' && typeof t.price !== 'number') return null;
	const price = Number(t.price);
	if (!Number.isFinite(price) || price <= 0) return null;
	const at = timeOf(t);
	if (at === null) return null;
	return { id, price, at };
}

/** The median of `prices` (the mean of the middle two for an even count);
 *  null for none. PURE. */
export function medianPrice(prices: readonly number[]): number | null {
	if (prices.length === 0) return null;
	const s = [...prices].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function createCexiusTradesFetcher(config: CexiusTradesConfig): PriceFetch {
	const fetchImpl = config.fetchImpl ?? globalThis.fetch;
	const now = config.now ?? (() => Date.now());
	const windowMs = config.windowMs ?? CEXIUS_TRADES_WINDOW_MS;
	const base = config.baseUrl.replace(/\/+$/, '');
	const urlOf = (page: number): string =>
		`${base}/markets/${encodeURIComponent(config.market)}/trades?limit=${CEXIUS_TRADES_PAGE_SIZE}&page=${page}`;
	/** Remembered trades by id. */
	const known = new Map<string, CexiusTrade>();

	/** One page: the parsed trades, or null when Cexius did not answer well. */
	async function page(n: number): Promise<CexiusTrade[] | null> {
		const url = urlOf(n);
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), config.timeoutMs);
		try {
			const res = await fetchImpl(url, {
				...priceUpstreamFetchInit(ac.signal),
				headers: priceUpstreamHeaders()
			});
			if (!res.ok) {
				log.warn(res.status === 429 ? 'rate_limited' : 'http_not_ok', {
					market: config.market,
					status: res.status
				});
				await res.body?.cancel().catch(() => undefined);
				return null;
			}
			const body = JSON.parse(
				await readPriceBodyCapped(res, ac, url, TRADES_PAGE_MAX_BYTES)
			) as unknown;
			if (!Array.isArray(body)) {
				log.warn('unexpected_shape', { market: config.market });
				return null;
			}
			const out: CexiusTrade[] = [];
			for (const raw of body) {
				const t = parseCexiusTrade(raw, config.market);
				if (t !== null) out.push(t);
			}
			if (body.length > 0 && out.length === 0) {
				log.warn('unexpected_shape', { market: config.market });
				return null;
			}
			// A short page means the end of the list.
			return body.length < CEXIUS_TRADES_PAGE_SIZE ? Object.assign(out, { last: true }) : out;
		} catch (err) {
			log.warn('fetch_error', { market: config.market }, err);
			return null;
		} finally {
			clearTimeout(timer);
		}
	}

	/** Until the first walk has reached the start of the window (a trade older
	 *  than it, or the end of the list), the page that walk goes on from. */
	let fillFrom: number | null = 1;

	return async function fetchCexiusTrades(): Promise<number | null> {
		const t = now();
		const since = t - windowMs;
		let reached = false;
		// The first fill goes on where it stopped and does not stop at trades it
		// already has; afterwards each call reads from the top until it meets one.
		const filling = fillFrom !== null;
		let n = fillFrom ?? 1;
		let ended = false;
		for (let asked = 0; asked < MAX_PAGES_PER_CALL; asked++, n++) {
			const trades = await page(n);
			if (trades === null) break;
			reached = true;
			let stop = (trades as { last?: boolean }).last === true || trades.length === 0;
			for (const tr of trades) {
				if (tr.at < since) {
					stop = true;
					continue;
				}
				if (known.has(tr.id)) {
					if (!filling) stop = true;
					continue;
				}
				// A trade stamped in the future is not counted.
				if (tr.at > t + 5 * 60 * 1000) continue;
				known.set(tr.id, tr);
			}
			if (stop) {
				ended = true;
				break;
			}
		}
		if (filling) fillFrom = ended ? null : reached ? n : fillFrom;
		// Forget what left the window, and keep the newest MAX_REMEMBERED.
		for (const [id, tr] of known) if (tr.at < since) known.delete(id);
		if (known.size > MAX_REMEMBERED) {
			const oldest = [...known.values()].sort((a, b) => a.at - b.at);
			for (const tr of oldest.slice(0, known.size - MAX_REMEMBERED)) known.delete(tr.id);
		}
		const price = medianPrice([...known.values()].map((tr) => tr.price));
		if (price === null) {
			log.info(reached ? 'no_trades_in_window' : 'unreachable_no_trades_remembered', {
				market: config.market
			});
		} else if (!reached) {
			log.info('unreachable_serving_remembered', { market: config.market, trades: known.size });
		}
		return price;
	};
}
