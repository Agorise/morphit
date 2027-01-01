import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { longestStall } from './longestStall.ts';

describe('measuring a stalled event loop', () => {
	it('work that holds the loop counts in full', async () => {
		const { stall } = await longestStall(async () => {
			const end = process.cpuUsage().user + 400_000;
			while (process.cpuUsage().user < end);
		});
		expect(stall).toBeGreaterThan(300);
	});

	it('time in which this process did nothing does not', async () => {
		const { stall, result } = await longestStall(async () => {
			spawnSync('sleep', ['0.6']);
			return 'done';
		});
		expect(result).toBe('done');
		expect(stall).toBeLessThan(250);
	});
});
