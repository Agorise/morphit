/**
 * Every page that shows the recovery words shows them through
 * SeedWordList, so every one copies `word1 word2 … word12` (see
 * SeedWordList.copy.test.ts). A page with its own numbered list would copy
 * the "1." numbers and line breaks again, as onboarding and Backup keys did
 * before v1.24.9.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../../', import.meta.url));

function svelteFiles(dir: string, out: string[] = []): string[] {
	for (const f of readdirSync(dir)) {
		const p = join(dir, f);
		if (statSync(p).isDirectory()) svelteFiles(p, out);
		else if (p.endsWith('.svelte')) out.push(p);
	}
	return out;
}

describe('recovery words are shown only through SeedWordList', () => {
	const files = svelteFiles(SRC);

	it('onboarding and Backup keys render <SeedWordList>', () => {
		for (const page of [
			'routes/[lang]/onboarding/+page.svelte',
			'routes/[lang]/backup-keys/+page.svelte'
		]) {
			const src = readFileSync(join(SRC, page), 'utf8');
			expect(/<SeedWordList\s+words=\{[^}]+\}\s*\/>/.test(src), page).toBe(true);
		}
	});

	it('no other component loops over the words with a visible number', () => {
		// The pattern of the old lists: {#each <words> as word, i} … {i + 1}.
		const offenders = files
			.filter((p) => !p.endsWith('SeedWordList.svelte') && !p.endsWith('SeedBackupPrint.svelte'))
			.filter((p) =>
				/\{#each [^}]*\bwords as word, i\}[\s\S]{0,400}\{i \+ 1\}\./.test(readFileSync(p, 'utf8'))
			)
			.map((p) => relative(SRC, p));
		expect(offenders).toEqual([]);
	});
});
