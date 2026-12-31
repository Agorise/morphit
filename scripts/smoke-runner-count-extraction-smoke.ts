/**
 * Smoke: the smoke RUNNERS must extract each smoke's scenario count with a
 * sed anchored at the line start (`^✓ all N`), NOT a greedy `.*all `.
 *
 * WHY THIS EXISTS
 * ---------------
 * On 2026-07-30 a triple-pulse CI run failed with:
 *     Total: 16127 scenarios passed, 2 runners failed
 * The two "failures" were assemble-install-smoke and local-install-smoke,
 * each reported as "passed runner but emitted no canonical '^✓ all N …' line".
 * Both printed the line perfectly — the RUNNER mis-parsed it. The count sed was
 *     a greedy sed matching ".*all " then the digit-run then the tail
 * and the greedy `.*all ` matched the "all " inside the smoke NAME
 * ("assemble-INSTALL ", "local-INSTALL " — "install" ends in "all", followed by
 * a space) instead of "all 19", so `\([0-9]*\)` captured empty → the runner saw
 * an empty count → "no canonical line". It was misdiagnosed for a long time as
 * an "overlay-fs read-timing artifact"; it is nothing of the sort — it is
 * deterministic and reproduces everywhere. The fix anchors the sed at `^✓ all `
 * (grep already guarantees the line starts there), so it reads the FIRST count.
 *
 * This smoke guards both `scripts/run-smokes.sh` and `scripts/run-smokes-chunk.sh`
 * structurally (they must use the anchored pattern and must NOT reintroduce the
 * greedy one) and behaviourally (the real sed, run on tricky lines, must extract
 * the right number). Any smoke whose name contains a word ending in "all" (like
 * "install", "wall", "small", "ball") followed by the trailing " checks/scenarios
 * passed" would have silently regressed the tally; this locks that door.
 *
 * EXIT STATUS (v1.21.3). run-smokes-chunk.sh printed "N runners failed" and
 * then exited 0 whatever N was, so a caller checking its status (a release
 * battery run in 50-runner chunks) read every failing chunk as passed. The
 * behavioural check below runs the REAL chunk runner on a throwaway repo with
 * one passing and one failing smoke and asserts the status.
 */
import {
	readFileSync,
	writeFileSync,
	mkdtempSync,
	mkdirSync,
	copyFileSync,
	chmodSync
} from 'node:fs';
import { execSync, spawnSync } from 'node:child_process';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');

let checks = 0;
let failed = 0;
function check(label: string, ok: boolean): void {
	checks++;
	if (ok) {
		console.log(`  ✓ ${label}`);
	} else {
		failed++;
		console.log(`  ✗ ${label}`);
	}
}

// The exact substrings as they appear in the shell scripts.
const ANCHORED = 's/^✓ all \\([0-9]*\\).*/\\1/';
const GREEDY = 's/.*all \\([0-9]*\\)';

console.log('── smoke-runner count-extraction (2026-07-30 install-name sed bug) ──');

for (const rel of ['scripts/run-smokes.sh', 'scripts/run-smokes-chunk.sh']) {
	const src = readFileSync(join(REPO, rel), 'utf8');
	check(`${rel}: uses the anchored count sed (^✓ all N)`, src.includes(ANCHORED));
	check(`${rel}: does NOT use the greedy count sed (.*all )`, !src.includes(GREEDY));
}

// Behavioural: run the REAL anchored sed on lines that tripped the greedy one,
// plus normal lines. Use a sed script file + input file to sidestep all shell
// quoting of the multi-byte ✓ and the backslashes.
const dir = mkdtempSync(join(tmpdir(), 'morphit-sed-'));
const sedFile = join(dir, 'extract.sed');
const lineFile = join(dir, 'line.txt');
writeFileSync(sedFile, 's/^✓ all \\([0-9]*\\).*/\\1/\n');

function extract(line: string): string {
	writeFileSync(lineFile, line + '\n');
	return execSync(`sed -f "${sedFile}" < "${lineFile}"`, { encoding: 'utf8' }).trim();
}

check(
	'extracts 19 from an assemble-install line (the CI failure)',
	extract('✓ all 19 assemble-install checks passed') === '19'
);
check(
	'extracts 12 from a local-install line (the CI failure)',
	extract('✓ all 12 local-install checks passed') === '12'
);
check(
	'extracts 8 from a price-primary-fallback line',
	extract('✓ all 8 price-primary-fallback scenarios passed') === '8'
);
check(
	'extracts 140 from a normal multi-word line',
	extract('✓ all 140 ansible-env-var-consumer checks passed') === '140'
);
check(
	'extracts 1668 from a large count',
	extract('✓ all 1668 whatever scenarios passed') === '1668'
);
check(
	'extracts a count when a later word also ends in "all " (wall)',
	extract('✓ all 7 draw-the-wall checks passed') === '7'
);

// Document the regression: the OLD greedy pattern captured EMPTY on the install
// line. This asserts the bug was real (and would return if the anchor is lost).
const greedyFile = join(dir, 'greedy.sed');
writeFileSync(greedyFile, 's/.*all \\([0-9]*\\).*/\\1/\n');
function extractGreedy(line: string): string {
	writeFileSync(lineFile, line + '\n');
	return execSync(`sed -f "${greedyFile}" < "${lineFile}"`, { encoding: 'utf8' }).trim();
}
check(
	'regression documented: the greedy sed DID capture empty on install',
	extractGreedy('✓ all 19 assemble-install checks passed') === ''
);

// Behavioural: the chunk runner's exit status. A throwaway repo whose
// run-smokes.sh lists a passing and a failing smoke, and whose tsx is a stub
// that runs the smoke file with bash (the runner passes `--tsconfig CFG FILE`).
const fake = mkdtempSync(join(tmpdir(), 'morphit-chunk-'));
mkdirSync(join(fake, 'scripts'));
mkdirSync(join(fake, 'node_modules', '.bin'), { recursive: true });
copyFileSync(
	join(REPO, 'scripts', 'run-smokes-chunk.sh'),
	join(fake, 'scripts', 'run-smokes-chunk.sh')
);
writeFileSync(
	join(fake, 'scripts', 'run-smokes.sh'),
	'SMOKES=(\n\t".:pass-smoke"\n\t".:fail-smoke"\n)\n'
);
writeFileSync(join(fake, 'scripts', 'pass-smoke.ts'), "echo '✓ all 3 pass scenarios passed'\n");
writeFileSync(join(fake, 'scripts', 'fail-smoke.ts'), "echo '✗ 1 of 1 FAILED'; exit 1\n");
const tsx = join(fake, 'node_modules', '.bin', 'tsx');
writeFileSync(tsx, '#!/usr/bin/env bash\nexec bash "$3"\n');
chmodSync(tsx, 0o755);
function chunk(start: number, end: number): { status: number | null; out: string } {
	const r = spawnSync(
		'bash',
		[join(fake, 'scripts', 'run-smokes-chunk.sh'), String(start), String(end)],
		{
			encoding: 'utf8',
			// Its deliberate failure's output goes to a throwaway folder, not the caller's.
			env: { ...process.env, MORPHIT_SMOKE_FAIL_DIR: mkdtempSync(join(tmpdir(), 'morphit-fail-')) }
		}
	);
	return { status: r.status, out: r.stdout + r.stderr };
}
const ok = chunk(1, 1);
check(
	'chunk runner: a chunk whose runners all pass exits 0',
	ok.status === 0 && /3 scenarios, 0 runners failed/.test(ok.out)
);
const bad = chunk(1, 2);
check(
	'chunk runner: a chunk with a failing runner exits non-zero',
	bad.status !== 0 && /1 runners failed/.test(bad.out)
);

// Behavioural (v1.21.14 review): a failing smoke's FULL output is kept. The
// chunk runner prints only the last lines, and twice a vitest-must-pass failure
// under load could not be traced: the workspace that failed had scrolled away.
writeFileSync(
	join(fake, 'scripts', 'long-fail-smoke.ts'),
	'for i in $(seq 1 40); do echo "line $i"; done; exit 1\n'
);
writeFileSync(join(fake, 'scripts', 'run-smokes.sh'), 'SMOKES=(\n\t".:long-fail-smoke"\n)\n');
const failDir = mkdtempSync(join(tmpdir(), 'morphit-fail-'));
const kept = spawnSync('bash', [join(fake, 'scripts', 'run-smokes-chunk.sh'), '1', '1'], {
	encoding: 'utf8',
	env: { ...process.env, MORPHIT_SMOKE_FAIL_DIR: failDir }
});
const keptPath = /full output: (\S+)/.exec(kept.stdout + kept.stderr)?.[1];
let keptText = '';
try {
	keptText = keptPath ? readFileSync(keptPath, 'utf8') : '';
} catch {
	keptText = '';
}
check(
	"chunk runner: a failing smoke's whole output is kept in a file it names",
	/^line 1$/m.test(keptText) && /^line 40$/m.test(keptText)
);

// Behavioural (2026-12-31): the failed line is printed however much passing
// output follows it. A CI log showed "1 FAILED, 140 passed" and only passing
// lines. Both REAL runners, on the throwaway repo.
writeFileSync(
	join(fake, 'scripts', 'early-fail-smoke.ts'),
	"echo '  ✗ the early one broke'; echo '      its detail'; " +
		'for i in $(seq 1 60); do echo "  ✓ fine $i"; done; echo "✗ 1 FAILED, 60 passed"; exit 1\n'
);
writeFileSync(join(fake, 'tsconfig.smoke.json'), '{}\n');
const realRunner = readFileSync(join(REPO, 'scripts', 'run-smokes.sh'), 'utf8');
writeFileSync(
	join(fake, 'scripts', 'run-smokes.sh'),
	realRunner.replace(/^SMOKES=\([\s\S]*?^\)/m, 'SMOKES=(\n\t".:early-fail-smoke"\n)')
);
for (const [rel, args] of [
	['run-smokes.sh', []],
	['run-smokes-chunk.sh', ['1', '1']]
] as const) {
	const r = spawnSync('bash', [join(fake, 'scripts', rel), ...args], {
		encoding: 'utf8',
		env: {
			...process.env,
			MORPHIT_SMOKE_FAIL_DIR: mkdtempSync(join(tmpdir(), 'morphit-fail-')),
			MORPHIT_SMOKE_SHARD: ''
		}
	});
	const out = r.stdout + r.stderr;
	check(
		`${rel}: the failed line and its detail are printed, once, though 60 lines follow`,
		r.status !== 0 &&
			out.split('the early one broke').length === 2 &&
			out.includes('its detail') &&
			!out.includes('fine 1\n')
	);
}

if (failed > 0) {
	console.log(`\n✗ ${failed} of ${checks} smoke-runner-count-extraction checks FAILED`);
	process.exit(1);
}
console.log(`\n✓ all ${checks} smoke-runner-count-extraction checks passed`);
