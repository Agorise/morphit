/**
 * v1.24.12: GET /v1/chain/block-at — the first block at or after a time, from
 * the head and block headers only (never get_block), with its answer kept once
 * it is settled.
 */
import { describe, expect, it } from 'vitest';

import { chainExplorerRoute, parseTimeQuery } from '$api/chainExplorer';
import type { BlurtClient } from '$blurt/client';
import type { Database } from '$db/pool';

const GENESIS = Date.UTC(2026, 0, 1) / 1000;
const HEAD = 100_000;
/** Block n is stamped GENESIS + 3(n - 1), except that slots after block 50,000
 *  are missed for 30 s once (so block 50,001 is 33 s after block 50,000). */
function timeOf(n: number): number {
	return GENESIS + 3 * (n - 1) + (n > 50_000 ? 30 : 0);
}
const stamp = (s: number) => new Date(s * 1000).toISOString().slice(0, 19);

function stubNode() {
	const calls: string[] = [];
	const blurt = {
		callCondenser: async (method: string, params: unknown[]) => {
			calls.push(method);
			if (method === 'get_dynamic_global_properties') {
				return { head_block_number: HEAD, time: stamp(timeOf(HEAD)) };
			}
			if (method === 'get_block_header') {
				const n = params[0] as number;
				return n >= 1 && n <= HEAD ? { timestamp: stamp(timeOf(n)) } : null;
			}
			throw new Error(`unexpected ${method}`);
		}
	} as unknown as BlurtClient;
	return { app: chainExplorerRoute(blurt, {} as Database), calls };
}

describe('GET /block-at', () => {
	it('finds the first block at or after the time, reading only headers', async () => {
		const { app, calls } = stubNode();
		const t = timeOf(42_424) - 1; // just before block 42,424
		const res = await app.request(`/block-at?time=${t}`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { block: number; block_time: string; reads: number };
		expect(body.block).toBe(42_424);
		expect(body.block_time).toBe(new Date(timeOf(42_424) * 1000).toISOString());
		expect(calls.filter((m) => m === 'get_block')).toEqual([]);
		expect(body.reads).toBeLessThanOrEqual(4);
	});

	it('inside missed slots: the first block after them', async () => {
		const { app } = stubNode();
		const res = await app.request(`/block-at?time=${timeOf(50_000) + 10}`);
		expect(((await res.json()) as { block: number }).block).toBe(50_001);
	});

	it('takes ISO-8601 with a zone', async () => {
		const { app } = stubNode();
		const iso = new Date(timeOf(7) * 1000).toISOString();
		const res = await app.request(`/block-at?time=${encodeURIComponent(iso)}`);
		expect(((await res.json()) as { block: number }).block).toBe(7);
	});

	it('a settled answer is kept: the same time asked again reads nothing', async () => {
		const { app, calls } = stubNode();
		const t = timeOf(31_337);
		await app.request(`/block-at?time=${t}`);
		const before = calls.length;
		const again = await app.request(`/block-at?time=${t}`);
		expect(((await again.json()) as { block: number }).block).toBe(31_337);
		expect(calls.length).toBe(before);
	});

	it('refuses a malformed or impossible time', async () => {
		const { app } = stubNode();
		for (const q of ['', 'yesterday', '2026-12-01', '2026-12-01T11:10:09', '12', '9999999999999']) {
			expect((await app.request(`/block-at?time=${encodeURIComponent(q)}`)).status).toBe(400);
		}
	});
});

describe('parseTimeQuery', () => {
	it('reads unix seconds and ISO with a zone, rounding a fraction up', () => {
		expect(parseTimeQuery('1764587409')).toBe(1764587409);
		expect(parseTimeQuery('2025-12-01T11:10:09Z')).toBe(Date.UTC(2025, 11, 1, 11, 10, 9) / 1000);
		expect(parseTimeQuery('2025-12-01T11:10:09.200Z')).toBe(
			Date.UTC(2025, 11, 1, 11, 10, 10) / 1000
		);
		expect(parseTimeQuery('2025-12-01T04:10:09-07:00')).toBe(
			Date.UTC(2025, 11, 1, 11, 10, 9) / 1000
		);
	});
});
