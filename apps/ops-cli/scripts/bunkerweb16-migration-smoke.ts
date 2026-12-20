/**
 * bunkerweb16-migration-smoke (v1.24.9).
 *
 * The move of an installed server from BunkerWeb 1.5.10, or from 1.6.19, to 1.6.20
 * (lib/bunkerweb16Heal.ts), with BunkerWeb's REAL schedulers, outside Docker
 * (bunkerweb-egress/: each run is the image's entrypoint, every job once, the
 * config generator and the push to the instance, every network attempt
 * recorded):
 *
 *  1. BunkerWeb 1.5.10 runs on the settings and compose file v1.24.8 installed
 *     (test/fixtures), and makes its database in a kept /data folder;
 *  2. a Pro preview plugin is put in that database (as 1.5's download job did
 *     without a licence on morphit.io), and the heal's own removal script
 *     (REMOVE_PRO_PY, BunkerWeb 1.5.10's own code) takes it out;
 *  3. BunkerWeb 1.6.20 starts on the same /data with the heal's edited
 *     settings file and Morphit's 1.6 job lists: it moves the database, loads
 *     its settings, reaches nobody, and runs with HTTP/2 on, HTTP/3 off,
 *     Morphit's privacy settings, Let's Encrypt's check-file location, the www
 *     rule and the API firewall exception once;
 *  4. it starts again cleanly (a restart after the move);
 *  5. from 1.6.19 (vigilante after the owner trial: the same edit, run by
 *     1.6.19): 1.6.20 on that /data moves the database (its step also clears
 *     last_pro_check, which makes BunkerWeb check its Pro plugins again), loads
 *     its config, downloads nothing (no Pro plugin either), and restarts clean.
 *
 * Needs, as root: MORPHIT_BW15_SRC / MORPHIT_BW15_DEPS (a v1.5.10 checkout and
 * its scheduler packages for python3.12) and MORPHIT_BW_SRC / MORPHIT_BW_DEPS
 * (v1.6.20, python3.13), plus ip, nft, unshare, openssl, sqlite3; for part 5,
 * MORPHIT_BW619_SRC (a v1.6.19 checkout; its packages are 1.6.20's, the same
 * requirements). Without them it checks only the edits and says which live
 * part was skipped.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	ACME_CONF,
	BW_NEW,
	REMOVE_PRO_PY,
	planCompose16,
	planEnv16
} from '../src/lib/bunkerweb16Heal.ts';
import {
	BUNKERWEB_PRIVACY_SETTINGS,
	bunkerwebSettingsProblems
} from '../src/lib/bunkerwebPrivacy.ts';
import { jobsRun, PHONE_HOME_JOBS } from '../src/lib/bunkerwebJobsHeal.ts';
import { buildUsb, missingTools, runScheduler, testCert } from './bunkerweb-egress/harness.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const FIX = join(REPO, 'apps/ops-cli/test/fixtures');
let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => {
	if (ok) {
		pass++;
		console.log(`  ✓ ${name}`);
	} else {
		fail++;
		console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
	}
};

console.log(`\n── BunkerWeb 1.5.10 / 1.6.19 → ${BW_NEW} (v1.24.9) ─────────────\n`);
const env15 = readFileSync(join(FIX, 'bunkerweb.env.v1.24.8'), 'utf8');
const compose15 = readFileSync(join(FIX, 'bunkerweb-compose.yml.v1.24.8'), 'utf8');
const env16 = planEnv16(env15);
const compose16 = planCompose16(compose15, '/opt/morphit');
check("the heal plans v1.24.8's settings file", env16.error === null, env16.error ?? '');
check("the heal plans v1.24.8's compose file", compose16.error === null, compose16.error ?? '');

const JOBS = (dir: string): Array<[string, string]> => [
	[join(REPO, dir, 'jobs-plugin.json'), '/usr/share/bunkerweb/core/jobs/plugin.json'],
	[join(REPO, dir, 'mmdb-local.py'), '/usr/share/bunkerweb/core/jobs/jobs/mmdb-local.py'],
	[join(REPO, dir, 'pro-plugin.json'), '/usr/share/bunkerweb/core/pro/plugin.json']
];
const S15 = process.env.MORPHIT_BW15_SRC ?? '';
const D15 = process.env.MORPHIT_BW15_DEPS ?? '';
const S16 = process.env.MORPHIT_BW_SRC ?? '';
const D16 = process.env.MORPHIT_BW_DEPS ?? '';
const version = (src: string): string =>
	existsSync(join(src, 'src/VERSION')) ? readFileSync(join(src, 'src/VERSION'), 'utf8').trim() : '';
const missing = missingTools('python3.13') ?? missingTools('python3.12');
const live =
	version(S15) === '1.5.10' &&
	version(S16) === BW_NEW &&
	[D15, D16].every((d) => d !== '' && existsSync(d)) &&
	missing === null;
if (!live)
	check(
		`skipped the live part: needs MORPHIT_BW15_SRC/_DEPS (1.5.10), MORPHIT_BW_SRC/_DEPS (${BW_NEW})${missing ? ` and ${missing}` : ''}`,
		true
	);
else {
	const work = mkdtempSync(join(tmpdir(), 'bw16-move-'));
	try {
		const state = join(work, 'data');
		mkdirSync(state);
		const usb15 = buildUsb(S15, D15, join(work, 'usb15'));
		const usb16 = buildUsb(S16, D16, join(work, 'usb16'));
		const cert = testCert(work, 'trade.example.org');
		// 1. BunkerWeb 1.5.10, as v1.24.8 runs it.
		const r15 = runScheduler({
			usb: usb15,
			mmdb: join(S15, 'src/bw/misc'),
			envText: env15,
			binds: [...cert, ...JOBS('ops/bunkerweb/scheduler')],
			work,
			name: '15',
			py: 'python3.12',
			mode: 'docker',
			state
		});
		const db = join(state, 'lib/db.sqlite3');
		const sql = (q: string): string =>
			(spawnSync('sqlite3', [db, q], { encoding: 'utf8' }).stdout ?? '').trim();
		check(
			'1.5.10 made its database and loaded its config',
			/Successfully reloaded bunkerweb/.test(r15.log) &&
				sql('select version from bw_metadata') === '1.5.10'
		);
		// 2. A Pro preview plugin, then the heal's removal (1.5.10's own code).
		const local = (py: string): string =>
			py
				.replaceAll('/usr/share/bunkerweb', usb15)
				.replace('sqlite:////var/lib/bunkerweb/db.sqlite3', `sqlite:///${db}`);
		const add = `${local(REMOVE_PRO_PY).split('\nfrom sqlalchemy')[0]}
db.update_external_plugins([{"id": "reporting", "name": "Reporting", "description": "x", "version": "1.0", "stream": "no", "method": "scheduler", "data": b"", "checksum": "0", "settings": {"USE_REPORTING": {"context": "global", "default": "no", "help": "h", "id": "use-reporting", "label": "l", "regex": "^(yes|no)$", "type": "check"}}, "jobs": [{"name": "reporting-send", "file": "send.py", "every": "day", "reload": False}]}], _type="pro", delete_missing=False)
`;
		writeFileSync(join(work, 'add.py'), add);
		spawnSync('python3.12', [join(work, 'add.py')], { encoding: 'utf8' });
		check(
			"a Pro preview plugin is in 1.5.10's database",
			sql("select count(*) from bw_plugins where type='pro'") === '1'
		);
		writeFileSync(join(work, 'rm.py'), local(REMOVE_PRO_PY));
		const rm = spawnSync('python3.12', [join(work, 'rm.py')], { encoding: 'utf8' });
		check(
			"the heal's removal takes it out, with its job and setting",
			(rm.stdout ?? '').trim().split('\n').pop() === '1' &&
				sql("select count(*) from bw_plugins where type='pro'") === '0' &&
				sql("select count(*) from bw_jobs where plugin_id='reporting'") === '0' &&
				sql("select count(*) from bw_settings where plugin_id='reporting'") === '0',
			`${rm.stdout ?? ''}${rm.stderr ?? ''}`.slice(-300)
		);
		// 3. BunkerWeb BW_NEW on the same /data, the heal's settings and job lists.
		const run16 = (name: string) =>
			runScheduler({
				usb: usb16,
				mmdb: join(S16, 'src/bw/misc'),
				envText: env16.text,
				binds: [...cert, ...JOBS('ops/bunkerweb/scheduler/1.6')],
				work,
				name,
				py: 'python3.13',
				mode: 'instances',
				state
			});
		const r = run16('16');
		check(`${BW_NEW} moved the database`, /Database migration completed successfully/.test(r.log));
		check(
			`…to ${BW_NEW}, with no Pro plugin`,
			sql('select version from bw_metadata') === BW_NEW &&
				sql("select count(*) from bw_plugins where type='pro'") === '0'
		);
		check(
			`${BW_NEW} ran every job once and loaded its config into the instance`,
			/All jobs in run_once\(\) were successful/.test(r.log) &&
				/Successfully reloaded bunkerweb/.test(r.log),
			r.log
				.split('\n')
				.filter((l) => /❌/.test(l))
				.slice(0, 3)
				.join(' | ')
		);
		const ran = jobsRun(r.log).map((j) => j.job);
		check(
			"it ran Morphit's 1.6 job list: mmdb-local and 1.6's own api-server-cert, none of the jobs that phone home",
			ran.includes('mmdb-local') &&
				ran.includes('api-server-cert') &&
				!ran.some((j) => PHONE_HOME_JOBS.includes(j)),
			ran.join(' ')
		);
		check('it tried no host but the instance', r.hosts.length === 0, r.hosts.join(' '));
		check("nothing left the scheduler's network namespace", r.sink.length === 0, r.sink.join(', '));
		check(
			'the GeoIP databases are in place (nothing downloaded)',
			/country\.mmdb/.test(r.cache) && /asn\.mmdb/.test(r.cache)
		);
		const problems = bunkerwebSettingsProblems(
			r.vars,
			new Map(BUNKERWEB_PRIVACY_SETTINGS.map((x) => [x.key, x.value] as const))
		);
		check(
			'it runs with every privacy setting off',
			r.vars !== '' && problems.length === 0,
			problems.join('; ')
		);
		check(
			'HTTP/2 on, HTTP/3 off, the instance named, no ACME client',
			/^HTTP2=yes$/m.test(r.vars) &&
				/^HTTP3=no$/m.test(r.vars) &&
				/^AUTO_LETS_ENCRYPT=no$/m.test(r.vars) &&
				/^SERVER_NAME=trade\.example\.org www\.trade\.example\.org$/m.test(r.vars)
		);
		check(
			"Let's Encrypt's check-file location, the www rule and the API exception are its custom configs",
			(r.configs.get('server-http/morphit_acme.conf') ?? '').includes(ACME_CONF) &&
				/if \(\$host = www\.trade\.example\.org\) \{ return 301 https:\/\/trade\.example\.org\$request_uri; \}/.test(
					r.configs.get('server-http/morphit_www_redirect.conf') ?? ''
				) &&
				[...r.configs.values()].filter((c) => /id:1990001/.test(c)).length === 1,
			[...r.configs.keys()].join(' ')
		);
		// 4. A restart after the move.
		const again = run16('16b');
		check(
			'it starts again cleanly after the move (no second migration, config loaded)',
			!/Running database migration/.test(again.log) &&
				/Successfully reloaded bunkerweb/.test(again.log) &&
				!/DROPPED/.test(again.log) &&
				again.hosts.length === 0
		);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

// 5. From 1.6.19, as the owner's trial left vigilante.
const S619 = process.env.MORPHIT_BW619_SRC ?? '';
if (
	!(
		version(S619) === '1.6.19' &&
		version(S16) === BW_NEW &&
		D16 !== '' &&
		existsSync(D16) &&
		missing === null
	)
)
	check(
		`skipped the 1.6.19 → ${BW_NEW} live part: needs MORPHIT_BW619_SRC (1.6.19) and MORPHIT_BW_SRC/_DEPS (${BW_NEW})${missing ? ` and ${missing}` : ''}`,
		true
	);
else {
	const work = mkdtempSync(join(tmpdir(), 'bw1619-move-'));
	try {
		const state = join(work, 'data');
		mkdirSync(state);
		const usb619 = buildUsb(S619, D16, join(work, 'usb619'));
		const usbNew = buildUsb(S16, D16, join(work, 'usbnew'));
		const cert = testCert(work, 'trade.example.org');
		const db = join(state, 'lib/db.sqlite3');
		const sql = (q: string): string =>
			(spawnSync('sqlite3', [db, q], { encoding: 'utf8' }).stdout ?? '').trim();
		// The settings file as vigilante has it after the trial; the heal leaves it.
		const env619 = env16.text;
		const envNew = planEnv16(env619);
		check(
			'the heal leaves a 1.6.19 settings file as it is',
			envNew.error === null && envNew.text === env619
		);
		const runOn = (usb: string, src: string, name: string) =>
			runScheduler({
				usb,
				mmdb: join(src, 'src/bw/misc'),
				envText: envNew.text,
				binds: [...cert, ...JOBS('ops/bunkerweb/scheduler/1.6')],
				work,
				name,
				py: 'python3.13',
				mode: 'instances',
				state
			});
		const r619 = runOn(usb619, S619, '619');
		check(
			'1.6.19 made its database and loaded its config (vigilante before the move)',
			/Successfully reloaded bunkerweb/.test(r619.log) &&
				sql('select version from bw_metadata') === '1.6.19' &&
				r619.hosts.length === 0 &&
				r619.sink.length === 0
		);
		const r = runOn(usbNew, S16, 'new');
		check(
			`${BW_NEW} moved 1.6.19's database`,
			/Database migration completed successfully/.test(r.log) &&
				sql('select version from bw_metadata') === BW_NEW
		);
		check(
			`${BW_NEW} loaded its config into the instance`,
			/Successfully reloaded bunkerweb/.test(r.log),
			r.log
				.split('\n')
				.filter((l) => /❌/.test(l))
				.slice(0, 3)
				.join(' | ')
		);
		const ran = jobsRun(r.log).map((j) => j.job);
		check(
			"it ran Morphit's 1.6 job list, none of the jobs that phone home (the Pro re-check included)",
			ran.includes('mmdb-local') && !ran.some((j) => PHONE_HOME_JOBS.includes(j)),
			ran.join(' ')
		);
		check(
			'it tried no host but the instance, and nothing left its network namespace',
			r.hosts.length === 0 && r.sink.length === 0,
			[...r.hosts, ...r.sink].join(' ')
		);
		check(
			'no Pro plugin came with it',
			sql("select count(*) from bw_plugins where type='pro'") === '0'
		);
		const problems = bunkerwebSettingsProblems(
			r.vars,
			new Map(BUNKERWEB_PRIVACY_SETTINGS.map((x) => [x.key, x.value] as const))
		);
		check(
			'it runs with every privacy setting off, HTTP/2 on and HTTP/3 off',
			r.vars !== '' &&
				problems.length === 0 &&
				/^HTTP2=yes$/m.test(r.vars) &&
				/^HTTP3=no$/m.test(r.vars),
			problems.join('; ')
		);
		const again = runOn(usbNew, S16, 'newb');
		check(
			'it starts again cleanly after the move',
			!/Running database migration/.test(again.log) &&
				/Successfully reloaded bunkerweb/.test(again.log) &&
				again.hosts.length === 0 &&
				again.sink.length === 0
		);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

console.log('');
if (fail === 0) {
	console.log(`✓ all ${pass} bunkerweb16-migration checks passed`);
	process.exit(0);
}
console.log(`✗ ${fail} of ${pass + fail} bunkerweb16-migration checks failed`);
process.exit(1);
