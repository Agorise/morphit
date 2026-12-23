#!/usr/bin/env tsx
/**
 * scripts/smoke-runner-shards-smoke.ts
 *
 * (v1.24.12) CI runs a pulse of the smoke suite as three shards side by side,
 * one job each (MORPHIT_SMOKE_SHARD=i/3), so a push waits for the longest
 * shard and not for three whole pulses one after another (about 2 h 40 min).
 * A shard that dropped a smoke would let it go unrun on every push and nobody
 * would notice; a smoke in two shards would just cost time. And the runner now
 * prints one line per smoke with its seconds, so the slow ones can be seen.
 *
 * This smoke pins:
 *   1. the runner's own smoke_timeout_for-style shard function, cut out of
 *      scripts/run-smokes.sh and run over the REAL list for every n from 1
 *      to 4: every smoke lands in exactly one shard, 1..n, and no shard is
 *      empty;
 *   2. the three toolchain smokes (vitest-must-pass, workspace-typecheck,
 *      web-build: 1.6 to 3.1 GB each, and about 4.8 GB for all three CI jobs)
 *      have shard 1 to themselves, so they run one after another and never
 *      beside each other, for every n >= 2;
 *   3. the rest is dealt evenly: the shards after the first differ by at most
 *      one smoke;
 *   4. the real runner, in a throwaway repo with a stub tsx: one line per
 *      smoke, passed and failed, each with its seconds; the shard header and
 *      the shard in the total line; a malformed MORPHIT_SMOKE_SHARD refused
 *      (exit 2); a shard with no smokes refused (exit 1).
 */
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = join(REPO, 'scripts', 'run-smokes.sh');

let pass = 0;
let fail = 0;
const ok = (m: string): void => {
	pass++;
	console.log(`  ✓ ${m}`);
};
const bad = (m: string, d?: string): void => {
	fail++;
	console.log(`  ✗ ${m}${d ? `\n      ${d}` : ''}`);
};

const src = readFileSync(RUNNER, 'utf8');
const names = [...src.matchAll(/^\t"([^"]+)"\s*$/gm)].map((m) => m[1]!.split(':').pop()!);
if (names.length > 100) ok(`run-smokes.sh lists ${names.length} smokes`);
else
	bad('run-smokes.sh lists its smokes', `parsed only ${names.length}: the list parser is broken`);

const fn = /^turn=0\nsmoke_shard_for\(\) \{\n(?:.*\n)*?\}\n/m.exec(src)?.[0];
if (!fn) bad('run-smokes.sh defines smoke_shard_for()', 'not found');

// The shard of every smoke for n shards, as the runner works it out: the same
// function, called once per smoke in list order, in one shell.
const shardsFor = (n: number): number[] => {
	const r = spawnSync(
		'bash',
		[
			'-c',
			`${fn}\nwhile IFS= read -r name; do smoke_shard_for "$name" "$1"; echo "$shard"; done`,
			'x',
			String(n)
		],
		{ input: names.join('\n') + '\n', encoding: 'utf8' }
	);
	return r.stdout.trim().split('\n').map(Number);
};

if (fn) {
	for (const n of [1, 2, 3, 4]) {
		const got = shardsFor(n);
		const inRange =
			got.length === names.length && got.every((s) => Number.isInteger(s) && s >= 1 && s <= n);
		const sizes = Array.from({ length: n }, (_, i) => got.filter((s) => s === i + 1).length);
		if (!inRange)
			bad(
				`n=${n}: every smoke gets one shard in 1..${n}`,
				`answers: ${got.length} for ${names.length} smokes`
			);
		else if (sizes.some((c) => c === 0))
			bad(`n=${n}: no shard is empty`, `sizes ${sizes.join('/')}`);
		else ok(`n=${n}: all ${names.length} smokes in exactly one shard (${sizes.join(' / ')})`);
	}

	const toolchain = ['vitest-must-pass-smoke', 'workspace-typecheck-smoke', 'web-build-smoke'];
	for (const n of [2, 3, 4]) {
		const got = shardsFor(n);
		const first = names.filter((_, i) => got[i] === 1).sort();
		if (JSON.stringify(first) === JSON.stringify([...toolchain].sort()))
			ok(`n=${n}: the three toolchain smokes have shard 1 to themselves (one after another)`);
		else
			bad(
				`n=${n}: the three toolchain smokes have shard 1 to themselves`,
				`shard 1: ${first.slice(0, 6).join(', ')}`
			);
	}
	const three = shardsFor(3);
	const dealt = (s: number): number => three.filter((x) => x === s).length;
	if (Math.abs(dealt(2) - dealt(3)) <= 1)
		ok(`n=3: the rest is dealt evenly (${dealt(2)} and ${dealt(3)})`);
	else bad('n=3: the rest is dealt evenly', `${dealt(2)} and ${dealt(3)}`);
}

// The real runner in a throwaway repo: its own preamble, shard handling and
// loop, over a small list, with a tsx stub that runs each smoke with bash.
const fake = mkdtempSync(join(tmpdir(), 'morphit-shards-'));
mkdirSync(join(fake, 'scripts'));
mkdirSync(join(fake, 'node_modules', '.bin'), { recursive: true });
const list = [
	'pass-a-smoke',
	'fail-b-smoke',
	'vitest-must-pass-smoke',
	'pass-c-smoke',
	'web-build-smoke'
];
writeFileSync(
	join(fake, 'scripts', 'run-smokes.sh'),
	src.replace(
		/^SMOKES=\(\n(?:.*\n)*?\)\n/m,
		`SMOKES=(\n${list.map((n) => `\t".:${n}"`).join('\n')}\n)\n`
	)
);
for (const n of list)
	writeFileSync(
		join(fake, 'scripts', `${n}.ts`),
		n.startsWith('fail')
			? "echo '✗ 1 of 1 FAILED'; exit 1\n"
			: `echo '✓ all 2 ${n} scenarios passed'\n`
	);
copyFileSync(join(REPO, 'tsconfig.smoke.json'), join(fake, 'tsconfig.smoke.json'));
const tsx = join(fake, 'node_modules', '.bin', 'tsx');
writeFileSync(tsx, '#!/usr/bin/env bash\nexec bash "$3"\n');
chmodSync(tsx, 0o755);
const run = (shard?: string): { status: number | null; out: string } => {
	const env: Record<string, string> = {
		...(process.env as Record<string, string>),
		MORPHIT_SMOKE_FAIL_DIR: mkdtempSync(join(tmpdir(), 'morphit-fail-'))
	};
	delete env.MORPHIT_SMOKE_SHARD;
	if (shard !== undefined) env.MORPHIT_SMOKE_SHARD = shard;
	const r = spawnSync('bash', [join(fake, 'scripts', 'run-smokes.sh')], { encoding: 'utf8', env });
	return { status: r.status, out: r.stdout + r.stderr };
};

const whole = run();
const lines = whole.out.split('\n');
const passLine = (n: string): boolean =>
	lines.some((l) => new RegExp(`^  ✓ ${n} \\(2 scenarios, \\d+ s\\)$`).test(l));
if (['pass-a-smoke', 'vitest-must-pass-smoke', 'pass-c-smoke', 'web-build-smoke'].every(passLine))
	ok('the whole list: one ✓ line per passing smoke, with its scenarios and seconds');
else bad('one ✓ line per passing smoke, with its seconds', whole.out.slice(0, 600));
if (lines.some((l) => /^  ✗ fail-b-smoke \(exit 1, \d+ s\)$/.test(l)))
	ok('a failing smoke: a ✗ line with its exit code and seconds');
else bad('a failing smoke: a ✗ line with its exit code and seconds', whole.out.slice(0, 600));
if (
	whole.status === 1 &&
	/^Total: 8 scenarios passed, 1 runners failed \(5 smokes in \d+ s, shard 1 of 1\)$/m.test(
		whole.out
	)
)
	ok('the whole list: the total line counts every smoke, and a failure fails the run');
else bad('the whole list: the total line', `status ${whole.status}: ${whole.out.slice(-300)}`);

const s1 = run('1/3');
const s2 = run('2/3');
const s3 = run('3/3');
const ranIn = (r: { out: string }): string[] =>
	[...r.out.matchAll(/^  [✓✗] (\S+) /gm)].map((m) => m[1]!);
const union = [...ranIn(s1), ...ranIn(s2), ...ranIn(s3)].sort();
if (JSON.stringify(union) === JSON.stringify([...list].sort()))
	ok('three shards of the real runner run the list exactly once between them');
else bad('three shards run the list exactly once', union.join(', '));
if (
	JSON.stringify(ranIn(s1)) === '["vitest-must-pass-smoke","web-build-smoke"]' &&
	/^Shard 1 of 3$/m.test(s1.out) &&
	/shard 1 of 3\)$/m.test(s1.out) &&
	s1.status === 0
)
	ok(
		'shard 1 of 3: the toolchain smokes alone, in list order, the shard named in its header and total'
	);
else bad('shard 1 of 3', s1.out.slice(0, 400));
// Dealt in turn over shards 2 and 3: pass-a → 2, fail-b → 3, pass-c → 2.
if (
	JSON.stringify(ranIn(s2)) === '["pass-a-smoke","pass-c-smoke"]' &&
	JSON.stringify(ranIn(s3)) === '["fail-b-smoke"]' &&
	s2.status === 0 &&
	s3.status === 1
)
	ok('shards 2 and 3: the rest dealt in turn; the shard with the failure fails, the other passes');
else
	bad(
		'shards 2 and 3',
		`${s2.status}/${s3.status}: ${s2.out.slice(0, 300)} | ${s3.out.slice(0, 300)}`
	);

const malformed = ['0/3', '4/3', 'two', '3', '1/0', ' 1/3'].map((s) => run(s));
if (malformed.every((r) => r.status === 2 && /MORPHIT_SMOKE_SHARD must be i\/n/.test(r.out)))
	ok('a malformed MORPHIT_SMOKE_SHARD (0/3, 4/3, two, 3, 1/0, " 1/3") is refused with exit 2');
else bad('a malformed MORPHIT_SMOKE_SHARD is refused', malformed.map((r) => r.status).join(','));

// Six shards for five smokes: vitest and web-build → 1, the other three dealt
// over 2..4, so shard 5 gets none.
const empty = run('5/6');
if (empty.status === 1 && /shard 5 of 6 has no smokes/.test(empty.out))
	ok('a shard with no smokes fails rather than passing on nothing');
else bad('a shard with no smokes fails', `status ${empty.status}: ${empty.out.slice(-200)}`);

console.log('');
console.log('─'.repeat(56));
if (fail === 0) console.log(`✓ all ${pass} smoke-runner-shards scenarios passed`);
else {
	console.log(`✗ ${fail} FAILED, ${pass} passed`);
	process.exit(1);
}
