/**
 * v1.24.11 (ADR-0055 M6) — new accounts start small: $100, $250, $500, then
 * no cap from 5 completed trades.
 */
import { describe, expect, it } from 'vitest';
import type { FxResponse } from '@morphit/indexer-client';

import { newTraderCapUsd, orderSizeUsd, overNewTraderCap } from './newTraderCap';

const fx = { base: 'USD', rates: { MXN: 20 } } as unknown as FxResponse;
const o = (min: number | null, max: number | null, fiat = 'USD') => ({
	amount_min: min,
	amount_max: max,
	fiat_currency: fiat
});

describe('newTraderCap', () => {
	it('the steps', () => {
		expect([0, 1, 2, 3, 4, 5, 40].map(newTraderCapUsd)).toEqual([
			100,
			250,
			250,
			500,
			500,
			null,
			null
		]);
	});
	it('the size is the maximum (else the minimum), in USD', () => {
		expect(orderSizeUsd(o(10, 300), null)).toBe(300);
		expect(orderSizeUsd(o(80, null), null)).toBe(80);
		expect(orderSizeUsd(o(100, 4000, 'MXN'), fx)).toBe(200);
		expect(orderSizeUsd(o(100, 4000, 'MXN'), null)).toBeNull();
	});
	it('over the cap: which cap; within, unknown, or free of it: null', () => {
		expect(overNewTraderCap(o(10, 300), 0, null)).toEqual({ capUsd: 100, trades: 0 });
		expect(overNewTraderCap(o(10, 100), 0, null)).toBeNull();
		expect(overNewTraderCap(o(10, 300), 1, null)).toEqual({ capUsd: 250, trades: 1 });
		expect(overNewTraderCap(o(10, 300), 3, null)).toBeNull();
		expect(overNewTraderCap(o(10, 9000), 5, null)).toBeNull();
		expect(overNewTraderCap(o(10, 300), null, null)).toBeNull();
		expect(overNewTraderCap(o(100, 4000, 'MXN'), 0, fx)).toEqual({ capUsd: 100, trades: 0 });
	});
});
