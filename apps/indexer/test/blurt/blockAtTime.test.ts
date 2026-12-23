/**
 * v1.24.12: finding the first block at or after a time (blurt/blockAtTime.ts)
 * against simulated chains — every slot filled, slots missed at random, long
 * runs of missed slots — each answer checked against a brute-force scan, and
 * the number of header reads counted.
 */
import { describe, expect, it } from 'vitest';

import {
	BlockAtTimeError,
	chainTimeToSeconds,
	findBlockAtTime,
	MAX_READS
} from '../../src/blurt/blockAtTime';

/** A chain of `n` blocks from `genesis`, one per 3-second slot; `missed(slot)`
 *  skips a slot (no block number is used up by a missed slot). */
function chain(n: number, genesis: number, missed: (slot: number) => boolean): number[] {
	const times: number[] = [];
	for (let slot = 0; times.length < n; slot++) {
		if (!missed(slot)) times.push(genesis + slot * 3);
	}
	return times; // times[i] is block i + 1
}

function reader(times: number[]) {
	let calls = 0;
	return {
		read: async (b: number) => {
			calls++;
			return b >= 1 && b <= times.length ? times[b - 1]! : null;
		},
		calls: () => calls
	};
}

/** The brute-force answer: the first block stamped >= target. */
function scan(times: number[], target: number): number {
	const i = times.findIndex((t) => t >= target);
	return i < 0 ? times.length : i + 1;
}

/** A seeded generator, so a failure repeats. */
function rng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 2 ** 32;
	};
}

const GENESIS = 1_593_820_800; // 2020-07-04T00:00:00Z

describe('findBlockAtTime', () => {
	it('every slot filled: one read, on any time', async () => {
		const times = chain(200_000, GENESIS, () => false);
		const head = times.length;
		for (const target of [GENESIS, GENESIS + 1, GENESIS + 300_000, times[head - 2]! + 1]) {
			const r = reader(times);
			const got = await findBlockAtTime(target, head, times[head - 1]!, r.read);
			expect(got.block).toBe(scan(times, target));
			expect(r.calls()).toBeLessThanOrEqual(1);
		}
	});

	it('one missed slot between the time and the head: at most two reads', async () => {
		const times = chain(200_000, GENESIS, (slot) => slot === 150_000);
		const head = times.length;
		for (const offset of [1, 2, 3, 4, 5, 1000, 12_345]) {
			const target = GENESIS + 3 * 100_000 + offset; // before the miss, between blocks
			const r = reader(times);
			const got = await findBlockAtTime(target, head, times[head - 1]!, r.read);
			expect(got.block).toBe(scan(times, target));
			expect(r.calls()).toBeLessThanOrEqual(2);
		}
	});

	it('1 slot in 50 missed at random: right every time, in a few reads', async () => {
		const rand = rng(7);
		const misses = new Set<number>();
		const times = chain(300_000, GENESIS, (slot) => {
			if (rand() < 0.02) misses.add(slot);
			return misses.has(slot);
		});
		const head = times.length;
		const headTime = times[head - 1]!;
		const pick = rng(11);
		let worst = 0;
		for (let i = 0; i < 400; i++) {
			const target = GENESIS + Math.floor(pick() * (headTime - GENESIS));
			const r = reader(times);
			const got = await findBlockAtTime(target, head, headTime, r.read);
			expect(got.block).toBe(scan(times, target));
			expect(got.blockTime).toBe(times[got.block - 1]);
			worst = Math.max(worst, r.calls());
		}
		// A handful of reads, not a scan (measured: see the log line).
		console.log(`worst reads over 400 times: ${worst}`);
		expect(worst).toBeLessThanOrEqual(7);
	});

	it('a long run of missed slots (a stalled chain): still right, bisection bounds the reads', async () => {
		// Blocks 1–1000 normal, then a stall of 50,000 slots, then normal again.
		const times = chain(100_000, GENESIS, (slot) => slot >= 1000 && slot < 51_000);
		const head = times.length;
		for (const target of [
			times[999]! + 1, // inside the stall: the first block after it
			times[999]! + 75_000,
			times[1000]!,
			GENESIS + 10
		]) {
			const r = reader(times);
			const got = await findBlockAtTime(target, head, times[head - 1]!, r.read);
			expect(got.block).toBe(scan(times, target));
			expect(r.calls()).toBeLessThanOrEqual(MAX_READS);
		}
	});

	it('bursts of missed slots, times exactly on a block: right, with the halving fallback', async () => {
		// Runs of up to 4,000 missed slots: the bounds close slowly, so the
		// search falls back to halving the range.
		const rand = rng(23);
		let burst = 0;
		const times = chain(400_000, GENESIS, () => {
			if (burst > 0) {
				burst--;
				return true;
			}
			if (rand() < 0.001) burst = Math.floor(rand() * 4000);
			return false;
		});
		const head = times.length;
		const pick = rng(29);
		let fellBack = 0;
		for (let i = 0; i < 300; i++) {
			const b = 1 + Math.floor(pick() * (head - 1));
			const target = times[b - 1]!; // exactly a block's time
			const r = reader(times);
			const got = await findBlockAtTime(target, head, times[head - 1]!, r.read);
			expect(got.block).toBe(b);
			expect(r.calls()).toBeLessThanOrEqual(MAX_READS);
			if (r.calls() > 16) fellBack++;
		}
		expect(fellBack).toBeGreaterThan(0); // the fallback was exercised
	});

	it('before the first block: block 1; after the head: the head, without reading', async () => {
		const times = chain(5000, GENESIS, () => false);
		const r1 = reader(times);
		expect(
			(await findBlockAtTime(GENESIS - 9999, times.length, times.at(-1)!, r1.read)).block
		).toBe(1);
		const r2 = reader(times);
		const after = await findBlockAtTime(times.at(-1)! + 60, times.length, times.at(-1)!, r2.read);
		expect(after).toMatchObject({ block: 5000, afterHead: true, reads: 0 });
		expect(r2.calls()).toBe(0);
	});

	it('a block the node does not have is an error, not a wrong answer', async () => {
		const times = chain(1000, GENESIS, () => false);
		await expect(
			// The head claims 5000 blocks; the node holds 1000, and the time asked
			// lands past them.
			findBlockAtTime(times.at(-1)! + 3000, 5000, times.at(-1)! + 12_000, reader(times).read)
		).rejects.toBeInstanceOf(BlockAtTimeError);
	});
});

describe('chainTimeToSeconds', () => {
	it('reads the chain stamp as UTC', () => {
		expect(chainTimeToSeconds('2026-12-01T11:10:09')).toBe(Date.UTC(2026, 11, 1, 11, 10, 9) / 1000);
	});
	it('refuses anything else', () => {
		for (const bad of ['2026-12-01 11:10:09', '2026-12-01T11:10:09Z', '', null, 5]) {
			expect(chainTimeToSeconds(bad)).toBeNull();
		}
	});
});
