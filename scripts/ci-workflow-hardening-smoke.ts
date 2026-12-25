/**
 * CI workflow hardening smoke.
 *
 * Catches the class of CI bug that fixed: a Forgejo Actions
 * job declared without `timeout-minutes:` will fall back to the
 * runner's default ceiling (often unlimited on self-hosted
 * Forgejo, 360 minutes on hosted GitHub Actions).  The
 * per-smoke timeout inside scripts/run-smokes.sh catches hangs
 * inside the smoke battery; this job-level timeout catches
 * everything else (npm ci, tsc, svelte-kit sync, svelte-check,
 * ansible-galaxy, gpg --import, git fetch, tar, etc.).
 *
 * Three invariants enforced here, against every workflow YAML
 * file under `.forgejo/workflows/`:
 *
 *   1. Every job declares `timeout-minutes:`.  The whole point
 *      — any unbounded step gets caught at the
 *      job-level wall before it can burn the runner's default.
 *
 *   2. Every job's `timeout-minutes:` is in a sane range (1..90).
 *      Below 1 is a typo; above 90 defeats the purpose of having
 *      a ceiling at all.  The current ship has 5 / 10 / 10 / 45 / 60
 *      across the 5 jobs.
 *
 *   3. Every job declares `runs-on:` with a concrete OS pin (e.g.
 *      `ubuntu-24.04`), not a moving-target alias like
 *      `ubuntu-latest`.  Moving-target aliases break
 *      reproducibility: a job that worked yesterday could fail
 *      tomorrow when GitHub/Forgejo rotates what `-latest`
 *      points to.
 *
 * REGEX-BASED PARSING (not YAML library): the project's transitive
 * deps include `yaml` but no workspace declares it as a direct
 * dependency — importing it from a smoke would create a phantom-
 * dep risk.  The workflow YAML follows tight, hand-maintained
 * conventions (2-space job indent, 4-space field indent), so a
 * regex state machine is sufficient.  If the conventions ever
 * drift, this smoke will surface ambiguity by failing more loudly
 * than wrong (the patterns require literal indentation depths).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

const ANSI_GREEN = '\x1b[32m';
const ANSI_RED = '\x1b[31m';
const ANSI_RESET = '\x1b[0m';

const REPO_ROOT = resolve(new URL('..', import.meta.url).pathname);
const WORKFLOWS_DIR = join(REPO_ROOT, '.forgejo', 'workflows');

interface Result {
	name: string;
	passed: boolean;
	detail?: string;
}
const results: Result[] = [];
function pass(name: string) {
	results.push({ name, passed: true });
}
function fail(name: string, detail: string) {
	results.push({ name, passed: false, detail });
}

/* ---------------- discover workflows ---------------- */

const workflowFiles = readdirSync(WORKFLOWS_DIR)
	.filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
	.map((f) => join(WORKFLOWS_DIR, f));

if (workflowFiles.length === 0) {
	fail('at least one workflow file present', `no *.yml / *.yaml under ${WORKFLOWS_DIR}`);
}

/* ---------------- job extraction ---------------- */

interface ParsedJob {
	workflow: string; // file path (relative to repo root)
	name: string; // job key from YAML
	startLine: number; // 1-indexed
	endLine: number;
	timeoutMinutes: number | null;
	runsOn: string | null;
}

/**
 * Walk the file line-by-line.  Detect the `jobs:` top-level block,
 * then within it, each job's key (2-space indent + name + colon).
 * Each job spans from its key line to either the next 2-space
 * job key OR a 0-space top-level key (e.g. another file-level
 * `concurrency:`, though we never see that after `jobs:` in
 * practice).
 *
 * Within each job's range, scan for `^    timeout-minutes:`
 * (4-space indent) and `^    runs-on:` (4-space indent).  Steps
 * use 4-space + dash-prefix, which won't match these key:value
 * patterns.
 */
function parseWorkflow(path: string): ParsedJob[] {
	const text = readFileSync(path, 'utf8');
	const lines = text.split('\n');
	const jobs: ParsedJob[] = [];

	let inJobsBlock = false;
	let currentJob: ParsedJob | null = null;

	const jobsLineRe = /^jobs:\s*$/;
	const jobKeyRe = /^ {2}([a-zA-Z_][a-zA-Z0-9_-]*):\s*$/;
	const topLevelKeyRe = /^[a-zA-Z_]/; // any 0-indent line begins a top-level key
	const timeoutRe = /^ {4}timeout-minutes:\s*(\d+)\s*(#.*)?$/;
	const runsOnRe = /^ {4}runs-on:\s*([a-zA-Z0-9._-]+|\$\{\{[^}]+\}\})\s*(#.*)?$/;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const lineNum = i + 1;

		if (!inJobsBlock) {
			if (jobsLineRe.test(line)) {
				inJobsBlock = true;
			}
			continue;
		}

		// We're in the jobs: block.  A top-level (0-indent) line ends it.
		if (line.length > 0 && topLevelKeyRe.test(line)) {
			if (currentJob) {
				currentJob.endLine = lineNum - 1;
				jobs.push(currentJob);
				currentJob = null;
			}
			inJobsBlock = false;
			continue;
		}

		const jobMatch = line.match(jobKeyRe);
		if (jobMatch) {
			if (currentJob) {
				currentJob.endLine = lineNum - 1;
				jobs.push(currentJob);
			}
			currentJob = {
				workflow: relative(REPO_ROOT, path),
				name: jobMatch[1],
				startLine: lineNum,
				endLine: lines.length, // updated when we close
				timeoutMinutes: null,
				runsOn: null
			};
			continue;
		}

		if (!currentJob) continue;

		const timeoutMatch = line.match(timeoutRe);
		if (timeoutMatch) {
			currentJob.timeoutMinutes = parseInt(timeoutMatch[1], 10);
			continue;
		}

		const runsOnMatch = line.match(runsOnRe);
		if (runsOnMatch) {
			currentJob.runsOn = runsOnMatch[1];
			continue;
		}
	}

	if (currentJob) {
		currentJob.endLine = lines.length;
		jobs.push(currentJob);
	}

	return jobs;
}

const allJobs: ParsedJob[] = [];
for (const wf of workflowFiles) {
	allJobs.push(...parseWorkflow(wf));
}

if (allJobs.length === 0) {
	fail(
		'at least one job parsed from workflows',
		'parser found zero jobs — convention drift suspected'
	);
}

/* ---------------- invariant 1: every job has timeout-minutes ---------------- */

const noTimeout = allJobs.filter((j) => j.timeoutMinutes === null);
if (noTimeout.length === 0) {
	pass(
		`every CI job declares timeout-minutes (${allJobs.length} jobs across ${workflowFiles.length} workflows)`
	);
} else {
	fail(
		'every CI job declares timeout-minutes',
		`missing timeout-minutes: ${noTimeout
			.map((j) => `${j.workflow}::${j.name} (line ${j.startLine})`)
			.join(
				'; '
			)}.  cp145 added this invariant — without timeout-minutes, a hung step burns the runner's default ceiling (often unlimited on Forgejo).  Pick a value 2-3x the observed runtime of the job and add \`timeout-minutes: N\` directly under runs-on.`
	);
}

/* ---------------- invariant 2: timeout-minutes in 1..90 ---------------- */

const TIMEOUT_MIN = 1;
const TIMEOUT_MAX = 90;
const outOfRange = allJobs.filter(
	(j) =>
		j.timeoutMinutes !== null && (j.timeoutMinutes < TIMEOUT_MIN || j.timeoutMinutes > TIMEOUT_MAX)
);
if (outOfRange.length === 0) {
	pass(`every timeout-minutes is in sane range (${TIMEOUT_MIN}..${TIMEOUT_MAX})`);
} else {
	fail(
		`every timeout-minutes is in sane range (${TIMEOUT_MIN}..${TIMEOUT_MAX})`,
		`out-of-range timeouts: ${outOfRange
			.map((j) => `${j.workflow}::${j.name}=${j.timeoutMinutes}`)
			.join(
				'; '
			)}.  Values <${TIMEOUT_MIN} are typos; values >${TIMEOUT_MAX} defeat the purpose of having a ceiling.  If a job genuinely needs >${TIMEOUT_MAX}min, consider splitting it into stages.`
	);
}

/* ---------------- invariant 3: concrete runs-on (no -latest) ---------------- */

const movingTargetAliases = [
	'ubuntu-latest',
	'macos-latest',
	'windows-latest',
	'macos-12',
	'macos-11'
];
const movingTarget = allJobs.filter(
	(j) => j.runsOn !== null && movingTargetAliases.includes(j.runsOn)
);
if (movingTarget.length === 0) {
	pass(
		`every job pins runs-on to a concrete OS version (${allJobs.length} jobs checked, no -latest aliases)`
	);
} else {
	fail(
		'every job pins runs-on to a concrete OS version',
		`moving-target aliases: ${movingTarget
			.map((j) => `${j.workflow}::${j.name}=${j.runsOn}`)
			.join(
				'; '
			)}.  Use a concrete version like ubuntu-24.04 — moving-target aliases break reproducibility when GitHub/Forgejo rotates what -latest points at.`
	);
}

const noRunsOn = allJobs.filter((j) => j.runsOn === null);
if (noRunsOn.length === 0) {
	pass(`every job has a runs-on declared`);
} else {
	fail(
		'every job has a runs-on declared',
		`missing runs-on: ${noRunsOn.map((j) => `${j.workflow}::${j.name}`).join('; ')}`
	);
}

/* ---------------- invariant 5: smokes that need Postgres get Postgres in CI ----------------
 *
 * (v1.20.0) Two relay smokes drive REAL Postgres. Without TEST_DATABASE_URL they
 * print a skip line and no `✓ all N` line; run-smokes.sh counts that as a
 * failure, so the first CI push after they landed failed the whole smoke job —
 * the local battery always had a database, so it never saw the skip path. Rule:
 * if any smoke registered in scripts/run-smokes.sh reads TEST_DATABASE_URL, the
 * job that runs run-smokes.sh must start a database AND set TEST_DATABASE_URL.
 *
 * (v1.24.12) …its OWN database: `sh scripts/ci-local-postgres.sh` before the
 * suite, never a `services:` sidecar. The runner puts every job on one shared
 * Docker network and names each service container by its key, so the
 * integration job and the three smoke shards each started a `postgres` there
 * and reached each other's databases at random (the first sharded push failed
 * in all three shards: relations vanished, role settings changed mid-test). No
 * workflow job may declare a postgres service, and the script must make its own
 * cluster and pin the name `postgres` to it.
 */
{
	const name = 'the CI job running run-smokes.sh provides Postgres to the smokes that need it';
	const runner = readFileSync(join(REPO_ROOT, 'scripts', 'run-smokes.sh'), 'utf8');
	const entries = [...runner.matchAll(/^\s*"([^":]+):([A-Za-z0-9._-]+)"\s*$/gm)].map((m) => ({
		dir: m[1]!,
		smoke: m[2]!
	}));
	const needDb = entries
		.filter(({ dir, smoke }) => {
			try {
				return /process\.env\.TEST_DATABASE_URL/.test(
					readFileSync(join(REPO_ROOT, dir, 'scripts', `${smoke}.ts`), 'utf8')
				);
			} catch {
				return false;
			}
		})
		.map(({ dir, smoke }) => `${dir}:${smoke}`);
	const smokeJobs = allJobs.filter((j) => {
		const body = readFileSync(join(REPO_ROOT, j.workflow), 'utf8')
			.split('\n')
			.slice(j.startLine - 1, j.endLine)
			.join('\n');
		// An executed line (a `run:` or a script line), not a comment that names it.
		return /^(?!\s*#).*\bbash scripts\/run-smokes\.sh\b/m.test(body);
	});
	if (entries.length < 100) {
		fail(
			name,
			`parsed only ${entries.length} entries from run-smokes.sh — the SMOKES parser is broken`
		);
	} else if (needDb.length === 0) {
		pass(`${name} (no registered smoke reads TEST_DATABASE_URL)`);
	} else if (smokeJobs.length === 0) {
		fail(name, 'no workflow job runs scripts/run-smokes.sh');
	} else {
		const missing = smokeJobs.filter((j) => {
			const body = readFileSync(join(REPO_ROOT, j.workflow), 'utf8')
				.split('\n')
				.slice(j.startLine - 1, j.endLine)
				.join('\n');
			const code = body
				.split('\n')
				.filter((ln) => !/^\s*#/.test(ln))
				.join('\n');
			const startDb = code.search(/^\s*run:\s*sh scripts\/ci-local-postgres\.sh\s*$/m);
			const suite = code.search(/\bbash scripts\/run-smokes\.sh\b/);
			return !(
				startDb >= 0 &&
				startDb < suite &&
				/TEST_DATABASE_URL:\s*postgres(ql)?:\/\//.test(code)
			);
		});
		if (missing.length === 0) {
			pass(`${name} (${needDb.length} smoke(s): ${needDb.join(', ')})`);
		} else {
			fail(
				name,
				`${missing.map((j) => `${j.workflow}::${j.name}`).join('; ')} runs run-smokes.sh without starting its own database first (sh scripts/ci-local-postgres.sh) + TEST_DATABASE_URL, but ${needDb.join(', ')} need(s) one — they will print a skip line and fail the job`
			);
		}
	}
}

/* ---------------- invariant 5b: no job shares a database name on the runner's network ----------------
 *
 * (v1.24.12) See invariant 5: a `services:` postgres in any workflow job is
 * reached by every other job on the shared network. And the script that
 * replaces it must make its own cluster and pin `postgres` to 127.0.0.1,
 * checking the name resolves there before anything uses it.
 */
{
	const name = "no workflow job declares a postgres service (the runner's jobs share one network)";
	const offenders = readdirSync(WORKFLOWS_DIR)
		.filter((f) => /\.ya?ml$/.test(f))
		.filter((f) => {
			const code = readFileSync(join(WORKFLOWS_DIR, f), 'utf8')
				.split('\n')
				.filter((ln) => !/^\s*#/.test(ln))
				.join('\n');
			return /^ {4}services:\s*$/m.test(code) && /^ {8}image:\s*postgres[:@]/m.test(code);
		});
	if (offenders.length === 0) pass(name);
	else
		fail(
			name,
			`${offenders.join(', ')} declare(s) a postgres service — start the job's own database with sh scripts/ci-local-postgres.sh instead`
		);
	const scriptName =
		"scripts/ci-local-postgres.sh makes the job's own cluster and pins the name postgres to it";
	let script = '';
	try {
		script = readFileSync(join(REPO_ROOT, 'scripts', 'ci-local-postgres.sh'), 'utf8')
			.split('\n')
			.filter((ln) => !/^\s*#/.test(ln))
			.join('\n');
	} catch {
		script = '';
	}
	const hosts = script.search(/echo '127\.0\.0\.1 postgres' >>\s*\/etc\/hosts/);
	const check = script.search(/getent ahostsv4 postgres/);
	const create = script.search(/pg_createcluster [^\n]*16 main/);
	if (script === '') fail(scriptName, 'scripts/ci-local-postgres.sh is missing');
	else if (create < 0)
		fail(scriptName, 'no pg_createcluster … 16 main: the job must run its own server');
	else if (hosts < 0 || check < 0 || check < hosts)
		fail(
			scriptName,
			'the script must add `127.0.0.1 postgres` to /etc/hosts and then check (getent ahostsv4 postgres) that the name resolves there'
		);
	else pass(scriptName);
}

/* ---------------- report ---------------- */

/* ---------------- invariant 4: apt-get update is container-executor-clean ----------------
 *
 * The runner is now a CONTAINER executor: jobs run as root inside node:20-bookworm.
 * The old `Dir::Etc::sourceparts=-` scoping (a workaround for the previous HOST
 * executor's third-party Ubuntu repos) actively BREAKS apt on this clean Debian
 * image — it nulls the real sources, so `apt-get update` produces an empty package
 * list and installs fail ("no installation candidate"). And `sudo` isn't installed
 * in the image. So every `apt-get update` must be PLAIN: no sudo, and no
 * `Dir::Etc::sourceparts` override. This pins that so a future edit can't
 * reintroduce either host-executor-ism.
 */
for (const wf of workflowFiles) {
	const text = readFileSync(wf, 'utf8');
	const rel = relative(REPO_ROOT, wf);
	const updateLines = text
		.split('\n')
		.filter((ln) => /apt-get update/.test(ln) && !/^\s*#/.test(ln));
	if (updateLines.length === 0) {
		pass(`${rel}: no apt-get update`);
		continue;
	}
	if (/Dir::Etc::sourceparts/.test(text)) {
		fail(
			`${rel}: apt-get update is container-executor-clean (no source-list override)`,
			'found Dir::Etc::sourceparts — that host-executor flag nulls apt sources on node:20-bookworm (empty package list → install fails)'
		);
	} else if (updateLines.some((ln) => /\bsudo\b/.test(ln))) {
		fail(
			`${rel}: apt-get update is container-executor-clean (no sudo)`,
			'found `sudo apt-get update` — the container executor runs jobs as root and has no sudo'
		);
	} else {
		pass(`${rel}: apt-get update is container-executor-clean (plain, root, real sources)`);
	}
}

/* ---------------- invariant 5: the integration job has the client tools its suites run ----------------
 *
 * v1.18.0 (CI run 2061). The snapshot suites run the REAL export (pg_dump + psql
 * \copy) and the REAL restore, which refuses a psql without `\restrict` (16.10+).
 * The job container's own client is not that: every restore died with "psql is
 * too old" before reading the dump — which the refusal tests could not tell
 * apart from a real refusal. The integration job must install the 16.x client
 * from PGDG, trust that repository only by the key's checked fingerprint, and
 * prove `\restrict` works, all before the tests run.
 */
{
	const ci = join(WORKFLOWS_DIR, 'ci.yml');
	const text = readFileSync(ci, 'utf8');
	const start = text.search(/^ {2}integration:\s*$/m);
	const rest = start < 0 ? '' : text.slice(start + 1);
	const nextJob = rest.search(/^ {2}[A-Za-z0-9_-]+:\s*$/m);
	const job = nextJob < 0 ? rest : rest.slice(0, nextJob);
	const code = job
		.split('\n')
		.filter((ln) => !/^\s*#/.test(ln))
		.join('\n');
	const at = (re: RegExp): number => code.search(re);
	const tests = at(/npm run test:integration/);
	// (v1.24.12) The install lives in scripts/ci-local-postgres.sh, which the
	// job runs before its tests; the script must install the client from PGDG,
	// trusted by the key's checked fingerprint.
	const runsScript = at(/^\s*run:\s*sh scripts\/ci-local-postgres\.sh\s*$/m);
	const scriptCode = (() => {
		try {
			return readFileSync(join(REPO_ROOT, 'scripts', 'ci-local-postgres.sh'), 'utf8')
				.split('\n')
				.filter((ln) => !/^\s*#/.test(ln))
				.join('\n');
		} catch {
			return '';
		}
	})();
	const inScript = (re: RegExp): number => scriptCode.search(re);
	const scriptInstall = inScript(/apt-get install[^\n]*postgresql-client-16/);
	const install = runsScript >= 0 && scriptInstall >= 0 ? runsScript : -1;
	const fingerprintAt = inScript(/B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8/);
	const fingerprint = fingerprintAt >= 0 && fingerprintAt < scriptInstall ? 0 : -1;
	const signedBy = inScript(/signed-by=[^\]\s]+apt\.postgresql\.org/);
	const restrict = at(/\\\\restrict k0[^\n]*\|\s*psql[^\n]*ON_ERROR_STOP=1/);
	const name =
		'.forgejo/workflows/ci.yml: the integration job installs psql/pg_dump 16 with \\restrict before its tests';
	if (start < 0 || tests < 0) {
		fail(name, 'could not find the integration job or its `npm run test:integration` step');
	} else if (install < 0 || install > tests) {
		fail(
			name,
			'the job must run `sh scripts/ci-local-postgres.sh` (which installs postgresql-client-16) before the integration tests'
		);
	} else if (signedBy < 0 || fingerprint < 0 || fingerprint > install) {
		fail(
			name,
			'the PGDG repository must be added with signed-by and its key checked against the fingerprint B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8 before anything is installed from it'
		);
	} else if (restrict < 0 || restrict < install || restrict > tests) {
		fail(name, 'nothing proves, before the tests, that the installed psql accepts \\restrict');
	} else {
		pass(name);
	}
}

/* ---------------- invariant 6: the audit report mode stays release-only ----------------
 *
 * (v1.20.0) npm-audit-gate-smoke has a release-time report mode
 * (MORPHIT_AUDIT_GATE_MODE=report): a HIGH advisory published AFTER ci.yml
 * passed the commit is printed as a warning instead of failing the release.
 * That is only safe if ci.yml stays strict. Rule: no ci.yml line sets it, and
 * release.yml sets it to `report` on every step that runs run-smokes.sh (one
 * per pulse job since v1.24.12) and nowhere else.
 */
{
	const name = 'the npm-audit report mode is set only in release.yml, never in ci.yml';
	const code = (f: string): string =>
		readFileSync(join(WORKFLOWS_DIR, f), 'utf8')
			.split('\n')
			.filter((ln) => !/^\s*#/.test(ln))
			.join('\n');
	const others = readdirSync(WORKFLOWS_DIR).filter(
		(f) => /\.ya?ml$/.test(f) && f !== 'release.yml' && /MORPHIT_AUDIT_GATE_MODE/.test(code(f))
	);
	const rel = code('release.yml');
	const sets = [...rel.matchAll(/MORPHIT_AUDIT_GATE_MODE:\s*(\S+)/g)];
	const smokeRuns = [...rel.matchAll(/^\s*run:\s*bash scripts\/run-smokes\.sh\b/gm)].length;
	const onSmokeSteps = [
		...rel.matchAll(/MORPHIT_AUDIT_GATE_MODE:\s*report\s*\n\s*run:\s*bash scripts\/run-smokes\.sh/g)
	].length;
	if (others.length > 0) {
		fail(
			name,
			`${others.join(', ')} sets MORPHIT_AUDIT_GATE_MODE — ci.yml must gate every push strictly`
		);
	} else if (
		smokeRuns === 0 ||
		sets.length !== smokeRuns ||
		sets.some((m) => m[1] !== 'report') ||
		onSmokeSteps !== smokeRuns
	) {
		fail(
			name,
			`release.yml must set \`MORPHIT_AUDIT_GATE_MODE: report\` as the last env line of every step that runs \`bash scripts/run-smokes.sh\`, and nowhere else (${sets.length} set, ${onSmokeSteps} on the ${smokeRuns} smoke step(s))`
		);
	} else {
		pass(name);
	}
}

/* ---------------- invariant: every step runs with umask 022 ----------------
 *
 * (v1.24.9) Since the Forgejo runner moved to v12, a job container starts with
 * umask 000: what a step wrote came out world-writable, so the permission checks
 * under test refused their own fixtures (three smoke runners failed), and a
 * release tarball would carry world-writable files. Each workflow sets one
 * shell for every run step that sets umask 022 first and then runs the step
 * the way a container job otherwise does (`sh -e`), and the step after every
 * checkout fails when the umask is not 022 and drops group/other write from
 * the checked-out files (the checkout itself runs under the runner's umask).
 */
for (const file of workflowFiles) {
	const rel = relative(REPO_ROOT, file);
	const text = readFileSync(file, 'utf8');
	const name = `${rel}: every run step starts with umask 022`;
	const shell = /^defaults:\n {2}run:\n {4}shell: (.+)$/m.exec(text)?.[1];
	if (shell !== `sh -c 'umask 022 && exec sh -e "$0"' {0}`) {
		fail(name, `top-level defaults.run.shell is ${shell ?? 'missing'}`);
	} else if (/^\s+shell:/m.test(text.replace(/^defaults:\n {2}run:\n {4}shell: .+$/m, ''))) {
		fail(name, 'a job or step sets its own shell, which would skip the umask');
	} else {
		pass(name);
	}
	const lines = text.split('\n');
	const checkouts = lines.flatMap((l, i) =>
		/^\s+(- )?uses: actions\/checkout@/.test(l) ? [i] : []
	);
	const unguarded = checkouts.filter((i) => {
		let j = i + 1;
		while (j < lines.length && !/^ {6}- /.test(lines[j]!)) j++;
		const step = lines.slice(j, j + 6).join('\n');
		return !(
			/^ {6}- name: Check the umask is 022/.test(lines[j] ?? '') &&
			/\[ "\$\(umask\)" = 0022 \] \|\| \{[^}]*exit 1; \}/.test(step) &&
			/^\s+chmod -R go-w \.$/m.test(step)
		);
	});
	const gname = `${rel}: the step after every checkout checks umask 022 and drops group/other write`;
	if (checkouts.length === 0) fail(gname, 'no actions/checkout step found');
	else if (unguarded.length > 0)
		fail(
			gname,
			`checkout at line(s) ${unguarded.map((i) => i + 1).join(', ')} is not followed by it`
		);
	else pass(`${gname} (${checkouts.length})`);
}
{
	const release = readFileSync(join(WORKFLOWS_DIR, 'release.yml'), 'utf8');
	const bundle = readFileSync(join(REPO_ROOT, 'scripts', 'build-offline-bundle.sh'), 'utf8');
	const name = 'the release tarball and the offline bundle are packed with tar --mode=go-w';
	/^\s+--mode=go-w \\\n\s+-czf "\$\{STAGE\}\/\$\{TARBALL\}" \.$/m.test(release) &&
	/^\s+tar --mode=go-w .*-czf/m.test(bundle)
		? pass(name)
		: fail(name, 'a packer lost --mode=go-w');
}

/* ---------------- invariant: one pulse per push, three per release, in shards ----------------
 *
 * (v1.24.9) A pulse of the smoke suite took 44 minutes on the CI runner on
 * 2026-11-30, and the job that ran two of them was stopped by the 90-minute
 * ceiling halfway through the second. So a job that runs run-smokes.sh runs it
 * once, never in a loop.
 *
 * (v1.24.12) ci.yml ran three such pulses one after another on every push,
 * about 2 h 40 min a push. Now: ci.yml runs ONE pulse, as three shards side
 * by side (one job, a `shard: [1, 2, 3]` matrix, MORPHIT_SMOKE_SHARD
 * `${{ matrix.shard }}/3`); release.yml runs the three pulses, each the same
 * three shards, each pulse after the one before (`needs`), and the job that
 * publishes the release needs the last. Every smoke job lets its shards run
 * to the end when one fails (`fail-fast: false`), and the matrix and the
 * shard count it passes agree, so no shard of the list goes unrun.
 */
{
	const executed = (body: string): string[] => body.split('\n').filter((l) => !/^\s*#/.test(l));
	const bodyOf = (j: ParsedJob): string =>
		readFileSync(join(REPO_ROOT, j.workflow), 'utf8')
			.split('\n')
			.slice(j.startLine - 1, j.endLine)
			.join('\n');
	const runsSmokes = (j: ParsedJob): number =>
		executed(bodyOf(j)).filter((l) => /\bbash scripts\/run-smokes\.sh\b/.test(l)).length;
	const needsOf = (j: ParsedJob): string[] => {
		const m = /^ {4}needs:\s*(.+)$/m.exec(bodyOf(j));
		return m
			? m[1]!
					.replace(/[[\]]/g, '')
					.split(',')
					.map((x) => x.trim())
			: [];
	};
	const smokeJobs = allJobs.filter((j) => runsSmokes(j) > 0);
	const name1 = 'every job that runs run-smokes.sh runs it once (one shard of one pulse a job)';
	// The step that runs it, from its `- ` line to the next step's.
	const smokeStep = (j: ParsedJob): string[] => {
		const lines = executed(bodyOf(j));
		const at = lines.findIndex((l) => /\bbash scripts\/run-smokes\.sh\b/.test(l));
		let from = at;
		while (from > 0 && !/^ {6}- /.test(lines[from]!)) from--;
		let to = at + 1;
		while (to < lines.length && !/^ {6}- /.test(lines[to]!) && !/^ {2}\S/.test(lines[to]!)) to++;
		return lines.slice(from, to);
	};
	// A loop on its own lines, or on the `run:` line itself
	// (`run: for p in 1 2; do bash scripts/run-smokes.sh; done`).
	const loopRe = /(?:^\s*|\brun:\s*|[;&|]\s*)(?:for|while|until)\b/;
	const looped = smokeJobs.filter(
		(j) => runsSmokes(j) !== 1 || smokeStep(j).some((l) => loopRe.test(l))
	);
	if (smokeJobs.length === 0) fail(name1, 'no job runs scripts/run-smokes.sh');
	else if (looped.length > 0)
		fail(
			name1,
			`${looped.map((j) => `${j.workflow}::${j.name}`).join('; ')} runs more than one pulse — a pulse takes about 44 minutes on the CI runner, and two do not fit the 90-minute ceiling`
		);
	else pass(`${name1} (${smokeJobs.length} jobs)`);

	// The shards a job runs: its matrix's `shard:` list and the n it passes.
	const name4 = 'every smoke job runs every shard of its pulse, side by side, to the end';
	const shardProblems: string[] = [];
	for (const j of smokeJobs) {
		const body = executed(bodyOf(j)).join('\n');
		const list = /^ {8}shard:\s*\[([^\]]*)\]\s*$/m.exec(body)?.[1];
		const shards = list ? list.split(',').map((x) => Number(x.trim())) : [];
		const spec = /MORPHIT_SMOKE_SHARD:\s*\$\{\{\s*matrix\.shard\s*\}\}\/(\d+)\s*$/m.exec(body);
		const n = spec ? Number(spec[1]) : 0;
		const where = `${j.workflow}::${j.name}`;
		if (shards.length === 0) shardProblems.push(`${where}: no \`shard: [...]\` matrix`);
		else if (n < 2 || shards.length !== n || shards.some((x, i) => x !== i + 1))
			shardProblems.push(
				`${where}: matrix [${shards.join(', ')}] does not run shards 1..${n} of MORPHIT_SMOKE_SHARD ${spec ? `…/${n}` : '(not set from matrix.shard)'}`
			);
		if (!/^ {6}fail-fast:\s*false\s*$/m.test(body))
			shardProblems.push(
				`${where}: no \`fail-fast: false\` (one failing shard would stop the others)`
			);
		if (!/^ {4}timeout-minutes:\s*90\s*$/m.test(body))
			shardProblems.push(`${where}: its ceiling is not the 90 minutes a shard job keeps`);
	}
	if (shardProblems.length === 0) pass(`${name4} (${smokeJobs.length} jobs)`);
	else fail(name4, shardProblems.join('; '));

	const name2 =
		'ci.yml runs one pulse on every push: one job, its shards side by side, after integration';
	const ci = smokeJobs.filter((j) => j.workflow.endsWith('ci.yml'));
	if (ci.length !== 1) fail(name2, `ci.yml has ${ci.length} smoke job(s), not 1`);
	else if (!needsOf(ci[0]!).includes('integration'))
		fail(
			name2,
			`${ci[0]!.name} does not need integration: its shards would run beside the integration tests' wall-clock bounds`
		);
	else pass(name2);

	const name3 =
		'release.yml runs three pulses, each after the one before, and the publishing job needs the last';
	const relJobs = allJobs.filter((j) => j.workflow.endsWith('release.yml'));
	const relSmoke = relJobs.filter((j) => runsSmokes(j) > 0);
	const publisher = relJobs.find((j) => /- name: Publish Forgejo release/.test(bodyOf(j)));
	// Pulses in order: the one that needs no other smoke job first.
	const order: ParsedJob[] = [];
	let next = relSmoke.find((j) => !relSmoke.some((o) => needsOf(j).includes(o.name)));
	while (next !== undefined && !order.includes(next)) {
		order.push(next);
		const cur: ParsedJob = next;
		next = relSmoke.find((j) => needsOf(j).includes(cur.name));
	}
	if (relSmoke.length !== 3 || publisher === undefined)
		fail(
			name3,
			`${relSmoke.length} smoke job(s), not 3; publishing job ${publisher ? 'found' : 'missing'}`
		);
	else if (relSmoke.includes(publisher))
		fail(
			name3,
			'the job that publishes the release also runs a smoke pulse, and the two do not fit its timeout'
		);
	else if (order.length !== 3)
		fail(
			name3,
			`the pulses are not a chain (${order.map((j) => j.name).join(' → ')}): two would share the runner`
		);
	else if (!needsOf(publisher).includes(order[2]!.name))
		fail(
			name3,
			`${publisher.name} does not need ${order[2]!.name}: it would publish before the last pulse passed`
		);
	else pass(`${name3} (${order.map((j) => j.name).join(' → ')} → ${publisher.name})`);
}

/* ---------------- invariant: a hotfix tag runs one pulse, and nothing else is skipped ----------------
 *
 * (v1.24.13) Three pulses take hours on the CI runner, too long when a fix
 * protects people now. A signed tag whose message has the line `Hotfix: yes`
 * (scripts/eli5-release.sh --hotfix) runs pulse 1 only: the jobs of pulses 2
 * and 3 start, read the tag (scripts/ci-release-lane.sh) and end green with
 * every other step skipped, so the release job's `needs` hold as always. Any
 * doubt means three pulses. The script is RUN here, against scratch
 * repositories.
 */
{
	const wf = parseYaml(readFileSync(join(WORKFLOWS_DIR, 'release.yml'), 'utf8')) as {
		jobs: Record<
			string,
			{
				if?: unknown;
				steps: { id?: string; if?: unknown; run?: string; env?: Record<string, string> }[];
			}
		>;
	};
	const COND = "steps.lane.outputs.hotfix != 'yes'";
	const LANE = 'sh scripts/ci-release-lane.sh';
	const name = 'release.yml: a hotfix tag skips pulses 2 and 3, and only those';
	const problems: string[] = [];
	for (const [id, j] of Object.entries(wf.jobs)) {
		if (j.if !== undefined)
			problems.push(`${id} has a job-level \`if\`: a skipped job is not a pass`);
		const later = id === 'release-smokes-pulse-2' || id === 'release-smokes-pulse-3';
		const at = j.steps.findIndex((s) => s.id === 'lane');
		if (!later) {
			if (at >= 0 || j.steps.some((s) => s.if !== undefined && /lane|hotfix/i.test(String(s.if))))
				problems.push(`${id} has a hotfix step or condition; only pulses 2 and 3 may`);
			continue;
		}
		const lane = j.steps[at];
		if (at !== 2 || lane?.run?.trim() !== LANE || lane.env?.TAG !== '${{ github.ref_name }}')
			problems.push(`${id}: step 3 is not \`id: lane\` running \`${LANE}\` with TAG`);
		j.steps.forEach((s, i) => {
			if (i > 2 && s.if !== COND)
				problems.push(`${id}: step ${i + 1} is not under \`if: ${COND}\``);
			if (i <= 2 && s.if !== undefined) problems.push(`${id}: step ${i + 1} has a condition`);
		});
	}
	if (problems.length === 0) pass(name);
	else fail(name, problems.join('; '));

	const tmp = mkdtempSync(join(tmpdir(), 'morphit-lane-'));
	try {
		const origin = join(tmp, 'origin');
		const env = {
			...process.env,
			GIT_CONFIG_GLOBAL: '/dev/null',
			GIT_CONFIG_SYSTEM: '/dev/null',
			GIT_AUTHOR_NAME: 't',
			GIT_AUTHOR_EMAIL: 't@example.invalid',
			GIT_COMMITTER_NAME: 't',
			GIT_COMMITTER_EMAIL: 't@example.invalid'
		};
		const git = (cwd: string, ...a: string[]): void => {
			execFileSync('git', a, { cwd, env, stdio: 'ignore' });
		};
		git(tmp, 'init', '-q', '-b', 'main', origin);
		git(origin, 'commit', '-q', '--allow-empty', '-m', 'fix', '-m', 'Hotfix: yes');
		git(origin, 'tag', '-a', 'v1.0.0', '-m', 'Morphit v1.0.0');
		git(origin, 'tag', '-a', 'v1.0.1', '-m', 'Morphit v1.0.1', '-m', 'Hotfix: yes');
		git(origin, 'tag', 'v1.0.2');
		git(origin, 'tag', '-a', 'v1.0.3', '-m', 'Morphit v1.0.3', '-m', 'not a Hotfix: yes');
		git(tmp, 'clone', '-q', origin, 'work');
		const work = join(tmp, 'work');
		// What actions/checkout leaves: the tag as a plain pointer at the commit.
		git(work, 'update-ref', 'refs/tags/v1.0.1', 'HEAD');
		const lane = (tag: string): string => {
			const out = join(tmp, 'output');
			writeFileSync(out, '');
			const r = spawnSync('sh', [join(REPO_ROOT, 'scripts', 'ci-release-lane.sh')], {
				cwd: work,
				env: { ...env, TAG: tag, GITHUB_OUTPUT: out },
				encoding: 'utf8'
			});
			return `${r.status}:${readFileSync(out, 'utf8').trim()}`;
		};
		const expect: [string, string, string][] = [
			[
				'a tag signed with `Hotfix: yes` (as checkout leaves it) is a hotfix',
				'v1.0.1',
				'0:hotfix=yes'
			],
			['a normal tag is not, whatever the commit message says', 'v1.0.0', '0:hotfix=no'],
			['a lightweight tag is not', 'v1.0.2', '0:hotfix=no'],
			['the words inside another line are not the mark', 'v1.0.3', '0:hotfix=no'],
			['a tag that cannot be fetched is not', 'v9.9.9', '0:hotfix=no']
		];
		for (const [what, tag, want] of expect) {
			const got = lane(tag);
			if (got === want) pass(`ci-release-lane.sh: ${what}`);
			else fail(`ci-release-lane.sh: ${what}`, `got ${got}`);
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

let failed = 0;
for (const r of results) {
	if (r.passed) {
		console.log(`  ${ANSI_GREEN}✓${ANSI_RESET} ${r.name}`);
	} else {
		console.log(`  ${ANSI_RED}✗${ANSI_RESET} ${r.name}`);
		if (r.detail) console.log(`      ${r.detail}`);
		failed++;
	}
}

console.log();
console.log('──────────────────────────────────────────────────────');
if (failed > 0) {
	console.log(`✗ ${failed} of ${results.length} scenarios failed`);
	process.exit(1);
} else {
	console.log(`✓ all ${results.length} scenarios passed`);
}
