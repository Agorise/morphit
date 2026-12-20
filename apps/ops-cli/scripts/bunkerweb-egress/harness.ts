/**
 * Runs BunkerWeb's REAL scheduler (the image's entrypoint.sh, its main.py,
 * every job it schedules, its config saver and generator) once, outside Docker,
 * with every network attempt recorded: scheduler-run.sh does the namespaces,
 * this builds the image's /usr/share/bunkerweb from a BunkerWeb checkout and
 * reads what came out. Used by bunkerweb-no-phone-home-smoke.ts and
 * bunkerweb16-migration-smoke.ts.
 */
import { spawnSync } from 'node:child_process';
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { join } from 'node:path';

/** The scheduler image's /usr/share/bunkerweb (src/scheduler/Dockerfile), from a checkout. */
export function buildUsb(src: string, deps: string, dir: string): string {
	mkdirSync(dir, { recursive: true });
	for (const [from, to] of [
		['src/common/api', 'api'],
		['src/common/cli', 'cli'],
		['src/common/confs', 'confs'],
		['src/common/db', 'db'],
		['src/common/core', 'core'],
		['src/common/gen', 'gen'],
		['src/common/helpers', 'helpers'],
		['src/common/settings.json', 'settings.json'],
		['src/common/utils', 'utils'],
		['src/scheduler', 'scheduler'],
		['src/VERSION', 'VERSION']
	] as const)
		cpSync(join(src, from), join(dir, to), { recursive: true });
	mkdirSync(join(dir, 'deps'));
	symlinkSync(deps, join(dir, 'deps', 'python'));
	writeFileSync(join(dir, 'INTEGRATION'), 'Docker\n');
	return dir;
}

export interface SchedulerRun {
	readonly log: string;
	/** host:port the scheduler (or a job) tried, the instance and loopback left out. */
	readonly hosts: string[];
	/** What reached the sink namespace (anything that left). */
	readonly sink: string[];
	/** The job cache's file names. */
	readonly cache: string;
	/** The variables.env the generator wrote. */
	readonly vars: string;
	/** Custom config files it wrote: "type/name.conf" → content. */
	readonly configs: Map<string, string>;
}

export interface RunOpts {
	readonly usb: string;
	/** The GeoIP files the image ships (src/bw/misc). */
	readonly mmdb: string;
	readonly envText: string;
	/** Compose-style file mounts (host → container). */
	readonly binds: ReadonlyArray<readonly [string, string]>;
	readonly work: string;
	readonly name: string;
	/** The Python the image runs (3.12 for 1.5.10, 3.13 for 1.6.19 and 1.6.20). */
	readonly py: string;
	/** 1.5: fake Docker API; 1.6: BUNKERWEB_INSTANCES. */
	readonly mode: 'docker' | 'instances';
	/** Kept across runs as /data (the Compose volume): the second run is an upgrade. */
	readonly state?: string;
	readonly secs?: number;
}

export function runScheduler(o: RunOpts): SchedulerRun {
	const envFile = join(o.work, `${o.name}.env`);
	writeFileSync(envFile, o.envText);
	const out = join(o.work, `out-${o.name}`);
	spawnSync(
		'bash',
		[
			join(import.meta.dirname, 'scheduler-run.sh'),
			o.usb,
			o.mmdb,
			envFile,
			out,
			String(o.secs ?? 240),
			...o.binds.map(([s, t]) => `${s}:${t}`)
		],
		{
			stdio: 'ignore',
			timeout: ((o.secs ?? 240) + 180) * 1000,
			env: {
				...process.env,
				BWH_PY: o.py,
				BWH_MODE: o.mode,
				...(o.state ? { BWH_STATE: o.state } : {})
			}
		}
	);
	const read = (p: string): string =>
		existsSync(join(out, p)) ? readFileSync(join(out, p), 'utf8') : '';
	const hosts = new Set<string>();
	for (const line of read('audit.log').split('\n').filter(Boolean)) {
		try {
			const e = JSON.parse(line) as { args: string };
			const m = /^\('([^']+)', (\d+)/.exec(e.args);
			if (!m) continue; // unix sockets
			if (['bunkerweb', 'localhost', '127.0.0.1', '::1'].includes(m[1]!)) continue;
			hosts.add(`${m[1]}:${m[2]}`);
		} catch {
			/* not a record */
		}
	}
	let sink: string[];
	try {
		const j = JSON.parse(read('sink.json')) as {
			nftables: Array<{ set?: { elem?: Array<{ concat: unknown[] }> } }>;
		};
		sink = j.nftables.flatMap((x) => x.set?.elem ?? []).map((e) => e.concat.join(' '));
	} catch {
		sink = ['(no record)'];
	}
	const configs = new Map<string, string>();
	const cdir = join(out, 'configs');
	if (existsSync(cdir))
		for (const t of readdirSync(cdir, { withFileTypes: true }))
			if (t.isDirectory())
				for (const f of readdirSync(join(cdir, t.name)))
					if (f.endsWith('.conf'))
						configs.set(`${t.name}/${f}`, readFileSync(join(cdir, t.name, f), 'utf8'));
	return {
		log: read('scheduler.log'),
		hosts: [...hosts],
		sink,
		cache: read('jobs-cache.txt'),
		vars: read('nginx/variables.env'),
		configs
	};
}

/** A self-signed certificate for `name` (the custom-cert job checks it), as Compose-style mounts. */
export function testCert(work: string, name: string): Array<[string, string]> {
	const d = join(work, `cert-${name}`);
	mkdirSync(d, { recursive: true });
	spawnSync(
		'openssl',
		[
			'req',
			'-x509',
			'-newkey',
			'rsa:2048',
			'-nodes',
			'-days',
			'30',
			'-subj',
			`/CN=${name}`,
			'-addext',
			`subjectAltName=DNS:${name},DNS:www.${name}`,
			'-keyout',
			join(d, 'privkey.pem'),
			'-out',
			join(d, 'fullchain.pem')
		],
		{ stdio: 'ignore' }
	);
	return [
		[join(d, 'fullchain.pem'), `/etc/letsencrypt/live/${name}/fullchain.pem`],
		[join(d, 'privkey.pem'), `/etc/letsencrypt/live/${name}/privkey.pem`]
	];
}

/** What the harness needs on this machine (null when all there). */
export function missingTools(py: string): string | null {
	const has = (b: string): boolean => spawnSync('sh', ['-c', `command -v ${b}`]).status === 0;
	const need = ['ip', 'nft', 'unshare', 'openssl', 'sqlite3', py].filter((b) => !has(b));
	if (process.getuid?.() !== 0) need.unshift('root');
	return need.length > 0 ? need.join(', ') : null;
}
