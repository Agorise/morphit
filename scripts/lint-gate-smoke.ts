#!/usr/bin/env tsx
/**
 * lint-gate-smoke — the formatting and lint gate that actually runs.
 *
 * F17c. Four workspaces declared a `lint` script — `prettier --check .`, and
 * `&& eslint .` for the web app — and nothing ran any of them: no root script,
 * not the battery, not CI. None of them passed either, by 742 files.
 * Meanwhile only `apps/*` had a prettier config, so `prettier --write` on a
 * package or a root script applied prettier's DEFAULTS and mangled the file
 * while reporting success — twice in this release.
 *
 * What this does, and deliberately does not do:
 *
 *   - The root package.json's "prettier" key carries the house style, so `--write` is safe
 *     everywhere. Checked here against the per-app copies it must agree with.
 *
 *   - It does NOT reformat the tree. That would be the largest, least reviewable
 *     change in a release, and it would move the exact source lines the mutation
 *     harnesses use as needles. Instead the files that were unformatted when the
 *     gate arrived are GRANDFATHERED in `scripts/prettier-ratchet-baseline.txt`,
 *     and the list can only shrink:
 *       · every governed file NOT on that list must be formatted — so nothing
 *         new arrives unformatted and nothing clean regresses;
 *       · every file ON the list must still exist and still be unformatted —
 *         so formatting one means deleting its line, and the list only shrinks.
 *
 *   - eslint for the web app, errors only: lint-gate-eslint-smoke.ts since
 *     v1.24.12 (apart, each half has the 240 s a smoke may take; together they
 *     ran out of it on a busy CI runner).
 *
 * Slow for a smoke (prettier over ~1,600 files is most of a minute), and in
 * the battery anyway: a check nobody runs is not a check.
 */

import { execFile, execFileSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(import.meta.dirname, '..');
const BIN = (name: string): string => join(REPO, 'node_modules', '.bin', name);

let pass = 0;
let fail = 0;
const ok = (m: string): void => {
	pass++;
	console.log(`  ✓ ${m}`);
};
const bad = (m: string, detail = ''): void => {
	fail++;
	console.log(`  ✗ ${m}`);
	if (detail) console.log(`      ${detail}`);
};

/** What the gate governs: code, not data or prose. JSON locales are
 *  tab-indented and gated by the i18n smokes; docs are hand-set. */
const GOVERNED = [
	'apps/*/src/**/*.{ts,js,svelte}',
	'apps/*/test/**/*.{ts,js}',
	'apps/*/scripts/**/*.{ts,js,mjs}',
	'packages/*/src/**/*.ts',
	'scripts/**/*.{ts,mjs}'
];

/** Every governed file, whatever its state. */
function governedFiles(): Set<string> {
	// The same globs prettier is given, expanded by bash (globstar + extglob,
	// braces rewritten as @(a|b)), so "governed" and "checked" are one list.
	const listed = execFileSync(
		'bash',
		[
			'-O',
			'globstar',
			'-O',
			'extglob',
			'-O',
			'nullglob',
			'-c',
			`for f in ${GOVERNED.map((g) => g.replace(/\{([^}]*)\}/g, '@($1)').replace(/,/g, '|')).join(' ')}; do echo "$f"; done`
		],
		{ cwd: REPO, encoding: 'utf8' }
	);
	return new Set(
		listed
			.split('\n')
			.map((l) => l.trim())
			.filter((l) => l.length > 0 && !l.includes('/node_modules/') && !l.includes('/i18n/locales/'))
	);
}

/**
 * How many prettier processes to run side by side. Each one peaks at about
 * 550-700 MB whatever its share of the files (measured 2026-12-23), and in CI
 * the three shard jobs share about 4.8 GB, one of them running a toolchain
 * smoke: four at once there starved the runner and the gate was killed (the
 * v1.24.12 release run). So a shard (MORPHIT_SMOKE_SHARD=i/n, n > 1) runs one,
 * which costs a pulse nothing (shard 1 is the longest); a whole run (the
 * battery) runs at most two, which halves the wait on two CPUs. The lint-gate
 * smokes have the long smoke timeout either way (run-smokes.sh).
 */
export function prettierProcesses(shardSpec: string | undefined, cpus: number): number {
	const n = /^[1-9][0-9]*\/([1-9][0-9]*)$/.exec(shardSpec ?? '')?.[1];
	if (n !== undefined && Number(n) > 1) return 1;
	return Math.max(1, Math.min(2, cpus));
}

/**
 * Governed files prettier would change: the governed list dealt between
 * prettierProcesses() processes. Every governed file is in exactly one part.
 */
async function unformattedFiles(files: ReadonlySet<string>): Promise<Set<string>> {
	const all = [...files].sort();
	const k = prettierProcesses(process.env['MORPHIT_SMOKE_SHARD'], availableParallelism());
	const parts = Array.from({ length: k }, (_, i) => all.filter((_f, j) => j % k === i)).filter(
		(p) => p.length > 0
	);
	const outs = await Promise.all(
		parts.map(
			(part) =>
				new Promise<string>((resolve, reject) => {
					execFile(
						BIN('prettier'),
						['--list-different', ...part],
						{ cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
						(err, stdout, stderr) => {
							if (err === null) return resolve(stdout);
							// Exit 1 is prettier's "some files differ", with the list on
							// stdout. Anything else is prettier failing to run, which
							// must not read as clean.
							const code = (err as { code?: unknown }).code;
							if (code === 1) return resolve(stdout);
							reject(
								new Error(
									`prettier did not run (exit ${String(code)}): ${String(stderr).slice(0, 300)}`
								)
							);
						}
					);
				})
		)
	);
	return new Set(
		outs
			.join('\n')
			.split('\n')
			.map((l) => l.trim())
			.filter((l) => l.length > 0)
	);
}

const baselinePath = join(REPO, 'scripts', 'prettier-ratchet-baseline.txt');
const baselineLines = readFileSync(baselinePath, 'utf8')
	.split('\n')
	.map((l) => l.trim())
	.filter((l) => l.length > 0 && !l.startsWith('#'));
const baseline = new Set(baselineLines);

// ── the root config ─────────────────────────────────────────────────────────
{
	// The house style lives in package.json's "prettier" key (it was a root
	// .prettierrc until v1.21.3, moved to keep the top level tidy).
	const root =
		(
			JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as {
				prettier?: Record<string, unknown>;
			}
		).prettier ?? {};
	const differing: string[] = [];
	for (const app of ['indexer', 'relay', 'ops-cli', 'web']) {
		const cfg = JSON.parse(readFileSync(join(REPO, 'apps', app, '.prettierrc'), 'utf8')) as Record<
			string,
			unknown
		>;
		for (const k of ['useTabs', 'singleQuote', 'trailingComma', 'printWidth']) {
			if (cfg[k] !== root[k]) differing.push(`${app}.${k}`);
		}
	}
	if (differing.length === 0)
		ok('the root house style (package.json "prettier") is the same as every app config');
	else
		bad(
			'the root house style (package.json "prettier") disagrees with an app config',
			`${differing.join(', ')} — --write would format a package differently from an app`
		);
}

// ── the baseline file itself ────────────────────────────────────────────────
{
	const sorted = [...baselineLines].sort();
	if (baselineLines.length === baseline.size && sorted.every((l, i) => l === baselineLines[i]))
		ok(`the grandfather list is sorted and has no duplicates (${baseline.size} files)`);
	else bad('the grandfather list is unsorted or has duplicates');
}

// ── how many prettier processes ─────────────────────────────────────────────
{
	const got = [
		prettierProcesses('2/3', 16),
		prettierProcesses('1/2', 2),
		prettierProcesses('1/1', 16),
		prettierProcesses(undefined, 16),
		prettierProcesses(undefined, 1),
		prettierProcesses('nonsense', 16)
	].join(',');
	if (got === '1,1,2,2,1,2')
		ok('prettier runs as one process in a CI shard and at most two otherwise');
	else
		bad(
			'prettier process count is wrong',
			`got ${got}, want 1,1,2,2,1,2 — four at once starved the CI runner`
		);
}

async function main(): Promise<void> {
	const governed = governedFiles();
	const unformatted = await unformattedFiles(governed);

	if (governed.size > 1000) ok(`the gate governs ${governed.size} files`);
	else
		bad(
			'the governed file list is implausibly small — the glob expansion broke',
			`${governed.size} files; an empty or short list would make every check below pass vacuously`
		);

	// ── THE SHRINK-ONLY RULE ────────────────────────────────────────────────────
	{
		const offenders = [...unformatted].filter((f) => !baseline.has(f)).sort();
		if (offenders.length === 0) ok('every governed file outside the grandfather list is formatted');
		else
			bad(
				`${offenders.length} file(s) are unformatted and not grandfathered`,
				`${offenders.slice(0, 10).join(', ')} — run \`npx prettier --write <file>\` from the repo root`
			);
	}
	{
		const gone = baselineLines.filter((f) => !existsSync(join(REPO, f)));
		if (gone.length === 0) ok('every grandfathered file still exists');
		else
			bad(
				`${gone.length} grandfathered file(s) no longer exist — delete their lines`,
				gone.slice(0, 10).join(', ')
			);
	}
	{
		const nowClean = baselineLines.filter((f) => existsSync(join(REPO, f)) && !unformatted.has(f));
		if (nowClean.length === 0)
			ok('every grandfathered file is still unformatted — the list only shrinks by editing it');
		else
			bad(
				`${nowClean.length} grandfathered file(s) are formatted now — delete their lines so they stay that way`,
				nowClean.slice(0, 10).join(', ')
			);
	}

	console.log('');
	console.log(`${pass} passed, ${fail} failed`);
	if (fail > 0) {
		console.log('✗ lint gate FAILED');
		process.exit(1);
	}
	console.log(`✓ all ${pass} lint-gate scenarios passed`);
}

main().catch((err: unknown) => {
	console.log(
		`  ✗ the lint gate could not run: ${err instanceof Error ? err.message : String(err)}`
	);
	process.exit(1);
});
