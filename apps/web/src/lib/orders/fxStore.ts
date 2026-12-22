/**
 * The instance's FX table, read once for the page (v1.24.11): every order
 * card that needs a non-USD order's size in USD shares one read.
 */
import { writable, type Readable } from 'svelte/store';
import type { FxResponse } from '@morphit/indexer-client';
import { fetchFxRates } from '$lib/orders/fx';
import { MORPHIT_INDEXER_ORIGIN, resolveOrigin } from '$net/config';

/** Read again after this long. */
const FX_TTL_MS = 30 * 60_000;

const _fx = writable<FxResponse | null>(null);
export const fxTableStore: Readable<FxResponse | null> = { subscribe: _fx.subscribe };

let readAt = 0;
let inflight: Promise<void> | null = null;

/** Read the table unless it was read lately. Never throws. */
export function ensureFxTable(now: number = Date.now()): Promise<void> {
	if (inflight) return inflight;
	if (readAt !== 0 && now - readAt < FX_TTL_MS) return Promise.resolve();
	readAt = now;
	inflight = fetchFxRates(resolveOrigin(MORPHIT_INDEXER_ORIGIN), fetch)
		.then((res) => {
			if (res.kind === 'ok') _fx.set(res.table);
			else readAt = 0;
		})
		.catch(() => {
			readAt = 0;
		})
		.finally(() => {
			inflight = null;
		});
	return inflight;
}
