import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const APPS = fileURLToPath(new URL('../..', import.meta.url));

/** setup/patientWait.ts: a wait outlasts a slow CI runner. */
describe('waiting in tests', () => {
	it('a wait without a limit of its own goes on past one second', async () => {
		const t0 = performance.now();
		const late = (): boolean => performance.now() - t0 > 1_300;
		await vi.waitFor(() => expect(late()).toBe(true));
		const t1 = performance.now();
		await vi.waitUntil(() => performance.now() - t1 > 1_300);
	});

	it('a wait keeps the limit that it names', async () => {
		await expect(vi.waitFor(() => expect(1).toBe(2), { timeout: 60 })).rejects.toThrow();
		await expect(vi.waitFor(() => expect(1).toBe(2), 60)).rejects.toThrow();
	});

	it('every workspace with test settings uses it', () => {
		const configs = readdirSync(APPS).flatMap((app) =>
			readdirSync(join(APPS, app))
				.filter((f) => /^vite(st)?(\.\w+)?\.config\.[jt]s$/.test(f))
				.map((f) => `${app}/${f}`)
		);
		expect(configs.length).toBeGreaterThanOrEqual(5);
		for (const c of configs)
			expect(readFileSync(join(APPS, c), 'utf8'), c).toMatch(
				/^\s*setupFiles: \[.*'\.\.?\/(indexer\/)?test\/setup\/patientWait\.ts'\]/m
			);
	});
});
