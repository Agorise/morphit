/**
 * v1.24.12: the explorer's price and fee cards and block-by-time lookup read
 * from this instance's indexer, and refuse an answer of the wrong shape.
 */
import { describe, expect, it } from 'vitest';

import { fetchBlockAtTime, fetchExplorerMarket } from './market';

const ORIGIN = 'https://m.example';
const GOOD = {
	every_hours: 4,
	price: {
		value: { usd: 0.0016, btc: 1.6e-8, xmr: 4e-6, denomination: 'USD' },
		updated_at: '2026-12-22T12:00:00.000Z',
		next_update_at: '2026-12-22T16:00:00.000Z'
	},
	fees: {
		value: { operation_flat_fee_blurt: 0.05, bandwidth_kbytes_fee_blurt: 0.2 },
		updated_at: '2026-12-22T12:00:00.000Z',
		next_update_at: '2026-12-22T16:00:00.000Z'
	}
};

function answering(body: unknown, status = 200) {
	const asked: string[] = [];
	const f = (async (url: string) => {
		asked.push(url);
		return new Response(JSON.stringify(body), { status });
	}) as unknown as typeof fetch;
	return { f, asked };
}

describe('fetchExplorerMarket', () => {
	it('reads the snapshot from this instance', async () => {
		const { f, asked } = answering(GOOD);
		expect(await fetchExplorerMarket(ORIGIN, f)).toEqual(GOOD);
		expect(asked).toEqual([`${ORIGIN}/v1/explorer-market`]);
	});

	it('parts that are not available arrive as null and are kept as null', async () => {
		const { f } = answering({ ...GOOD, price: { ...GOOD.price, value: null } });
		expect((await fetchExplorerMarket(ORIGIN, f))?.price.value).toBeNull();
	});

	it('an older indexer (404), a wrong shape, a negative fee: null', async () => {
		expect(await fetchExplorerMarket(ORIGIN, answering({}, 404).f)).toBeNull();
		expect(await fetchExplorerMarket(ORIGIN, answering({ every_hours: 4 }).f)).toBeNull();
		const bad = {
			...GOOD,
			fees: {
				...GOOD.fees,
				value: { operation_flat_fee_blurt: -1, bandwidth_kbytes_fee_blurt: 0.2 }
			}
		};
		expect(await fetchExplorerMarket(ORIGIN, answering(bad).f)).toBeNull();
	});
});

describe('fetchBlockAtTime', () => {
	it('asks for the time in seconds and returns the block', async () => {
		const { f, asked } = answering({ block: 65_811_712 });
		expect(await fetchBlockAtTime(ORIGIN, 1764587409, f)).toBe(65_811_712);
		expect(asked).toEqual([`${ORIGIN}/v1/chain/block-at?time=1764587409`]);
	});

	it('no answer, or not a block number: null', async () => {
		expect(await fetchBlockAtTime(ORIGIN, 1, answering({}, 502).f)).toBeNull();
		expect(await fetchBlockAtTime(ORIGIN, 1, answering({ block: '5' }).f)).toBeNull();
		expect(await fetchBlockAtTime(ORIGIN, 1, answering({ block: 0 }).f)).toBeNull();
	});
});
