import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	ACME_CONF,
	ACME_CONF_KEY,
	BW_FROM,
	BW_NEW,
	BW_OLD,
	EDGE_REPO,
	NGINX_OF,
	SCHED_REPO,
	HTTP2_ON_COMMENT,
	JOB_DIR_16,
	JOB_FILES,
	HOLD_FILE,
	IMAGE_DIGESTS,
	TRIED_FILE,
	healBunkerweb16,
	layoutFromStackEnv,
	imageTag,
	nginxHasHttp2Fixes,
	parseLayout,
	planCompose16,
	planEnv16,
	restoreBunkerwebCopy,
	schedulerOutcome,
	settingsProblems,
	type Bw16Runtime,
	type SiteState
} from '../src/lib/bunkerweb16Heal.ts';
import { envFileEntries, type ComposeRef, type ContainerInfo } from '../src/lib/proxyConfigHeal.ts';

const FIX = resolve(__dirname, 'fixtures');
const COMPOSE_TEXT = readFileSync(join(FIX, 'bunkerweb-compose.yml.v1.24.8'), 'utf8');
const ENV_TEXT = readFileSync(join(FIX, 'bunkerweb.env.v1.24.8'), 'utf8');
/** vigilante's compose file after the owner's 1.6.19 trial (the trial script's
 *  output, byte for byte the same edit as planCompose16 at 1.6.19). */
const COMPOSE_619 = readFileSync(join(FIX, 'bunkerweb-compose.yml.moved-1.6'), 'utf8');
/** vigilante's settings file after that trial: the 1.6 edit, with the HTTP/2
 *  comment the trial wrote for 1.6.19. */
const ENV_619 = planEnv16(ENV_TEXT).text.replace(
	'BunkerWeb 1.6.20 runs nginx 1.30.9',
	'BunkerWeb 1.6.19 runs nginx 1.30.8'
);
const ROOT = '/opt/morphit';
const COMPOSE = '/etc/bunkerweb/docker-compose.yml';
const ENVF = '/etc/bunkerweb/bunkerweb.env';
const BUILD = '/opt/morphit/apps/web/build';

describe('planCompose16 (the compose file Morphit installs, as v1.24.8 rendered it)', () => {
	const p = planCompose16(COMPOSE_TEXT, ROOT);
	it('is planned', () => expect(p.error).toBeNull());
	it('is byte for byte what the owner-run trial script wrote, with the new tag (scratch bw16edit.py)', () =>
		expect(p.text).toBe(COMPOSE_619.replaceAll(':1.6.19', `:${BW_NEW}`)));
	it(`runs ${BW_NEW} everywhere and 1.5.10 nowhere`, () => {
		expect(p.text).not.toContain(':1.5.10');
		expect(p.text.split(`bunkerity/bunkerweb-scheduler:${BW_NEW}`).length - 1).toBe(2);
		expect(p.text.split(`bunkerity/bunkerweb:${BW_NEW}`).length - 1).toBe(1);
	});
	it('from 1.6.19 (vigilante after the trial) only the three image tags change', () => {
		const q = planCompose16(COMPOSE_619, ROOT);
		expect(q.error).toBeNull();
		expect(q.text).toBe(p.text);
		const a = COMPOSE_619.split('\n');
		const b = q.text.split('\n');
		expect(b.length).toBe(a.length);
		const changed = a.map((l, i) => [l, b[i]!]).filter(([x, y]) => x !== y);
		expect(changed).toHaveLength(3);
		for (const [x, y] of changed) expect(y).toBe(x!.replace(':1.6.19', `:${BW_NEW}`));
	});
	it('drops the Docker socket and the docker group (and their comments)', () => {
		expect(p.text).not.toMatch(/docker\.sock/);
		expect(p.text).not.toMatch(/group_add/);
		expect(p.text).not.toMatch(/The socket is root:docker/);
	});
	it("mounts Morphit's 1.6 job files, read-only", () => {
		for (const f of JOB_FILES) expect(p.text).toContain(`- ${ROOT}/${JOB_DIR_16}/${f}:`);
		expect(p.text).not.toMatch(/scheduler\/(jobs-plugin\.json|mmdb-local\.py|pro-plugin\.json):/);
	});
	it('keeps /data on the scheduler and bw-init only', () => {
		expect(p.text.match(/- bw-data:\/data/g)?.length).toBe(2);
	});
	it('is idempotent', () =>
		expect(planCompose16(p.text, ROOT)).toEqual({ text: p.text, error: null }));
	it('changes nothing else', () => {
		const kept = (t: string) =>
			t
				.split('\n')
				.filter(
					(l) =>
						!/docker\.sock|group_add|"988"|bw-data:\/data|scheduler\/|image:|socket|docker group|docker-socket|Docker API|real-host|read-only socket|compromise/.test(
							l
						)
				);
		expect(kept(p.text).join('\n')).toBe(
			kept(COMPOSE_TEXT)
				.filter(
					(l) =>
						!/^\s+# (BunkerWeb's scheduler manages|Docker API, so|read-only socket bind|docker-socket-proxy|scheduler compromise|because it needs real-host|The socket is root|the host's docker group)/.test(
							l
						)
				)
				.join('\n')
		);
	});
	it('refuses a file not shaped as Morphit installs it', () => {
		expect(planCompose16(COMPOSE_TEXT.replace(/:1\.5\.10/g, ':1.5.9'), ROOT).error).toMatch(
			/not 1\.5\.10 or 1\.6\.19/
		);
		expect(planCompose16(COMPOSE_619.replace(/:1\.6\.19/g, ':1.6.17'), ROOT).error).toMatch(
			/runs bunkerity\/bunkerweb[-a-z]*:1\.6\.17/
		);
		expect(planCompose16(COMPOSE_TEXT, '/srv/morphit').error).toMatch(/not \/srv\/morphit/);
		expect(
			planCompose16(COMPOSE_TEXT.replace(/^.*scheduler\/pro-plugin\.json.*\n/m, ''), ROOT).error
		).toMatch(/three job files/);
	});
});

describe('planEnv16 (the settings file)', () => {
	const p = planEnv16(ENV_TEXT);
	const e = envFileEntries(p.text);
	it('turns HTTP/2 on, HTTP/3 off, names the instance and serves the check file', () => {
		expect(p.error).toBeNull();
		expect(e.get('HTTP2')).toBe('yes');
		expect(e.get('HTTP3')).toBe('no');
		expect(e.get('BUNKERWEB_INSTANCES')).toBe('bunkerweb');
		expect(e.get(ACME_CONF_KEY)).toBe(ACME_CONF);
		expect(p.text).toContain(`${ACME_CONF_KEY}='${ACME_CONF}'`);
	});
	it("replaces Morphit's own HTTP/2-off comment", () => {
		expect(p.text).not.toMatch(/HTTP\/2 off until/);
		expect(p.text).toContain(HTTP2_ON_COMMENT.join('\n'));
		expect(p.text).toMatch(/LIMIT_CONN_MAX_HTTP1=64/);
	});
	it('keeps every other line', () => {
		for (const [k, v] of envFileEntries(ENV_TEXT))
			if (!['HTTP2'].includes(k)) expect(e.get(k)).toBe(v);
	});
	it('is idempotent', () => expect(planEnv16(p.text).text).toBe(p.text));
	it('leaves a 1.6.19 settings file (vigilante after the trial) byte for byte', () =>
		expect(planEnv16(ENV_619)).toEqual({ text: ENV_619, error: null }));
	it('per-site HTTP2/HTTP3 lines too; an empty or changed check-file setting is written again', () => {
		const t = planEnv16(
			`www.x.org_HTTP2=no\nx.org_HTTP3=yes\n${ACME_CONF_KEY}=\nBUNKERWEB_INSTANCES=\n`
		).text;
		const m = envFileEntries(t);
		expect(m.get('www.x.org_HTTP2')).toBe('yes');
		expect(m.get('x.org_HTTP3')).toBe('no');
		expect(m.get(ACME_CONF_KEY)).toBe(ACME_CONF);
		expect(m.get('BUNKERWEB_INSTANCES')).toBe('bunkerweb');
		expect(t.match(new RegExp(`^${ACME_CONF_KEY}=`, 'gm'))?.length).toBe(1);
	});
	it('refuses another instance name', () =>
		expect(planEnv16('BUNKERWEB_INSTANCES=edge1 edge2\n').error).toMatch(/another instance/));
});

describe('small pure helpers', () => {
	it('imageTag', () => {
		expect(imageTag('bunkerity/bunkerweb:1.5.10')).toBe('1.5.10');
		expect(imageTag('docker.io/bunkerity/bunkerweb:1.6.19@sha256:ab')).toBe('1.6.19');
		expect(imageTag('localhost:5000/bunkerity/bunkerweb:1.6.19')).toBe('1.6.19');
		expect(imageTag('bunkerity/bunkerweb')).toBe('');
	});
	it('nginxHasHttp2Fixes', () => {
		expect(nginxHasHttp2Fixes('1.26.2')).toBe(false);
		expect(nginxHasHttp2Fixes('1.30.6')).toBe(false);
		expect(nginxHasHttp2Fixes('1.30.7')).toBe(true);
		expect(nginxHasHttp2Fixes('1.30.8')).toBe(true);
		expect(nginxHasHttp2Fixes(NGINX_OF[BW_NEW]!)).toBe(true);
		expect(nginxHasHttp2Fixes('1.31.0')).toBe(true);
		expect(nginxHasHttp2Fixes(null)).toBe(false);
	});
	it('schedulerOutcome (lines a real 1.6.19 scheduler prints)', () => {
		expect(schedulerOutcome('… - ENTRYPOINT - ❌ - Database migration failed')).toBe('db-failed');
		expect(schedulerOutcome('[SCHEDULER] - Successfully reloaded bunkerweb')).toBe('loaded');
		// Printed even after a reload the instance did not confirm: not "loaded".
		expect(
			schedulerOutcome(
				'The configuration was not confirmed, retrying the generation in 5s ...\nExecuting job scheduler ...'
			)
		).toBe('pending');
	});
	it('settingsProblems: Morphit values checked, an operator choice left to the privacy heal', () => {
		const vars =
			'HTTP2=yes\nHTTP3=no\nAUTO_LETS_ENCRYPT=no\nUSE_BUNKERNET=no\nUSE_DNSBL=no\nUSE_BLACKLIST=yes\nUSE_WHITELIST=no\nUSE_GREYLIST=no\nSEND_ANONYMOUS_REPORT=no\nUSE_METRICS=no\nUSE_REVERSE_SCAN=no\nBLACKLIST_COUNTRY=\nWHITELIST_COUNTRY=\n';
		expect(settingsProblems(vars, new Map([['USE_BLACKLIST', 'yes']]))).toEqual([]);
		expect(settingsProblems(vars, new Map())).toEqual(['USE_BLACKLIST=yes']);
		expect(
			settingsProblems(vars.replace('HTTP3=no', 'HTTP3=yes'), new Map([['USE_BLACKLIST', 'yes']]))
		).toEqual(['HTTP3=yes']);
	});
	it('parseLayout', () => {
		expect(parseLayout('{}')).toBeNull();
		expect(parseLayout('not json')).toBeNull();
	});
	it('every version Morphit moves, and the target, has its nginx listed', () => {
		for (const v of [...BW_FROM, BW_NEW]) expect(NGINX_OF[v], v).toMatch(/^\d+\.\d+\.\d+$/);
		expect(NGINX_OF[BW_NEW]).toBe('1.30.9');
	});
	it('the image digests are real ones, read on a server (not a placeholder)', () => {
		expect(Object.keys(IMAGE_DIGESTS).sort()).toEqual(
			[`${EDGE_REPO}:${BW_NEW}`, `${SCHED_REPO}:${BW_NEW}`].sort()
		);
		for (const [img, d] of Object.entries(IMAGE_DIGESTS))
			expect(d, img).toMatch(/^sha256:[0-9a-f]{64}$/);
	});
});

// ─── the heal, on a fake server ─────────────────────────────────────────

const ctr = (
	name: string,
	image: string,
	service: string,
	over: Partial<ContainerInfo> = {}
): ContainerInfo => ({
	name,
	id: name,
	image,
	running: true,
	labels: {
		'com.docker.compose.project': 'bunkerweb',
		'com.docker.compose.service': service,
		'com.docker.compose.project.config_files': COMPOSE,
		'com.docker.compose.project.working_dir': '/etc/bunkerweb'
	},
	env: [],
	logDriver: service === 'bunkerweb' ? 'none' : 'json-file',
	logOptions: {},
	extraHosts: [],
	ports: service === 'bunkerweb' ? ['0.0.0.0:443->8443/tcp', '0.0.0.0:80->8080/tcp'] : [],
	mounts: [],
	binds: [],
	gateways: [],
	...over
});
const frontend = ctr('morphit-frontend', 'bunkerweb-frontend', 'frontend', { mounts: [BUILD] });

const GOOD_VARS =
	'HTTP2=yes\nHTTP3=no\nAUTO_LETS_ENCRYPT=no\nUSE_BUNKERNET=no\nUSE_DNSBL=no\nUSE_BLACKLIST=no\nUSE_WHITELIST=no\nUSE_GREYLIST=no\nSEND_ANONYMOUS_REPORT=no\nUSE_METRICS=no\nUSE_REVERSE_SCAN=no\nBLACKLIST_COUNTRY=\nWHITELIST_COUNTRY=\n';
const OUR_JOBS16 = readFileSync(
	resolve(__dirname, '..', '..', '..', JOB_DIR_16, 'jobs-plugin.json'),
	'utf8'
);
const OUR_PRO16 = readFileSync(
	resolve(__dirname, '..', '..', '..', JOB_DIR_16, 'pro-plugin.json'),
	'utf8'
);

/** A server running Morphit's BunkerWeb stack: 1.5.10 as v1.24.8 installs it,
 *  or 1.6.19 as the owner's trial left vigilante. Knobs make each step fail. */
class Server implements Bw16Runtime {
	readonly start: string;
	files: Map<string, Buffer>;
	constructor(start: string = BW_OLD) {
		this.start = start;
		this.version = start;
		this.volume = `db-${start}`;
		this.pro = start === BW_OLD ? 2 : 0;
		this.files = new Map<string, Buffer>([
			[COMPOSE, Buffer.from(start === BW_OLD ? COMPOSE_TEXT : COMPOSE_619)],
			[ENVF, Buffer.from(start === BW_OLD ? ENV_TEXT : ENV_619)],
			...JOB_FILES.map((f) => [`${ROOT}/${JOB_DIR_16}/${f}`, Buffer.from('x')] as [string, Buffer])
		]);
	}
	version: string;
	volume: string;
	proCalls = 0;
	pro: number;
	log: string[] = [];
	t = 1_000_000;
	docker = true;
	// knobs
	pullOk = true;
	saveOk = true;
	proOk = true;
	newLoads: 'loaded' | 'db-failed' | 'pending' = 'loaded';
	acme16 = true;
	acmeWww16 = true;
	h2 = true;
	rules16 = 1;
	restoreOk = true;
	siteBefore = '200';
	running = true;
	upCalls: string[][] = [];
	stopped: string[] = [];
	started: string[] = [];
	restoredFrom: string | null = null;
	backups: string[] = [];
	texts = new Map<string, string>();

	containers(): ContainerInfo[] | null {
		if (!this.docker) return null;
		const v = this.version;
		return [
			ctr('bunkerweb', `bunkerity/bunkerweb:${v}`, 'bunkerweb', { running: this.running }),
			ctr('bunkerweb-scheduler', `bunkerity/bunkerweb-scheduler:${v}`, 'bunkerweb-scheduler', {
				running: this.running && !this.stopped.includes('bunkerweb-scheduler')
			}),
			frontend
		];
	}
	dockerInstalled = () => this.docker;
	dataVolume = () => 'bunkerweb_bw-data';
	installRoot = () => ROOT;
	rel = '1.24.9';
	release = () => this.rel;
	buildDir = () => BUILD;
	readFile = (p: string) => this.files.get(p) ?? null;
	writeFile = (p: string, b: Buffer) => {
		this.files.set(p, Buffer.from(b));
		return true;
	};
	exists = (p: string) => this.files.has(p);
	listDir = () => this.backups.map((b) => b.split('/').pop()!);
	makeBackupDir = (name: string) => {
		const d = `/var/backups/morphit/${name}`;
		this.backups.push(d);
		return d;
	};
	copyInto = (src: string, dir: string, name: string) => {
		const b = this.files.get(src);
		if (!b) return false;
		this.files.set(`${dir}/${name}`, Buffer.from(b));
		return true;
	};
	writeText = (p: string, text: string) => {
		this.texts.set(p, text);
		this.files.set(p, Buffer.from(text));
		return true;
	};
	freeKb = () => 10_000_000;
	volumeKb = () => 40_000;
	imagePresent = (i: string) => i.endsWith(`:${this.start}`);
	served = { ...IMAGE_DIGESTS };
	repoDigests = (i: string) => [`${i.slice(0, i.lastIndexOf(':'))}@${this.served[i] ?? 'x'}`];
	pull = () => this.pullOk;
	envFiles = () => [ENVF];
	composeValid = () => true;
	composeStop = (_: ComposeRef, s: string) => {
		this.stopped.push(s);
		return true;
	};
	composeStart = (_: ComposeRef, s: string) => {
		this.started.push(s);
		this.stopped = this.stopped.filter((x) => x !== s);
		return true;
	};
	composeUp = (_: ComposeRef, ss: readonly string[]) => {
		this.upCalls.push([...ss]);
		this.stopped = [];
		// A recreated container starts a new log.
		this.log = [];
		// Compose starts what the files on disk say.
		const text = this.files.get(COMPOSE)!.toString();
		this.version = /bunkerweb-scheduler:([0-9.]+)/.exec(text)![1]!;
		if (this.version === BW_NEW && this.newLoads !== 'db-failed') this.volume = `db-${BW_NEW}`;
		if (this.version === BW_NEW)
			this.log.push(
				this.newLoads === 'db-failed'
					? 'ENTRYPOINT - ❌ - Database migration failed'
					: this.newLoads === 'loaded'
						? "ENTRYPOINT - ✅ - Database migration completed successfully\nExecuting job 'mmdb-local' from plugin 'jobs'...\nSuccessfully reloaded bunkerweb"
						: 'Executing job scheduler ...'
			);
		else
			this.log.push(
				this.version === BW_OLD
					? 'Successfully sent API request to http://bunkerweb:5000/reload'
					: 'Successfully reloaded bunkerweb'
			);
		return true;
	};
	composeRm = () => true;
	volumeSave = (_v: string, dir: string) => {
		if (!this.saveOk) return false;
		this.files.set(`${dir}/bw-data.tar`, Buffer.from(this.volume));
		return true;
	};
	volumeRestore = (_v: string, dir: string) => {
		if (!this.restoreOk) return false;
		this.restoredFrom = dir;
		this.volume = this.files.get(`${dir}/bw-data.tar`)!.toString();
		return true;
	};
	removeProPlugins = () => {
		this.proCalls++;
		if (!this.proOk) return null;
		const n = this.pro;
		this.pro = 0;
		this.volume += '-without-pro';
		return n;
	};
	logsSince = () => this.log.join('\n');
	execCat = (_c: string, p: string) =>
		p === '/etc/nginx/variables.env'
			? this.version !== BW_OLD
				? GOOD_VARS
				: GOOD_VARS.replace('HTTP2=yes', 'HTTP2=no').replace('HTTP3=no\n', '')
			: p.endsWith('core/jobs/plugin.json')
				? OUR_JOBS16
				: OUR_PRO16;
	configFilesWith = () => (this.version === BW_NEW ? this.rules16 : 1);
	nginxVersion = () => NGINX_OF[this.version] ?? null;
	probe = async (_e: string, domain: string, www: boolean): Promise<SiteState> => {
		const moved = this.version === BW_NEW;
		return {
			site: moved ? '200' : this.siteBefore,
			www: www ? `301 https://${domain}/` : null,
			acme: moved ? this.acme16 : true,
			acmeWww: www ? (moved ? this.acmeWww16 : true) : null,
			protocol: (moved && this.h2) || this.version === '1.6.19' ? 'h2' : 'http/1.1',
			nginx: this.nginxVersion()
		};
	};
	now = () => this.t;
	sleep = async (ms: number) => {
		this.t += ms;
	};
}

const ctx = { info: () => {}, warn: () => {}, spinner: () => () => {} };
const run = (s: Server, deadline?: number) =>
	healBunkerweb16(ctx, {
		runtime: s,
		pollMs: 1_000,
		loadWaitMs: 60_000,
		deadline: deadline ?? s.t + 45 * 60_000
	});
const origFiles = (s: Server) =>
	s.files.get(COMPOSE)!.toString() === (s.start === BW_OLD ? COMPOSE_TEXT : COMPOSE_619) &&
	s.files.get(ENVF)!.toString() === (s.start === BW_OLD ? ENV_TEXT : ENV_619);

describe('healBunkerweb16 on a fake server', () => {
	it('moves a 1.5.10 stack and checks it', async () => {
		const s = new Server();
		const r = await run(s);
		expect(r.strategy).toBe('applied');
		expect(r.verified).toBe(true);
		expect(r.detail).toMatch(/HTTP\/2 is on again/);
		expect(r.detail).toMatch(/Removed 2 unused Pro preview/);
		expect(s.files.get(COMPOSE)!.toString()).toBe(planCompose16(COMPOSE_TEXT, ROOT).text);
		expect(s.files.get(ENVF)!.toString()).toBe(planEnv16(ENV_TEXT).text);
		expect(s.upCalls).toEqual([['bunkerweb-scheduler', 'bunkerweb']]);
		expect(s.stopped).toEqual([]);
		// The copy: both files, the data, and where everything was.
		const bk = s.backups[0]!;
		expect(s.files.get(`${bk}/compose.yml`)!.toString()).toBe(COMPOSE_TEXT);
		expect(s.files.get(`${bk}/settings.env`)!.toString()).toBe(ENV_TEXT);
		expect(s.files.get(`${bk}/bw-data.tar`)!.toString()).toBe('db-1.5.10');
		const l = parseLayout(s.texts.get(`${bk}/stack.json`)!);
		expect(l).toMatchObject({
			project: 'bunkerweb',
			edge: 'bunkerweb',
			scheduler: 'bunkerweb-scheduler',
			composeFile: COMPOSE,
			envFile: ENVF,
			domain: 'trade.example.org'
		});
		expect(s.texts.get(`${bk}/scheduler-${BW_NEW}.log`)).toMatch(/Successfully reloaded/);
	});
	it('then says it is already done', async () => {
		const s = new Server();
		await run(s);
		const r = await run(s);
		expect(r).toMatchObject({ strategy: 'already', verified: true, routine: true });
	});
	it('no Docker / Docker not answering / no BunkerWeb', async () => {
		const s = new Server();
		s.docker = false;
		expect((await run(s)).strategy).toBe('skipped');
		const t = new Server();
		t.docker = false;
		t.dockerInstalled = () => true;
		expect((await run(t)).strategy).toBe('docker-unavailable');
		const u = new Server();
		u.containers = () => [frontend];
		expect(await run(u)).toMatchObject({ strategy: 'skipped', routine: true });
	});
	it('another version is left alone, untouched', async () => {
		const s = new Server();
		s.version = '1.5.9';
		const r = await run(s);
		expect(r.strategy).toBe('left-alone');
		expect(origFiles(s)).toBe(true);
		expect(s.upCalls).toEqual([]);
	});
	it('a failed download changes nothing (the scheduler is never stopped)', async () => {
		const s = new Server();
		s.pullOk = false;
		const r = await run(s);
		expect(r.strategy).toBe('left-alone');
		expect(r.detail).toMatch(/could not be downloaded/);
		expect(s.stopped).toEqual([]);
		expect(s.backups).toEqual([]);
		expect(origFiles(s)).toBe(true);
	});
	it('an image whose digest is not the checked one is not used (nothing changes)', async () => {
		const s = new Server();
		s.served[`${SCHED_REPO}:${BW_NEW}`] = 'sha256:' + '0'.repeat(64);
		const r = await run(s);
		expect(r.strategy).toBe('left-alone');
		expect(r.detail).toMatch(/not the one Morphit checked/);
		expect(r.detail).toContain(IMAGE_DIGESTS[`${SCHED_REPO}:${BW_NEW}`]!);
		expect(s.stopped).toEqual([]);
		expect(s.backups).toEqual([]);
		expect(origFiles(s)).toBe(true);
	});
	it('a failed copy starts the scheduler again and changes nothing', async () => {
		const s = new Server();
		s.saveOk = false;
		const r = await run(s);
		expect(r.strategy).toBe('left-alone');
		expect(s.started).toEqual(['bunkerweb-scheduler']);
		expect(s.stopped).toEqual([]);
		expect(origFiles(s)).toBe(true);
		expect(s.upCalls).toEqual([]);
	});
	it('a site that does not answer now is not moved', async () => {
		const s = new Server();
		s.siteBefore = '502';
		const r = await run(s);
		expect(r.strategy).toBe('left-alone');
		expect(s.backups).toEqual([]);
	});
	it('too little time left in this run: deferred, nothing done', async () => {
		const s = new Server();
		const r = await run(s, s.t + 5 * 60_000);
		expect(r.strategy).toBe('deferred');
		expect(s.backups).toEqual([]);
		expect(origFiles(s)).toBe(true);
	});
	const fallback = async (knob: (s: Server) => void, why: RegExp) => {
		const s = new Server();
		knob(s);
		const r = await run(s);
		expect(r.strategy).toBe('fallback-restored');
		expect(r.verified).toBe(false);
		expect(r.detail).toMatch(why);
		expect(r.detail).toMatch(/put back from the copy/);
		// Everything as it was: both files, the data, 1.5.10 running.
		expect(origFiles(s)).toBe(true);
		expect(s.volume).toBe('db-1.5.10');
		expect(s.restoredFrom).toBe(s.backups[0]);
		expect(s.version).toBe(BW_OLD);
		expect(s.upCalls.at(-1)).toEqual(['bunkerweb-scheduler', 'bunkerweb']);
		return s;
	};
	it('the new scheduler cannot move its database → put back', () =>
		fallback((s) => (s.newLoads = 'db-failed'), /could not move its database/));
	it('the new scheduler never loads its settings → put back', () =>
		fallback((s) => (s.newLoads = 'pending'), /did not load its settings/));
	it("Let's Encrypt's check file not served → put back", () =>
		fallback((s) => (s.acme16 = false), /check file is not served \(certificate renewals/));
	it("Let's Encrypt's check file not served for www → put back", () =>
		fallback((s) => (s.acmeWww16 = false), /check file is not served for www/));
	it('no HTTP/2 → put back', () => fallback((s) => (s.h2 = false), /not HTTP\/2/));
	it("Morphit's API exception twice → put back", () =>
		fallback((s) => (s.rules16 = 2), /exception is there 2 times/));
	it('Pro plugins cannot be removed → put back', () =>
		fallback((s) => (s.proOk = false), /Pro preview plugins could not be removed/));
	it("a check file that already failed before the move is not the move's doing", async () => {
		const s = new Server();
		const probe = s.probe;
		s.probe = async (e, d, w) => ({ ...(await probe(e, d, w)), acmeWww: w ? false : null });
		expect((await run(s)).strategy).toBe('applied');
	});
	it('after a put-back, the same release does not try again (each try takes the site down); the next one does', async () => {
		const s = new Server();
		s.newLoads = 'db-failed';
		expect((await run(s)).strategy).toBe('fallback-restored');
		expect(s.texts.get(TRIED_FILE)).toMatch(
			new RegExp(
				`^1\\.24\\.9 \\S+ BunkerWeb ${BW_NEW.replaceAll('.', '\\.')} could not move its database`
			)
		);
		const copies = s.backups.length;
		const ups = s.upCalls.length;
		const r = await run(s);
		expect(r.strategy).toBe('left-alone');
		expect(r.detail).toContain(`sudo rm ${TRIED_FILE}`);
		expect(s.backups.length).toBe(copies);
		expect(s.upCalls.length).toBe(ups);
		s.rel = '1.24.10';
		s.newLoads = 'loaded';
		expect((await run(s)).strategy).toBe('applied');
	});
	it('putting back fails → says so, with the copy and the command', async () => {
		const s = new Server();
		s.newLoads = 'db-failed';
		s.restoreOk = false;
		const r = await run(s);
		expect(r.strategy).toBe('fallback-failed');
		expect(r.detail).toMatch(/did not finish/);
		expect(r.detail).toContain(s.backups[0]!);
		expect(r.detail).toMatch(/sudo docker compose -p bunkerweb/);
	});
});

describe('healBunkerweb16 from 1.6.19 (vigilante after the owner trial)', () => {
	it('moves it: only the image tags change, no Pro step, the copy is named 1.6.19', async () => {
		const s = new Server('1.6.19');
		const r = await run(s);
		expect(r.strategy).toBe('applied');
		expect(r.verified).toBe(true);
		expect(r.detail).toContain(`now runs ${BW_NEW} (was 1.6.19) with nginx ${NGINX_OF[BW_NEW]}`);
		expect(r.detail).toContain(`fixes the nginx security bugs ${NGINX_OF['1.6.19']} has`);
		expect(r.detail).not.toMatch(/HTTP\/2 is on again|Pro preview/);
		expect(s.proCalls).toBe(0);
		expect(s.files.get(COMPOSE)!.toString()).toBe(COMPOSE_619.replaceAll(':1.6.19', `:${BW_NEW}`));
		expect(s.files.get(ENVF)!.toString()).toBe(ENV_619);
		expect(s.version).toBe(BW_NEW);
		const bk = s.backups[0]!;
		expect(bk).toMatch(/\/bunkerweb-1\.6\.19-\d{8}T\d{6}Z$/);
		expect(s.files.get(`${bk}/bw-data.tar`)!.toString()).toBe('db-1.6.19');
		expect(parseLayout(s.texts.get(`${bk}/stack.json`)!)?.image).toBe(`${SCHED_REPO}:1.6.19`);
	});
	it('a failed move puts 1.6.19 back (HTTP/2 stays on: nothing says it is off)', async () => {
		const s = new Server('1.6.19');
		s.newLoads = 'db-failed';
		const r = await run(s);
		expect(r.strategy).toBe('fallback-restored');
		expect(r.detail).toMatch(/BunkerWeb 1\.6\.19 was put back from the copy/);
		expect(r.detail).not.toMatch(/HTTP\/2/);
		expect(origFiles(s)).toBe(true);
		expect(s.version).toBe('1.6.19');
		expect(s.volume).toBe('db-1.6.19');
	});
	it('every message on the 1.6.19 path leaves HTTP/2 out (it is on there)', async () => {
		const s = new Server('1.6.19');
		s.pullOk = false;
		const r = await run(s);
		expect(r.detail).toMatch(/BunkerWeb stays on 1\.6\.19 and the next/);
		expect(r.detail).not.toMatch(/HTTP\/2/);
		const t = new Server();
		t.pullOk = false;
		expect((await run(t)).detail).toMatch(/BunkerWeb stays on 1\.5\.10 with HTTP\/2 off/);
	});
	it('a 1.6.17 or 1.6.18 stack (never installed by Morphit) is left alone', async () => {
		for (const v of ['1.6.17', '1.6.18']) {
			const s = new Server('1.6.19');
			s.version = v;
			const r = await run(s);
			expect(r.strategy, v).toBe('left-alone');
			expect(r.detail).toContain('Morphit moves BunkerWeb 1.5.10 and 1.6.19 only');
			expect(s.backups).toEqual([]);
		}
	});
});

describe('restoreBunkerwebCopy (morphit-ops bunkerweb restore)', () => {
	it('puts back the newest copy after a move', async () => {
		const s = new Server();
		await run(s);
		expect(s.version).toBe(BW_NEW);
		const r = await restoreBunkerwebCopy(ctx, { runtime: s, pollMs: 1_000 });
		expect(r.strategy).toBe('restored');
		expect(origFiles(s)).toBe(true);
		expect(s.version).toBe(BW_OLD);
		expect(s.volume).toBe('db-1.5.10');
	});
	it('then the upgrade leaves it on 1.5.10 until the hold file is removed', async () => {
		const s = new Server();
		await run(s);
		await restoreBunkerwebCopy(ctx, { runtime: s, pollMs: 1_000 });
		expect(s.exists(HOLD_FILE)).toBe(true);
		const r = await run(s);
		expect(r.strategy).toBe('held');
		expect(r.detail).toContain(`sudo rm ${HOLD_FILE}`);
		expect(s.version).toBe(BW_OLD);
		s.files.delete(HOLD_FILE);
		expect((await run(s)).strategy).toBe('applied');
	});
	it("reads the owner-run trial script's copy (stack.env)", async () => {
		const st =
			'PROJECT=bunkerweb\nCOMPOSE=/etc/bunkerweb/docker-compose.yml\nWDIR=/etc/bunkerweb\nSVC_SCHED=bunkerweb-scheduler\nSVC_EDGE=bunkerweb\nVOL=bunkerweb_bw-data\nENVF=/etc/bunkerweb/bunkerweb.env\nDOMAIN=trade.example.org\nWWW=yes\nROOT=/opt/morphit\n';
		expect(parseLayout(layoutFromStackEnv(st))).toMatchObject({
			project: 'bunkerweb',
			composeFile: COMPOSE,
			envFile: ENVF,
			image: 'bunkerity/bunkerweb-scheduler:1.5.10',
			volume: 'bunkerweb_bw-data'
		});
		expect(layoutFromStackEnv("COMPOSE=$'/etc/x\\ny'\n")).toBeNull();
		const s = new Server();
		await run(s);
		const bk = s.backups[0]!;
		s.files.delete(`${bk}/stack.json`);
		s.files.set(`${bk}/stack.env`, Buffer.from(st));
		expect((await restoreBunkerwebCopy(ctx, { runtime: s, pollMs: 1_000 })).strategy).toBe(
			'restored'
		);
		expect(origFiles(s)).toBe(true);
	});
	it('after a 1.6.19 → 1.6.20 move, puts 1.6.19 back and holds it there', async () => {
		const s = new Server('1.6.19');
		await run(s);
		const r = await restoreBunkerwebCopy(ctx, { runtime: s, pollMs: 1_000 });
		expect(r.strategy).toBe('restored');
		expect(r.detail).toMatch(/^BunkerWeb 1\.6\.19 runs again from the copy/);
		expect(r.detail).not.toMatch(/HTTP\/2/);
		expect(r.detail).toContain('leaves it on 1.6.19 from now on');
		expect(s.version).toBe('1.6.19');
		expect(origFiles(s)).toBe(true);
		const h = await run(s);
		expect(h.strategy).toBe('held');
		expect(h.detail).toContain('it stays on 1.6.19.');
	});
	it('takes the newest copy by its time, whatever version it holds', async () => {
		// vigilante: the trial's 1.5.10 copy (older), then the move's 1.6.19 copy.
		const s = new Server('1.6.19');
		s.t = Date.parse('2026-12-20T10:00:00Z');
		await run(s);
		const moved = s.backups[0]!;
		const trial = '/var/backups/morphit/bunkerweb-1.5.10-20261208T184134Z';
		s.backups.unshift(trial);
		const r = await restoreBunkerwebCopy(ctx, { runtime: s, pollMs: 1_000 });
		expect(r.strategy).toBe('restored');
		expect(s.restoredFrom).toBe(moved);
		// Times decide, not the version in the name ("1.5.10" sorts first).
		const t = new Server('1.6.19');
		t.t = Date.parse('2026-12-01T10:00:00Z');
		await run(t);
		const older = t.backups[0]!;
		t.backups.push('/var/backups/morphit/bunkerweb-1.5.10-20261208T184134Z');
		t.files.set(
			'/var/backups/morphit/bunkerweb-1.5.10-20261208T184134Z/stack.json',
			Buffer.from('{}')
		);
		const r2 = await restoreBunkerwebCopy(ctx, { runtime: t, pollMs: 1_000 });
		expect(r2.strategy).toBe('unreadable');
		expect(r2.detail).toContain('bunkerweb-1.5.10-20261208T184134Z');
		expect(t.restoredFrom).toBeNull();
		void older;
	});
	it('refuses a copy whose name and contents disagree on the version', async () => {
		const s = new Server('1.6.19');
		await run(s);
		const bk = s.backups[0]!;
		const l = JSON.parse(s.texts.get(`${bk}/stack.json`)!);
		s.files.set(
			`${bk}/stack.json`,
			Buffer.from(JSON.stringify({ ...l, image: `${SCHED_REPO}:1.5.10` }))
		);
		const r = await restoreBunkerwebCopy(ctx, { runtime: s, pollMs: 1_000 });
		expect(r.strategy).toBe('unreadable');
		expect(r.detail).toMatch(/named for BunkerWeb 1\.6\.19 but was made from .*1\.5\.10/);
		expect(s.restoredFrom).toBeNull();
	});
	it("a 1.6.19 trial copy's stack.env names its scheduler image", () => {
		const st =
			'PROJECT=bunkerweb\nCOMPOSE=/etc/bunkerweb/docker-compose.yml\nWDIR=/etc/bunkerweb\nSVC_SCHED=bunkerweb-scheduler\nSVC_EDGE=bunkerweb\nVOL=bunkerweb_bw-data\nENVF=/etc/bunkerweb/bunkerweb.env\nDOMAIN=x.org\n';
		expect(parseLayout(layoutFromStackEnv(st, '1.6.19'))?.image).toBe(`${SCHED_REPO}:1.6.19`);
		expect(
			parseLayout(layoutFromStackEnv(`${st}SCHED_IMAGE=bunkerity/bunkerweb-scheduler:1.6.19\n`))
				?.image
		).toBe(`${SCHED_REPO}:1.6.19`);
	});
	it('without a copy says so', async () => {
		const r = await restoreBunkerwebCopy(ctx, { runtime: new Server(), pollMs: 1_000 });
		expect(r.strategy).toBe('nothing');
	});
});
