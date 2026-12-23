/**
 * v1.24.12: GET /v1/explorer-market — the explorer's price and fee cards, one
 * snapshot every 4 hours for every visitor, a failed part asked again after 10
 * minutes, and never an old value passed off as a new one.
 */
import { describe, expect, it } from 'vitest';

import { explorerMarketRoute, type ExplorerMarketBody } from '$api/explorerMarket';
import type { BlurtClient } from '$blurt/client';
import type { BlurtPriceSource } from '$indexer/price/source';

const H = 60 * 60 * 1000;

function source(state: { price: number; stale: boolean }): BlurtPriceSource {
	return {
		currentDetailed: () => ({ ...state, source: 'test', updated_at: new Date(0) })
	} as unknown as BlurtPriceSource;
}

function setup(denomination = 'USD') {
	let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
	const blurtState = { price: 0.0016, stale: false };
	const btcState = { price: 100_000, stale: false };
	const xmrState = { price: 400, stale: false };
	const chain = { up: true, reads: 0, flat: '0.050 BLURT', kb: '0.200 BLURT' };
	const blurt = {
		callCondenser: async (method: string) => {
			if (method !== 'get_chain_properties') throw new Error(method);
			chain.reads++;
			if (!chain.up) throw new TypeError('fetch failed');
			return {
				account_creation_fee: '10.000 BLURT',
				maximum_block_size: 65536,
				operation_flat_fee: chain.flat,
				bandwidth_kbytes_fee: chain.kb
			};
		}
	} as unknown as BlurtClient;
	const app = explorerMarketRoute({
		blurt,
		blurtPrice: source(blurtState),
		btcPrice: source(btcState),
		xmrPrice: source(xmrState),
		denomination,
		now: () => clock
	});
	const get = async () => (await (await app.request('/')).json()) as ExplorerMarketBody;
	return {
		get,
		advance: (ms: number) => (clock += ms),
		blurtState,
		chain,
		at: () => clock
	};
}

describe('GET /v1/explorer-market', () => {
	it('BLURT in USD, BTC and XMR, and both fees, each with when it was taken', async () => {
		const t = setup();
		const b = await t.get();
		expect(b.every_hours).toBe(4);
		expect(b.price.value?.usd).toBeCloseTo(0.0016, 10);
		expect(b.price.value?.btc).toBeCloseTo(0.0016 / 100_000, 15);
		expect(b.price.value?.xmr).toBeCloseTo(0.0016 / 400, 12);
		expect(b.fees.value).toEqual({
			operation_flat_fee_blurt: 0.05,
			bandwidth_kbytes_fee_blurt: 0.2
		});
		expect(b.price.updated_at).toBe(new Date(t.at()).toISOString());
		expect(b.price.next_update_at).toBe(new Date(t.at() + 4 * H).toISOString());
	});

	it('the same snapshot for 4 hours, whatever the feed does meanwhile; a new one after', async () => {
		const t = setup();
		const first = await t.get();
		t.blurtState.price = 0.002;
		t.chain.flat = '0.060 BLURT';
		t.advance(4 * H - 1000);
		const same = await t.get();
		expect(same.price.value?.usd).toBeCloseTo(0.0016, 10);
		expect(same.fees.value?.operation_flat_fee_blurt).toBe(0.05);
		expect(same.price.updated_at).toBe(first.price.updated_at);
		expect(t.chain.reads).toBe(1);
		t.advance(1000);
		const next = await t.get();
		expect(next.price.value?.usd).toBeCloseTo(0.002, 10);
		expect(next.fees.value?.operation_flat_fee_blurt).toBe(0.06);
		expect(t.chain.reads).toBe(2);
	});

	it('a stale feed: no price (not an old one), asked again after 10 minutes', async () => {
		const t = setup();
		t.blurtState.stale = true;
		const b = await t.get();
		expect(b.price.value).toBeNull();
		expect(b.price.next_update_at).toBe(new Date(t.at() + 10 * 60 * 1000).toISOString());
		t.blurtState.stale = false;
		t.advance(10 * 60 * 1000);
		expect((await t.get()).price.value?.usd).toBeCloseTo(0.0016, 10);
	});

	it('the chain unreachable: no fees, asked again after 10 minutes', async () => {
		const t = setup();
		t.chain.up = false;
		const b = await t.get();
		expect(b.fees.value).toBeNull();
		t.chain.up = true;
		t.advance(9 * 60 * 1000);
		expect((await t.get()).fees.value).toBeNull();
		t.advance(60 * 1000);
		expect((await t.get()).fees.value?.bandwidth_kbytes_fee_blurt).toBe(0.2);
	});

	it('an operator quoting in EUR: BTC and XMR still, no USD', async () => {
		const t = setup('EUR');
		const b = await t.get();
		expect(b.price.value?.usd).toBeNull();
		expect(b.price.value?.denomination).toBe('EUR');
		expect(b.price.value?.btc).toBeCloseTo(0.0016 / 100_000, 15);
	});
});
