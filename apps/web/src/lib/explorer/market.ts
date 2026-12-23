/**
 * v1.24.12 — the block explorer's data from this instance's indexer: the price
 * and fee cards (GET /v1/explorer-market, one snapshot every 4 hours) and a
 * block by time (GET /v1/chain/block-at). Same origin, so the browser asks no
 * price service or Blurt node of its own.
 */
import { fetchWithTimeout } from '$net/fetchWithTimeout';

export interface ExplorerMarketPart<T> {
	readonly value: T | null;
	readonly updated_at: string;
	readonly next_update_at: string;
}

export interface ExplorerMarket {
	readonly every_hours: number;
	readonly price: ExplorerMarketPart<{
		readonly usd: number | null;
		readonly btc: number | null;
		readonly xmr: number | null;
		readonly denomination: string;
	}>;
	readonly fees: ExplorerMarketPart<{
		readonly operation_flat_fee_blurt: number | null;
		readonly bandwidth_kbytes_fee_blurt: number | null;
	}>;
}

const TIMEOUT_MS = 15_000;

/** A fetch with its time limit; the default is fetchWithTimeout, which gives a
 *  page on .onion / .i2p the hidden-transport floor. */
export type GetFetch = (url: string, init: RequestInit) => Promise<Response>;
const defaultFetch: GetFetch = (url, init) => fetchWithTimeout(url, init, TIMEOUT_MS);

async function getJson(url: string, fetchImpl: GetFetch): Promise<unknown> {
	try {
		const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
		if (!res.ok) return null;
		return await res.json();
	} catch {
		return null;
	}
}

const isNumOrNull = (v: unknown): v is number | null =>
	v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
const isIso = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));

/** The cards' data, or null when the indexer cannot be read or answers
 *  something else (an older indexer has no such endpoint). */
export async function fetchExplorerMarket(
	indexerOrigin: string,
	fetchImpl: GetFetch = defaultFetch
): Promise<ExplorerMarket | null> {
	const b = (await getJson(`${indexerOrigin}/v1/explorer-market`, fetchImpl)) as Record<
		string,
		unknown
	> | null;
	if (b === null || typeof b !== 'object' || typeof b.every_hours !== 'number') return null;
	const price = b.price as Record<string, unknown> | undefined;
	const fees = b.fees as Record<string, unknown> | undefined;
	if (!price || !fees) return null;
	for (const p of [price, fees]) {
		if (!isIso(p.updated_at) || !isIso(p.next_update_at)) return null;
	}
	const pv = price.value as Record<string, unknown> | null;
	const fv = fees.value as Record<string, unknown> | null;
	if (pv !== null && (!isNumOrNull(pv.usd) || !isNumOrNull(pv.btc) || !isNumOrNull(pv.xmr))) {
		return null;
	}
	if (
		fv !== null &&
		(!isNumOrNull(fv.operation_flat_fee_blurt) || !isNumOrNull(fv.bandwidth_kbytes_fee_blurt))
	) {
		return null;
	}
	return b as unknown as ExplorerMarket;
}

/** The first block produced at or after `seconds` (UTC), or null when the
 *  indexer could not say. */
export async function fetchBlockAtTime(
	indexerOrigin: string,
	seconds: number,
	fetchImpl: GetFetch = defaultFetch
): Promise<number | null> {
	const b = (await getJson(
		`${indexerOrigin}/v1/chain/block-at?time=${Math.floor(seconds)}`,
		fetchImpl
	)) as { block?: unknown } | null;
	const n = b?.block;
	return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 ? n : null;
}
