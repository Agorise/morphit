/**
 * Installed-box heal: BunkerWeb 1.5.10 or 1.6.19 → 1.6.20 (v1.24.9).
 *
 * WHY. BunkerWeb 1.5.10 runs nginx 1.26.2, which has the two HTTP/2 bugs that
 * let a stranger run code on the server (CVE-2026-123633, CVE-2026-123007);
 * Morphit turned HTTP/2 off in v1.24.6 until BunkerWeb shipped a fixed nginx.
 * 1.5 gets no more fixes. BunkerWeb 1.6.20 runs nginx 1.30.9, which also fixes
 * the six nginx bugs of 2026-12 that 1.6.19 (nginx 1.30.8) still has
 * (CVE-2026-137663, -141128, -141132, -141133, -141135, -141138); vigilante
 * moved to 1.6.19 in the owner's trial, so 1.6.19 is moved too.
 *
 * WHAT 1.6 CHANGES FOR MORPHIT (read from the 1.6.19 and 1.6.20 sources and
 * seen running their real schedulers on a 1.5.10 and a 1.6.19 database,
 * bunkerweb16-migration-smoke). From 1.6.19 only the images change (1.6.20's
 * database step records the new version); from 1.5.10:
 *  - the scheduler finds its instance by name (BUNKERWEB_INSTANCES), not
 *    through the Docker socket: the socket mount and the docker group go;
 *  - its database moves itself to 1.6 when the new scheduler starts;
 *  - BunkerWeb serves /.well-known/acme-challenge/ only for its own Let's
 *    Encrypt client, which Morphit leaves off: Morphit's certbot hook puts the
 *    check file in that folder, so a location of Morphit's serves it (with
 *    BunkerWeb's own checks off for it, as 1.5 had them);
 *  - HTTP/3 is on by default; Morphit publishes TCP 443 only: HTTP3=no;
 *  - its job lists change: Morphit's 1.6 copies (ops/bunkerweb/scheduler/1.6/)
 *    keep it from fetching anything;
 *  - "Pro preview" plugins that 1.5 downloaded without a licence would run;
 *    they are removed with 1.5's own code before the move;
 *  - /data belongs to the scheduler alone (BunkerWeb's own 1.6 layout).
 *
 * HOW, on this server, for a BunkerWeb 1.5.10 or 1.6.19 stack started by Docker
 * Compose (the layout Morphit installs): download 1.6.20 first (nothing changes
 * when that fails); keep a full copy (BunkerWeb's data volume, its compose file
 * and settings file, in /var/backups/morphit/bunkerweb-<version>-<time>/), with
 * its scheduler stopped meanwhile (BunkerWeb keeps serving); remove the Pro
 * preview plugins (from 1.5.10); edit the two files (from 1.6.19 only the image
 * tags change); recreate BunkerWeb and its scheduler.
 * VERIFY, by observation: the scheduler moved its database and loaded its
 * settings into the instance; the site, www and Let's Encrypt's check file
 * answer as before the move; browsers get HTTP/2; nginx is 1.30.7 or later;
 * BunkerWeb runs with Morphit's privacy settings; the scheduler runs Morphit's
 * job lists; Morphit's API firewall exception is there once.
 * FALL BACK: otherwise everything is put back from the copy and the BunkerWeb
 * it had is started again, and the operator is told. The copy stays.
 * Proven on a stand-in stack in this workspace (check, move, failed move put
 * back) and by the owner's trial on a real server.
 */
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	statfsSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { HealCtx, HealResult } from './healTypes.ts';
import { BUNKERWEB_PRIVACY_SETTINGS } from './bunkerwebPrivacy.ts';
import { EDGE_ACME_DIR } from './acmeBunkerweb.ts';
import {
	composeArgs,
	composeCommand,
	composeRefOf,
	envFileEntries,
	envFileValue,
	identifyContainers,
	parseComposeModel,
	parseDockerInspect,
	serviceRange,
	type ComposeRef,
	type ContainerInfo
} from './proxyConfigHeal.ts';

export const BW_OLD = '1.5.10';
export const BW_NEW = '1.6.20';
/** The BunkerWeb versions Morphit moves to BW_NEW: 1.5.10 (every install
 *  before v1.24.9) and 1.6.19 (the owner's trial on vigilante). */
export const BW_FROM: readonly string[] = [BW_OLD, '1.6.19'];
export const EDGE_REPO = 'bunkerity/bunkerweb';
export const SCHED_REPO = 'bunkerity/bunkerweb-scheduler';
/** The images the move runs, as Docker Hub served them to vigilante.trading
 *  for the tag on 2026-12-20 (RepoDigests, multi-arch index): a download whose digest
 *  differs is not used. Compose files name the tag, as for 1.5.10, so an
 *  offline install from a bundle (loaded images carry no digest in Docker's
 *  classic image store) still finds them. */
export const IMAGE_DIGESTS: Readonly<Record<string, string>> = {
	'bunkerity/bunkerweb:1.6.20':
		'sha256:c618d7ee1258aa444c547b7dd25602eda93ed744c6f549d59435db75f3f2f397',
	'bunkerity/bunkerweb-scheduler:1.6.20':
		'sha256:b86563543d4e56c3f24f113bc61d67922d15fc4dd5acbb32c963bb8f391951fe'
};
export const BACKUP_ROOT = '/var/backups/morphit';
/** Written by `morphit-ops bunkerweb restore`: "<time> <copy folder>"; the
 *  upgrade then leaves BunkerWeb on the version that copy put back. */
export const HOLD_FILE = '/var/lib/morphit-ops/bunkerweb-hold';
/** Written when a move was put back: "<Morphit release> <time> <why>". The same
 *  release does not try again (each try takes the site down for a moment);
 *  the next release does. */
export const TRIED_FILE = '/var/lib/morphit-ops/bunkerweb-16-tried';
/** Morphit's job files, as the 1.5 stack mounts them (under the install). */
export const JOB_FILES = ['jobs-plugin.json', 'mmdb-local.py', 'pro-plugin.json'] as const;
export const JOB_DIR_15 = 'ops/bunkerweb/scheduler';
export const JOB_DIR_16 = 'ops/bunkerweb/scheduler/1.6';
/** The setting that serves Let's Encrypt's check file on BunkerWeb 1.6. */
export const ACME_CONF_KEY = 'CUSTOM_CONF_SERVER_HTTP_morphit_acme';
export const ACME_CONF =
	'location ~ ^/\\.well-known/acme-challenge/[A-Za-z0-9_-]+$ { root /var/tmp/bunkerweb/lets-encrypt; auth_basic off; access_by_lua_block { return } }';
/** BunkerWeb 1.6 jobs that reach a third party whatever the settings. */
export const PHONE_HOME_JOBS = ['mmdb-country', 'mmdb-asn', 'update-check', 'download-pro-plugins'];
/** The nginx each BunkerWeb image runs (src/bw/Dockerfile FROM). */
export const NGINX_OF: Readonly<Record<string, string>> = {
	'1.5.10': '1.26.2',
	'1.6.17': '1.30.6',
	'1.6.18': '1.30.7',
	'1.6.19': '1.30.8',
	'1.6.20': '1.30.9'
};
/** Morphit's API firewall exception (bunkerweb.env.j2) — its rule id. */
const API_RULE_ID = 'id:1990001';
/** Longest the move may take here: the copy, BunkerWeb's first start, the checks. */
export const MOVE_BUDGET_MS = 20 * 60_000;

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const repoRe = (repo: string): RegExp => new RegExp(`(^|/)${esc(repo)}:`);
/** The tag of an image reference ("" when it has none). PURE. */
export const imageTag = (image: string): string =>
	/:([^:/@]+)(@|$)/.exec(image.replace(/^[^/]+:\d+\//, ''))?.[1] ?? '';

/** nginx 1.30.7 or later (the HTTP/2 fixes). PURE. */
export function nginxHasHttp2Fixes(version: string | null): boolean {
	const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
	if (!m) return false;
	const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
	return a > 1 || (a === 1 && (b > 30 || (b === 30 && c >= 7)));
}

// ─── the compose file ───────────────────────────────────────────────────

export interface ComposePlan {
	readonly text: string;
	readonly error: string | null;
}

/** Services of the top-level `services:` block: [name, start, end). PURE. */
function services(lines: readonly string[]): Array<[string, number, number]> {
	const out: Array<[string, number, number]> = [];
	const i = lines.findIndex((l) => /^services:\s*$/.test(l));
	if (i < 0) return out;
	for (let n = i + 1; n < lines.length; n++) {
		if (/^\S/.test(lines[n]!) && !/^#/.test(lines[n]!)) break;
		const m = /^ {2}["']?([A-Za-z0-9_.-]+)["']?:\s*$/.exec(lines[n]!);
		if (!m) continue;
		const r = serviceRange(lines, m[1]!);
		if (r) out.push([m[1]!, r[0], r[1]]);
	}
	return out;
}

/** The first line of the comment lines right above line n (n when none). */
function commentsAbove(lines: readonly string[], n: number, floor: number): number {
	let k = n;
	while (k - 1 > floor && /^\s*#/.test(lines[k - 1]!)) k--;
	return k;
}

/**
 * The compose file for BW_NEW, from Morphit's 1.5.10 or 1.6.19 one: every
 * BunkerWeb image BW_NEW; the scheduler without the Docker socket and the docker
 * group, with Morphit's 1.6 job files; BunkerWeb's instance without the /data
 * volume (a 1.6.19 file has all that already: only its tags change). Everything
 * else byte for byte. `root` is Morphit's install. PURE; idempotent.
 */
export function planCompose16(text: string, root: string): ComposePlan {
	const lines = text.split('\n');
	const fail = (error: string): ComposePlan => ({ text, error });
	type Svc = { name: string; s: number; e: number; imgLine: number; image: string };
	const edges: Svc[] = [];
	const scheds: Svc[] = [];
	const inits: Svc[] = [];
	for (const [name, s, e] of services(lines)) {
		let imgLine = -1;
		let image = '';
		let entrypoint = false;
		for (let n = s + 1; n < e; n++) {
			const m = /^ {4}image:\s*["']?([^"'\s]+)/.exec(lines[n]!);
			if (m && imgLine < 0) {
				imgLine = n;
				image = m[1]!;
			}
			if (/^ {4}entrypoint:/.test(lines[n]!)) entrypoint = true;
		}
		if (imgLine < 0) continue;
		const svc = { name, s, e, imgLine, image };
		if (repoRe(SCHED_REPO).test(image)) (entrypoint ? inits : scheds).push(svc);
		else if (repoRe(EDGE_REPO).test(image)) edges.push(svc);
	}
	if (edges.length !== 1 || scheds.length !== 1)
		return fail(
			`it defines ${edges.length} BunkerWeb and ${scheds.length} scheduler services (one of each expected)`
		);
	for (const x of [...edges, ...scheds, ...inits]) {
		const t = imageTag(x.image);
		if (t !== BW_NEW && !BW_FROM.includes(t))
			return fail(`${x.name} runs ${x.image}, not ${BW_FROM.join(' or ')}`);
	}
	const drop = new Set<number>();
	const edit = new Map<number, string>();
	for (const x of [...edges, ...scheds, ...inits])
		edit.set(x.imgLine, lines[x.imgLine]!.replace(`:${imageTag(x.image)}`, `:${BW_NEW}`));
	const sc = scheds[0]!;
	const jobAlt = JOB_FILES.map(esc).join('|');
	const seen = new Set<string>();
	for (let n = sc.s + 1; n < sc.e; n++) {
		const l = lines[n]!;
		if (/^\s+- ["']?\/(?:var\/)?run\/docker\.sock:/.test(l))
			for (let k = commentsAbove(lines, n, sc.s); k <= n; k++) drop.add(k);
		const m = new RegExp(`^(\\s+- ["']?)(\\S+?)/ops/bunkerweb/scheduler/(${jobAlt}):(.*)$`).exec(l);
		if (m) {
			if (m[2] !== root) return fail(`the scheduler mounts ${m[3]} from ${m[2]}, not ${root}`);
			edit.set(n, `${m[1]}${root}/${JOB_DIR_16}/${m[3]}:${m[4]}`);
			seen.add(m[3]!);
		}
		const m16 = new RegExp(`^\\s+- ["']?\\S+/ops/bunkerweb/scheduler/1\\.6/(${jobAlt}):`).exec(l);
		if (m16) seen.add(m16[1]!);
		if (/^ {4}group_add:\s*$/.test(l)) {
			let k = n + 1;
			while (k < sc.e && /^ {6}- /.test(lines[k]!)) k++;
			for (let j = n; j < k; j++) drop.add(j);
			for (let j = commentsAbove(lines, n, sc.s); j < n; j++)
				if (/docker|socket|group/i.test(lines[j]!)) drop.add(j);
		}
	}
	if (JOB_FILES.some((f) => !seen.has(f)))
		return fail("the scheduler does not mount Morphit's three job files");
	const ed = edges[0]!;
	for (let n = ed.s + 1; n < ed.e; n++)
		if (/^ {6}- ["']?bw-data:\/data["']?\s*$/.test(lines[n]!)) drop.add(n);
	return {
		text: lines
			.map((l, n) => edit.get(n) ?? l)
			.filter((_, n) => !drop.has(n))
			.join('\n'),
		error: null
	};
}

// ─── the settings file ──────────────────────────────────────────────────

/** The v1.24.6 comment above HTTP2=no in Morphit's settings file. */
const HTTP2_OFF_COMMENT = /^# HTTP\/2 off until BunkerWeb ships nginx 1\.30\.7/;
export const HTTP2_ON_COMMENT = [
	'# HTTP/2 on: BunkerWeb 1.6.20 runs nginx 1.30.9, which fixes the two HTTP/2',
	'# security bugs (CVE-2026-123633, CVE-2026-123007) that kept it off since',
	'# v1.24.6. Browsers on a home or phone network still share one address, so',
	'# the HTTP/1.1 connection allowance below stays.'
];

/**
 * The settings file for BunkerWeb 1.6: HTTP/2 on (every HTTP2 line), HTTP/3 off,
 * BUNKERWEB_INSTANCES=bunkerweb, and Morphit's Let's Encrypt location; the rest
 * byte for byte. null with a reason when BUNKERWEB_INSTANCES names something
 * else (a layout this heal does not know). PURE; idempotent.
 */
export function planEnv16(text: string): { text: string; error: string | null } {
	const lines = text.split('\n');
	const out: string[] = [];
	const have = new Map<string, string>();
	for (let i = 0; i < lines.length; i++) {
		let l = lines[i]!;
		const m = /^([A-Za-z0-9_.-]+)=(.*)$/.exec(l);
		const k = m ? m[1]! : null;
		if (k === 'HTTP2' || (k && /^[a-z0-9][a-z0-9.-]*_HTTP2$/.test(k))) l = `${k}=yes`;
		if (k === 'HTTP3' || (k && /^[a-z0-9][a-z0-9.-]*_HTTP3$/.test(k))) l = `${k}=no`;
		if (k === ACME_CONF_KEY && m![2] !== `'${ACME_CONF}'`) continue; // written again below
		if (k === 'BUNKERWEB_INSTANCES' && envFileValue(m![2]!) === '') continue;
		if (k) have.set(k, m![2]!);
		if (HTTP2_OFF_COMMENT.test(l)) {
			// Morphit's own comment: replaced, up to the setting it explains.
			let j = i;
			while (j + 1 < lines.length && /^#/.test(lines[j + 1]!)) j++;
			out.push(...HTTP2_ON_COMMENT);
			i = j;
			continue;
		}
		out.push(l);
	}
	const inst = have.get('BUNKERWEB_INSTANCES');
	if (inst !== undefined && envFileValue(inst) !== 'bunkerweb')
		return { text, error: 'BUNKERWEB_INSTANCES names another instance' };
	const add: string[] = [];
	if (!have.has('HTTP3'))
		add.push(
			'# HTTP/3 off: Morphit publishes TCP 443 only (BunkerWeb 1.6 turns it on by default).',
			'HTTP3=no'
		);
	if (inst === undefined)
		add.push(
			'# BunkerWeb 1.6: the scheduler reaches its instance by name (no Docker socket).',
			'BUNKERWEB_INSTANCES=bunkerweb'
		);
	if (!have.has(ACME_CONF_KEY))
		add.push(
			"# Let's Encrypt's check file, from the folder Morphit's certbot hook writes to",
			'# (BunkerWeb 1.6 serves it only for its own ACME client, which Morphit leaves',
			"# off); BunkerWeb's own checks stay off for it, as in 1.5.",
			`${ACME_CONF_KEY}='${ACME_CONF}'`
		);
	while (out.length > 0 && out[out.length - 1] === '') out.pop();
	if (add.length > 0) out.push('', '# ─── BunkerWeb 1.6 (added by Morphit) ───', ...add);
	return { text: `${out.join('\n')}\n`, error: null };
}

// ─── what is observed ───────────────────────────────────────────────────

export interface SiteState {
	/** https://<domain>/ status ('000' when nothing answered). */
	readonly site: string;
	/** https://www.<domain>/: status and redirect target; null without www. */
	readonly www: string | null;
	/** Let's Encrypt's check file through BunkerWeb, for the domain and www. */
	readonly acme: boolean;
	readonly acmeWww: boolean | null;
	/** 'h2' or 'http/1.1' (TLS ALPN), null when nothing answered. */
	readonly protocol: string | null;
	readonly nginx: string | null;
}

/** A site answer that counts as up (not nothing, not a server error). PURE. */
export const answers = (code: string): boolean => /^[1-4]\d\d$/.test(code);

/** Problems with BunkerWeb's generated settings (variables.env). PURE. */
export function settingsProblems(vars: string, env: ReadonlyMap<string, string>): string[] {
	const v = new Map<string, string>();
	for (const l of vars.split('\n')) {
		const i = l.indexOf('=');
		if (i > 0) v.set(l.slice(0, i), l.slice(i + 1));
	}
	const want = new Map<string, string>([
		['HTTP3', 'no'],
		['HTTP2', 'yes'],
		['AUTO_LETS_ENCRYPT', 'no']
	]);
	for (const s of BUNKERWEB_PRIVACY_SETTINGS) {
		// An operator's own choice in the settings file is theirs (the privacy
		// heal names it); Morphit's value is checked where the file has it.
		const chosen = env.get(s.key);
		if (chosen === undefined || envFileValue(chosen) === s.value) want.set(s.key, s.value);
	}
	const out: string[] = [];
	for (const [k, val] of want)
		if ((v.get(k) ?? '') !== val) out.push(`${k}=${v.get(k) ?? '(unset)'}`);
	return out;
}

/** Job names a BunkerWeb plugin.json lists. PURE. */
export function jobsOf(pluginJson: string | null): string[] {
	try {
		const j = JSON.parse(pluginJson ?? '') as { jobs?: Array<{ name?: unknown }> };
		return (j.jobs ?? []).map((x) => String(x.name ?? ''));
	} catch {
		return [];
	}
}

/** What the 1.6 scheduler's log since its start says. PURE. */
export function schedulerOutcome(log: string): 'loaded' | 'db-failed' | 'pending' {
	if (
		/Database migration failed|No migration file found|Failed to stamp database|Failed to retrieve database|Failed to update the database version/.test(
			log
		)
	)
		return 'db-failed';
	return /Successfully reloaded bunkerweb/.test(log) ? 'loaded' : 'pending';
}

// ─── the runtime (docker, files, probes) ───────────────────────────────

export interface Bw16Runtime {
	containers(): ContainerInfo[] | null;
	dockerInstalled(): boolean;
	/** The named Docker volume a container mounts at /data, or null. */
	dataVolume(container: string): string | null;
	installRoot(): string;
	/** This install's Morphit release ("1.24.9"), or "" when it cannot be read. */
	release(): string;
	buildDir(): string;
	readFile(p: string): Buffer | null;
	/** In place (owner and mode kept); true when read back the same. */
	writeFile(p: string, b: Buffer): boolean;
	exists(p: string): boolean;
	listDir(p: string): string[] | null;
	/** A new private folder for the copy; null when it cannot be made. */
	makeBackupDir(stamp: string): string | null;
	copyInto(src: string, dir: string, name: string): boolean;
	writeText(p: string, text: string): boolean;
	/** Free KB where the copy goes, and the volume's size in KB. */
	freeKb(dir: string): number | null;
	volumeKb(volume: string): number | null;
	imagePresent(image: string): boolean;
	/** The image's repo digests ("repo@sha256:…"); [] when it has none or is absent. */
	repoDigests(image: string): string[];
	pull(image: string): boolean;
	/** env_file paths Compose gives `service` (absolute); null when it cannot say. */
	envFiles(ref: ComposeRef, service: string): string[] | null;
	/** `docker compose config -q` accepts the project as it is on disk. */
	composeValid(ref: ComposeRef): boolean;
	composeStop(ref: ComposeRef, service: string): boolean;
	composeStart(ref: ComposeRef, service: string): boolean;
	composeUp(ref: ComposeRef, services: readonly string[]): boolean;
	composeRm(ref: ComposeRef, services: readonly string[]): boolean;
	/** Tar the volume into dir/bw-data.tar with `image`; true when it holds the database. */
	volumeSave(volume: string, dir: string, image: string): boolean;
	/** Empty the volume and untar dir/bw-data.tar into it with `image`. */
	volumeRestore(volume: string, dir: string, image: string): boolean;
	/** Pro plugins removed with BunkerWeb 1.5.10's own code: how many, or null on failure. */
	removeProPlugins(volume: string, image: string): number | null;
	logsSince(container: string, sinceIso: string): string;
	execCat(container: string, path: string): string | null;
	/** Count of custom config files under /etc/bunkerweb/configs holding `needle`. */
	configFilesWith(container: string, needle: string): number | null;
	nginxVersion(container: string): string | null;
	probe(edge: string, domain: string, www: boolean): Promise<SiteState>;
	now(): number;
	sleep(ms: number): Promise<void>;
}

export interface Bw16Opts {
	runtime?: Bw16Runtime;
	/** When the run hosting this heal must be done (ms since the epoch). */
	deadline?: number;
	/** How long to wait for BW_NEW to load its settings (default 10 min). */
	loadWaitMs?: number;
	pollMs?: number;
}

const stampOf = (ms: number): string =>
	new Date(ms)
		.toISOString()
		.replace(/[-:]/g, '')
		.replace(/\.\d+Z$/, 'Z');

export async function healBunkerweb16(ctx: HealCtx, opts: Bw16Opts = {}): Promise<HealResult> {
	const rt = opts.runtime ?? realRuntime;
	const T = (d: string): string => `BunkerWeb ${BW_NEW}: ${d}`;
	const all = rt.containers();
	if (all === null)
		return rt.dockerInstalled()
			? {
					strategy: 'docker-unavailable',
					verified: false,
					detail: T(
						'Docker is not answering on this server, so BunkerWeb was not checked; on this server check: sudo systemctl status docker'
					)
				}
			: {
					strategy: 'skipped',
					verified: true,
					routine: true,
					detail: T('no Docker on this server.')
				};
	const id = identifyContainers(all, rt.buildDir());
	const edge = id.edge;
	if (edge === null)
		return {
			strategy: 'skipped',
			verified: true,
			routine: true,
			detail: T('no BunkerWeb runs on this server.')
		};
	const ref = composeRefOf(edge);
	const scheds = id.schedulers.filter((s) => {
		const r = composeRefOf(s);
		return r !== null && ref !== null && r.project === ref.project;
	});
	const edgeTag = imageTag(edge.image);
	const schedTag = scheds.length === 1 ? imageTag(scheds[0]!.image) : '';
	if (edgeTag === BW_NEW && (schedTag === BW_NEW || scheds.length === 0))
		return {
			strategy: 'already',
			verified: true,
			routine: true,
			detail: T(`${edge.name} already runs ${BW_NEW}.`)
		};
	const leave = (why: string): HealResult => ({
		strategy: 'left-alone',
		verified: false,
		detail: T(why)
	});
	if (rt.exists(HOLD_FILE))
		return {
			strategy: 'held',
			verified: true,
			detail: T(
				`not moved: BunkerWeb was put back with \`morphit-ops bunkerweb restore\`, so it stays on ${edgeTag || edge.image}${edgeTag === BW_OLD ? ' (HTTP/2 off)' : ''}. To let the next \`morphit-ops upgrade\` move it again, on this server run: sudo rm ${HOLD_FILE}`
			)
		};
	if (!BW_FROM.includes(edgeTag))
		return leave(
			`${edge.name} runs ${edge.image}; Morphit moves BunkerWeb ${BW_FROM.join(' and ')} only, so it was left as it is.`
		);
	/** The version this server runs, which the move starts from. */
	const from = edgeTag;
	/** HTTP/2 is off on 1.5.10 (nginx 1.26.2) and on with 1.6. */
	const http2Off = from === BW_OLD;
	const staysOn = `BunkerWeb stays on ${from}${http2Off ? ' with HTTP/2 off' : ''}`;
	if (ref === null)
		return leave(
			`${edge.name} was not started by Docker Compose, so it was left on ${from} (nginx ${NGINX_OF[from]}${http2Off ? ', HTTP/2 stays off' : ''}).`
		);
	if (scheds.length !== 1 || schedTag !== from)
		return leave(
			`expected one BunkerWeb ${from} scheduler next to ${edge.name}, found ${scheds.map((s) => `${s.name} (${s.image})`).join(', ') || 'none'}; BunkerWeb was left as it is.`
		);
	const sched = scheds[0]!;
	const sref = composeRefOf(sched)!;
	if (sref.files.join(',') !== ref.files.join(','))
		return leave('BunkerWeb and its scheduler come from different compose files; left as it is.');
	const volume = rt.dataVolume(sched.name);
	if (!volume)
		return leave(
			"its scheduler keeps no Docker volume at /data (not Morphit's layout); left as it is."
		);
	const root = rt.installRoot();
	const missing = JOB_FILES.filter((f) => !rt.exists(join(root, JOB_DIR_16, f)));
	if (missing.length > 0)
		return leave(
			`Morphit's 1.6 job files are missing under ${join(root, JOB_DIR_16)}; left as it is.`
		);
	const composeFile = [...ref.files].reverse().find((f) => {
		const t = rt.readFile(f)?.toString('utf8');
		return t !== undefined && serviceRange(t.split('\n'), sref.service) !== null;
	});
	const composeOrig = composeFile ? rt.readFile(composeFile) : null;
	if (!composeFile || !composeOrig)
		return leave(`the compose file that defines ${sref.service} could not be read; left as it is.`);
	if (ref.files.length !== 1)
		return leave(
			`BunkerWeb's stack uses several compose files (${ref.files.join(', ')}); Morphit moves the one-file layout it installs, so it was left as it is.`
		);
	const ef = rt.envFiles(ref, sref.service);
	const efEdge = rt.envFiles(ref, ref.service);
	if (ef === null || ef.length !== 1 || efEdge === null || efEdge.join(',') !== ef.join(','))
		return leave(
			'could not tell the one settings file BunkerWeb and its scheduler both read; left as it is.'
		);
	const envFile = ef[0]!;
	const envOrig = rt.readFile(envFile);
	if (!envOrig) return leave(`its settings file ${envFile} could not be read; left as it is.`);
	const env = envFileEntries(envOrig.toString('utf8'));
	const names = envFileValue(env.get('SERVER_NAME') ?? '')
		.split(/\s+/)
		.filter(Boolean);
	const domain = names[0] ?? '';
	if (!domain) return leave('its settings file names no site (SERVER_NAME); left as it is.');
	const www = names.includes(`www.${domain}`);
	const cplan = planCompose16(composeOrig.toString('utf8'), root);
	if (cplan.error)
		return leave(`its compose file is not shaped as Morphit's (${cplan.error}); left as it is.`);
	const eplan = planEnv16(envOrig.toString('utf8'));
	if (eplan.error) return leave(`its settings file: ${eplan.error}; left as it is.`);
	const release = rt.release();
	const tried = (rt.readFile(TRIED_FILE)?.toString('utf8') ?? '').trim();
	if (release !== '' && tried.split(' ')[0] === release)
		return leave(
			`the move to ${BW_NEW} was tried with this Morphit release and put back (${tried.split(' ').slice(1).join(' ')}), so it is not tried again until the next release; ${staysOn}. To try again now, on this server run: sudo rm ${TRIED_FILE} && sudo morphit-ops upgrade --heals`
		);
	const deadline = opts.deadline ?? rt.now() + 45 * 60_000;
	if (deadline - rt.now() < MOVE_BUDGET_MS)
		return {
			strategy: 'deferred',
			verified: false,
			detail: T(
				`not moved in this run (it needs a longer run than this one has left); the next \`morphit-ops upgrade\` moves it. ${staysOn} meanwhile.`
			)
		};
	// Before: what the site answers now (the move must not change it).
	const before = await rt.probe(edge.name, domain, www);
	if (!answers(before.site))
		return leave(
			`the site does not answer properly right now (${before.site}), so BunkerWeb was not moved; the next \`morphit-ops upgrade\` tries again.`
		);
	// The download first: nothing changes when it fails.
	const edgeNew = `${EDGE_REPO}:${BW_NEW}`;
	const schedNew = `${SCHED_REPO}:${BW_NEW}`;
	const schedOld = sched.image;
	{
		const stop = ctx.spinner(`Downloading BunkerWeb ${BW_NEW}…`);
		let ok = false;
		try {
			ok = [edgeNew, schedNew].every((i) => rt.imagePresent(i) || rt.pull(i));
		} finally {
			stop();
		}
		if (!ok)
			return leave(
				`BunkerWeb ${BW_NEW} could not be downloaded from Docker Hub, so nothing was changed; ${staysOn} and the next \`morphit-ops upgrade\` tries again.`
			);
		const wrong = [edgeNew, schedNew].filter((i) => {
			const repo = i.slice(0, i.lastIndexOf(':'));
			return !rt.repoDigests(i).includes(`${repo}@${IMAGE_DIGESTS[i]}`);
		});
		if (wrong.length > 0)
			return leave(
				`the BunkerWeb ${BW_NEW} image Docker Hub gave this server (${wrong.join(', ')}) is not the one Morphit checked (${wrong.map((i) => IMAGE_DIGESTS[i]).join(', ')}), so nothing was changed; ${staysOn}. On this server, to see what it got: sudo docker image inspect --format '{{json .RepoDigests}}' ${wrong.join(' ')}`
			);
	}
	// The copy.
	const need = rt.volumeKb(volume);
	const free = rt.freeKb(BACKUP_ROOT);
	if (need === null || free === null || free < need * 3)
		return leave(
			`not enough free disk in ${BACKUP_ROOT} for a copy of BunkerWeb's data (${need ?? '?'} KB, three times that is kept free), so it was not moved.`
		);
	const bk = rt.makeBackupDir(`bunkerweb-${from}-${stampOf(rt.now())}`);
	if (
		bk === null ||
		!rt.copyInto(composeFile, bk, 'compose.yml') ||
		!rt.copyInto(envFile, bk, 'settings.env') ||
		!rt.writeText(
			join(bk, 'stack.json'),
			`${JSON.stringify({ project: ref.project, workDir: ref.workDir, files: ref.files, envFiles: ref.envFiles, edge: ref.service, scheduler: sref.service, volume, composeFile, envFile, image: schedOld, domain } satisfies CopyLayout, null, 1)}\n`
		)
	)
		return leave(`could not keep a copy of its files in ${BACKUP_ROOT}, so it was not moved.`);
	const stop1 = ctx.spinner("Keeping a full copy of BunkerWeb's data (the site stays up)…");
	let saved = false;
	try {
		saved = rt.composeStop(ref, sref.service) && rt.volumeSave(volume, bk, schedOld);
	} finally {
		stop1();
	}
	if (!saved) {
		rt.composeStart(ref, sref.service);
		return leave(
			`the copy of BunkerWeb's data failed, so it was not moved (its scheduler runs again).`
		);
	}
	const layout: CopyLayout = {
		project: ref.project,
		workDir: ref.workDir,
		files: ref.files,
		envFiles: ref.envFiles,
		edge: ref.service,
		scheduler: sref.service,
		volume,
		composeFile,
		envFile,
		image: schedOld,
		domain
	};
	const fallBack = async (why: string): Promise<HealResult> => {
		const back = await restoreFromCopy(rt, ctx, layout, bk, opts.pollMs);
		rt.writeText(TRIED_FILE, `${release || '?'} ${new Date(rt.now()).toISOString()} ${why}\n`);
		return back
			? {
					strategy: 'fallback-restored',
					verified: false,
					detail: T(
						`${why}, so BunkerWeb ${from} was put back from the copy and serves the site again${http2Off ? ' (HTTP/2 stays off)' : ''}. Nothing is lost. The copy and the new scheduler's log: ${bk}. Please send that log to the Morphit maintainers.`
					)
				}
			: {
					strategy: 'fallback-failed',
					verified: false,
					detail: T(
						`${why}, and putting BunkerWeb ${from} back did not finish. Everything is in ${bk} (bw-data.tar, compose.yml, settings.env). On this server run: sudo ${composeCommand(ref, ['up', '-d', '--no-deps', sref.service, ref.service])} and if the site still does not answer, send the output of: sudo docker ps -a`
					)
				};
	};
	// 1.5 downloaded Pro preview plugins without a licence; the move from 1.5.10
	// removed them, and Morphit's 1.6 job lists never download them again.
	const removed = from === BW_OLD ? rt.removeProPlugins(volume, schedOld) : 0;
	if (removed === null) return fallBack('the unused Pro preview plugins could not be removed');
	const cBuf = Buffer.from(cplan.text, 'utf8');
	const eBuf = Buffer.from(eplan.text, 'utf8');
	if (!rt.writeFile(composeFile, cBuf) || !rt.writeFile(envFile, eBuf))
		return fallBack('its compose or settings file could not be written');
	if (!rt.composeValid(ref)) return fallBack('Docker Compose did not accept the edited files');
	// The move: both recreated on BW_NEW; the scheduler moves its database.
	const since = new Date(rt.now() - 2_000).toISOString();
	const stop2 = ctx.spinner(
		`Starting BunkerWeb ${BW_NEW} (the site is unreachable until it has loaded its settings)…`
	);
	let outcome: 'loaded' | 'db-failed' | 'pending' = 'pending';
	let log = '';
	let schedNow: ContainerInfo | undefined;
	let edgeNow: ContainerInfo | undefined;
	try {
		const started = rt.now();
		if (!rt.composeUp(ref, [sref.service, ref.service])) outcome = 'db-failed';
		const until = started + (opts.loadWaitMs ?? 10 * 60_000);
		while (outcome === 'pending' && rt.now() < until) {
			const list = rt.containers() ?? [];
			schedNow = list.find((x) => composeRefOf(x)?.service === sref.service);
			edgeNow = list.find((x) => composeRefOf(x)?.service === ref.service);
			log = schedNow ? rt.logsSince(schedNow.name, since) : '';
			outcome = schedulerOutcome(log);
			if (outcome !== 'pending') break;
			// A scheduler that stopped (and stays stopped) loads nothing.
			if ((!schedNow || !schedNow.running) && rt.now() - started > 60_000) break;
			await rt.sleep(opts.pollMs ?? 5_000);
		}
	} finally {
		stop2();
	}
	rt.writeText(
		join(bk, `scheduler-${BW_NEW}.log`),
		log.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<address>')
	);
	if (outcome !== 'loaded')
		return fallBack(
			outcome === 'db-failed'
				? `BunkerWeb ${BW_NEW} could not move its database`
				: `BunkerWeb ${BW_NEW} did not load its settings`
		);
	// The checks.
	const problems: string[] = [];
	if (
		!edgeNow ||
		!schedNow ||
		imageTag(edgeNow.image) !== BW_NEW ||
		imageTag(schedNow.image) !== BW_NEW
	)
		problems.push(`BunkerWeb does not run ${BW_NEW}`);
	const e = edgeNow?.name ?? edge.name;
	const s = schedNow?.name ?? sched.name;
	let after: SiteState | null = null;
	for (let i = 0; i < 24; i++) {
		after = await rt.probe(e, domain, www);
		if (answers(after.site)) break;
		await rt.sleep(opts.pollMs ?? 5_000);
	}
	const a = after!;
	if (!nginxHasHttp2Fixes(a.nginx)) problems.push(`it runs nginx ${a.nginx ?? 'unknown'}`);
	if (a.site !== before.site) problems.push(`the site answers ${a.site} (before: ${before.site})`);
	if (www && a.www !== before.www) problems.push(`www answers ${a.www} (before: ${before.www})`);
	// Judged against before the move: a check that already failed is not its doing.
	if (before.acme && !a.acme)
		problems.push("Let's Encrypt's check file is not served (certificate renewals would fail)");
	if (www && before.acmeWww && !a.acmeWww)
		problems.push("Let's Encrypt's check file is not served for www");
	if (a.protocol !== 'h2') problems.push(`browsers get ${a.protocol ?? 'nothing'}, not HTTP/2`);
	const vars = rt.execCat(e, '/etc/nginx/variables.env');
	const sp = vars === null ? ['unreadable'] : settingsProblems(vars, env);
	if (sp.length > 0) problems.push(`BunkerWeb runs with ${sp.join(', ')}`);
	const lists = [
		...jobsOf(rt.execCat(s, '/usr/share/bunkerweb/core/jobs/plugin.json')),
		...jobsOf(rt.execCat(s, '/usr/share/bunkerweb/core/pro/plugin.json'))
	];
	const phoned = PHONE_HOME_JOBS.filter((j) =>
		new RegExp(`Executing job '?${esc(j)}'? `).test(log)
	);
	if (
		!lists.includes('mmdb-local') ||
		lists.some((j) => PHONE_HOME_JOBS.includes(j)) ||
		phoned.length > 0
	)
		problems.push(
			phoned.length > 0
				? `its scheduler ran ${phoned.join(', ')}`
				: "its scheduler does not run Morphit's job lists"
		);
	const rules = rt.configFilesWith(e, API_RULE_ID);
	if (rules !== 1) problems.push(`Morphit's API firewall exception is there ${rules ?? '?'} times`);
	if (problems.length > 0) return fallBack(`after the move: ${problems.join('; ')}`);
	return {
		strategy: 'applied',
		verified: true,
		detail: T(
			`BunkerWeb now runs ${BW_NEW} (was ${from}) with nginx ${a.nginx}, ${http2Off ? 'which fixes the HTTP/2 security bugs, so HTTP/2 is on again' : `which fixes the nginx security bugs ${NGINX_OF[from]} has`}. Checked after the move: the site, ${www ? 'www, ' : ''}Let's Encrypt's check file, HTTP/2, the privacy settings and that its scheduler downloads nothing.${removed > 0 ? ` Removed ${removed} unused Pro preview plugin(s) that BunkerWeb 1.5 had downloaded.` : ''} A full copy of the old one stays in ${bk} (to go back: sudo morphit-ops bunkerweb restore).`
		)
	};
}

/** Where everything was, as the move wrote it next to its copy (stack.json). */
export interface CopyLayout {
	readonly project: string;
	readonly workDir: string;
	readonly files: readonly string[];
	readonly envFiles: readonly string[];
	/** Compose services: BunkerWeb's instance and its scheduler. */
	readonly edge: string;
	readonly scheduler: string;
	readonly volume: string;
	readonly composeFile: string;
	readonly envFile: string;
	/** The scheduler image the copy was made from (runs the restore; its tag is
	 *  the version the copy holds). */
	readonly image: string;
	readonly domain: string;
}

/** The stack.env an owner-run trial script wrote (KEY=value, printf %q) → the
 *  same shape as stack.json; values that needed quoting are refused. The
 *  scheduler image is SCHED_IMAGE when the file names it (the 1.6.19 → 1.6.20
 *  trial), else the version the copy's folder names. PURE. */
export function layoutFromStackEnv(text: string | null, version: string = BW_OLD): string | null {
	if (text === null) return null;
	const v = new Map<string, string>();
	for (const l of text.split('\n')) {
		const m = /^([A-Z_]+)=([A-Za-z0-9_./:@+-]*)$/.exec(l.trim());
		if (m) v.set(m[1]!, m[2]!);
	}
	if (!v.get('COMPOSE')) return null;
	return JSON.stringify({
		project: v.get('PROJECT') ?? '',
		workDir: v.get('WDIR') ?? '',
		files: [v.get('COMPOSE')],
		envFiles: [],
		edge: v.get('SVC_EDGE') ?? '',
		scheduler: v.get('SVC_SCHED') ?? '',
		volume: v.get('VOL') ?? '',
		composeFile: v.get('COMPOSE'),
		envFile: v.get('ENVF') ?? '',
		image: v.get('SCHED_IMAGE') || `${SCHED_REPO}:${version}`,
		domain: v.get('DOMAIN') ?? ''
	});
}

/** A stack.json text → CopyLayout, or null. PURE. */
export function parseLayout(text: string | null): CopyLayout | null {
	try {
		const j = JSON.parse(text ?? '') as Record<string, unknown>;
		const str = (k: string): string => (typeof j[k] === 'string' ? (j[k] as string) : '');
		const list = (k: string): string[] =>
			Array.isArray(j[k])
				? (j[k] as unknown[]).filter((x): x is string => typeof x === 'string')
				: [];
		const l: CopyLayout = {
			project: str('project'),
			workDir: str('workDir'),
			files: list('files'),
			envFiles: list('envFiles'),
			edge: str('edge'),
			scheduler: str('scheduler'),
			volume: str('volume'),
			composeFile: str('composeFile'),
			envFile: str('envFile'),
			image: str('image'),
			domain: str('domain')
		};
		return l.project &&
			l.edge &&
			l.scheduler &&
			l.volume &&
			l.composeFile &&
			l.envFile &&
			l.image &&
			l.files.length > 0
			? l
			: null;
	} catch {
		return null;
	}
}

/**
 * Put BunkerWeb back as the copy in `dir` holds it: both containers removed,
 * the data volume emptied and filled from bw-data.tar, the compose and settings
 * files written back, both started; true once its scheduler loaded the old
 * settings into it and the site answers.
 */
export async function restoreFromCopy(
	rt: Bw16Runtime,
	ctx: HealCtx,
	l: CopyLayout,
	dir: string,
	pollMs = 5_000
): Promise<boolean> {
	const ref: ComposeRef = {
		project: l.project,
		service: l.edge,
		files: l.files,
		envFiles: l.envFiles,
		workDir: l.workDir
	};
	const compose = rt.readFile(join(dir, 'compose.yml'));
	const settings = rt.readFile(join(dir, 'settings.env'));
	if (!compose || !settings || !rt.exists(join(dir, 'bw-data.tar'))) return false;
	const version = imageTag(l.image);
	const stop = ctx.spinner(`Putting BunkerWeb ${version} back from the copy…`);
	try {
		if (!rt.imagePresent(l.image) && !rt.pull(l.image)) return false;
		rt.composeRm(ref, [l.scheduler, l.edge]);
		if (!rt.volumeRestore(l.volume, dir, l.image)) return false;
		if (!rt.writeFile(l.composeFile, compose) || !rt.writeFile(l.envFile, settings)) return false;
		const since = new Date(rt.now() - 2_000).toISOString();
		if (!rt.composeUp(ref, [l.scheduler, l.edge])) return false;
		const until = rt.now() + 5 * 60_000;
		while (rt.now() < until) {
			const list = rt.containers() ?? [];
			const e = list.find((x) => x.running && composeRefOf(x)?.service === l.edge);
			const s = list.find((x) => x.running && composeRefOf(x)?.service === l.scheduler);
			const log = s ? rt.logsSince(s.name, since) : '';
			if (
				e &&
				imageTag(e.image) === version &&
				/Successfully (?:sent API request to \S+\/reload|reloaded bunkerweb)/.test(log)
			) {
				const p = await rt.probe(e.name, l.domain, false);
				if (answers(p.site)) return true;
			}
			await rt.sleep(pollMs);
		}
		return false;
	} finally {
		stop();
	}
}

const COPY_NAME = new RegExp(`^bunkerweb-(${BW_FROM.map(esc).join('|')})-(\\d{8}T\\d{6}Z)$`);

/** The copies the moves kept, newest first (by the time in their name, whatever
 *  version they hold). */
export function copiesKept(rt: Pick<Bw16Runtime, 'listDir'>): string[] {
	return (rt.listDir(BACKUP_ROOT) ?? [])
		.map((n) => ({ n, m: COPY_NAME.exec(n) }))
		.filter((x): x is { n: string; m: RegExpExecArray } => x.m !== null)
		.sort((a, b) => (a.m[2]! < b.m[2]! ? 1 : a.m[2]! > b.m[2]! ? -1 : 0))
		.map((x) => join(BACKUP_ROOT, x.n));
}

/** `morphit-ops bunkerweb restore`: BunkerWeb back as the newest copy holds it
 *  (1.5.10 or 1.6.19), and held there. */
export async function restoreBunkerwebCopy(
	ctx: HealCtx,
	opts: { runtime?: Bw16Runtime; pollMs?: number } = {}
): Promise<HealResult> {
	const rt = opts.runtime ?? realRuntime;
	const dir = copiesKept(rt)[0];
	if (!dir)
		return {
			strategy: 'nothing',
			verified: false,
			detail: `No copy of BunkerWeb was found in ${BACKUP_ROOT} (each move to ${BW_NEW} keeps one there).`
		};
	const version = COPY_NAME.exec(dir.slice(BACKUP_ROOT.length + 1))![1]!;
	const l =
		parseLayout(rt.readFile(join(dir, 'stack.json'))?.toString('utf8') ?? null) ??
		parseLayout(
			layoutFromStackEnv(rt.readFile(join(dir, 'stack.env'))?.toString('utf8') ?? null, version)
		);
	if (!l || imageTag(l.image) !== version)
		return {
			strategy: 'unreadable',
			verified: false,
			detail: l
				? `The copy in ${dir} is named for BunkerWeb ${version} but was made from ${l.image}, so nothing was changed.`
				: `The copy in ${dir} does not say where BunkerWeb's files were (no readable stack.json), so nothing was changed.`
		};
	const ok = await restoreFromCopy(rt, ctx, l, dir, opts.pollMs);
	const held = ok && rt.writeText(HOLD_FILE, `${new Date(rt.now()).toISOString()} ${dir}\n`);
	return ok
		? {
				strategy: 'restored',
				verified: true,
				detail:
					`BunkerWeb ${version} runs again from the copy in ${dir}, and the site answers${version === BW_OLD ? `. HTTP/2 is off on it (nginx ${NGINX_OF[BW_OLD]})` : ''}.` +
					(held
						? ` \`morphit-ops upgrade\` leaves it on ${version} from now on; to let it move to ${BW_NEW} again, on this server run: sudo rm ${HOLD_FILE}`
						: ` The next \`morphit-ops upgrade\` moves it to ${BW_NEW} again.`)
			}
		: {
				strategy: 'failed',
				verified: false,
				detail: `Putting BunkerWeb ${version} back from ${dir} did not finish. On this server run: sudo docker ps -a — and send its output to the Morphit maintainers.`
			};
}

/** The real entry `morphit-ops upgrade` calls. */
export function heal(ctx: HealCtx, opts: Bw16Opts = {}): Promise<HealResult> {
	return healBunkerweb16(ctx, opts);
}

// ─── the real runtime ───────────────────────────────────────────────────

const sh = (
	cmd: string,
	args: readonly string[],
	timeout = 30_000,
	input?: string
): { ok: boolean; out: string; err: string } => {
	try {
		const r = spawnSync(cmd, args as string[], {
			encoding: 'utf8',
			timeout,
			maxBuffer: 64 * 1024 * 1024,
			...(input !== undefined ? { input } : {})
		});
		return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
	} catch {
		return { ok: false, out: '', err: '' };
	}
};

/** `docker inspect` of every container (running or not). */
function inspectAll(): ContainerInfo[] | null {
	const ps = sh('docker', ['ps', '-a', '--format', '{{.Names}}']);
	if (!ps.ok) return null;
	const names = ps.out
		.split('\n')
		.map((s) => s.trim())
		.filter(Boolean);
	if (names.length === 0) return [];
	const r = sh('docker', ['inspect', ...names]);
	return r.ok ? parseDockerInspect(r.out) : null;
}

/** One request to BunkerWeb on this server, the name kept (Host and SNI). */
function localRequest(
	scheme: 'http' | 'https',
	host: string,
	path: string
): Promise<{ code: string; location: string; body: string }> {
	return new Promise((resolve) => {
		const done = (code: string, location = '', body = ''): void =>
			resolve({ code, location, body });
		const opts = {
			host: '127.0.0.1',
			port: scheme === 'https' ? 443 : 80,
			path,
			method: 'GET',
			headers: { Host: host },
			timeout: 15_000,
			...(scheme === 'https' ? { servername: host, rejectUnauthorized: false } : {})
		};
		const req = (scheme === 'https' ? httpsRequest : httpRequest)(opts, (res) => {
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (d: string) => {
				if (body.length < 4096) body += d;
			});
			res.on('end', () =>
				done(String(res.statusCode ?? 0), String(res.headers.location ?? ''), body)
			);
		});
		req.on('timeout', () => req.destroy());
		req.on('error', () => done('000'));
		req.end();
	});
}

function alpn(host: string): Promise<string | null> {
	return new Promise((resolve) => {
		const s = tlsConnect({
			host: '127.0.0.1',
			port: 443,
			servername: host,
			ALPNProtocols: ['h2', 'http/1.1'],
			rejectUnauthorized: false,
			timeout: 15_000
		});
		s.on('secureConnect', () => {
			const p = s.alpnProtocol;
			s.end();
			resolve(typeof p === 'string' ? p : 'http/1.1');
		});
		s.on('timeout', () => s.destroy());
		s.on('error', () => resolve(null));
	});
}

async function acmeThrough(edge: string, host: string): Promise<boolean> {
	const token = `morphit-probe-${randomBytes(12).toString('hex')}`;
	const body = `probe-${token}`;
	const put = sh(
		'docker',
		['exec', '-i', edge, 'sh', '-c', 'mkdir -p "$1" && cat > "$1/$2"', '_', EDGE_ACME_DIR, token],
		30_000,
		body
	);
	if (!put.ok) return false;
	try {
		// Followed as Let's Encrypt follows it: up to 10 redirects, to http or
		// https (that certificate not checked), each answered by this server.
		// Morphit's www rule sends www's check to the domain's https.
		let url = new URL(`http://${host}/.well-known/acme-challenge/${token}`);
		for (let hop = 0; hop <= 10; hop++) {
			const r = await localRequest(
				url.protocol === 'https:' ? 'https' : 'http',
				url.hostname,
				`${url.pathname}${url.search}`
			);
			if (/^30[1278]$/.test(r.code) && r.location) {
				url = new URL(r.location, url);
				if (!/^https?:$/.test(url.protocol)) return false;
				continue;
			}
			return r.code === '200' && r.body === body;
		}
		return false;
	} finally {
		sh('docker', ['exec', edge, 'rm', '-f', `${EDGE_ACME_DIR}/${token}`]);
	}
}

const rmChildren = (dir: string): string =>
	`cd ${dir} && ls -A | while read -r f; do rm -rf -- "${dir}/$f"; done; [ -z "$(ls -A ${dir})" ]`;

export const REMOVE_PRO_PY = `import sys
sys.path[:0]=["/usr/share/bunkerweb/deps/python","/usr/share/bunkerweb/utils","/usr/share/bunkerweb/db"]
from logging import getLogger
from Database import Database
db=Database(getLogger("morphit"),"sqlite:////var/lib/bunkerweb/db.sqlite3")
from sqlalchemy import text
with db.sql_engine.connect() as c:
    n=c.execute(text("select count(*) from bw_plugins where type=:t"),{"t":"pro"}).scalar()
err=db.update_external_plugins([],_type="pro",delete_missing=True) if n else ""
print(n if not err else "error: "+err)`;

export const realRuntime: Bw16Runtime = {
	containers: inspectAll,
	dataVolume: (c) => {
		const r = sh('docker', [
			'inspect',
			'-f',
			'{{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "/data")}}{{.Name}}{{end}}{{end}}',
			c
		]);
		return r.ok && r.out.trim() !== '' ? r.out.trim() : null;
	},
	dockerInstalled: () => {
		try {
			const r = spawnSync('docker', ['--version'], { stdio: 'ignore', timeout: 10_000 });
			return (r.error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT';
		} catch {
			return true;
		}
	},
	installRoot: () => {
		const m = /^(.*)\/apps\/ops-cli\/(?:dist|src)\//.exec(process.argv[1] ?? '');
		const env = (process.env.MORPHIT_INSTALL_DIR ?? '').trim();
		return env || (m && m[1] && existsSync(join(m[1], 'ops')) ? m[1] : '/opt/morphit');
	},
	release: () => {
		try {
			const v = (
				JSON.parse(readFileSync(join(realRuntime.installRoot(), 'package.json'), 'utf8')) as {
					version?: unknown;
				}
			).version;
			return typeof v === 'string' ? v : '';
		} catch {
			return '';
		}
	},
	buildDir: () => join(realRuntime.installRoot(), 'apps', 'web', 'build'),
	readFile: (p) => {
		try {
			return readFileSync(p);
		} catch {
			return null;
		}
	},
	writeFile: (p, b) => {
		try {
			writeFileSync(p, b);
			return readFileSync(p).equals(b);
		} catch {
			return false;
		}
	},
	exists: (p) => existsSync(p),
	listDir: (p) => {
		try {
			return readdirSync(p);
		} catch {
			return null;
		}
	},
	makeBackupDir: (name) => {
		try {
			mkdirSync(BACKUP_ROOT, { recursive: true, mode: 0o700 });
			const d = join(BACKUP_ROOT, name);
			mkdirSync(d, { mode: 0o700 });
			chmodSync(d, 0o700);
			return d;
		} catch {
			return null;
		}
	},
	copyInto: (src, dir, name) => {
		try {
			copyFileSync(src, join(dir, name));
			chmodSync(join(dir, name), statSync(src).mode & 0o777);
			return readFileSync(join(dir, name)).equals(readFileSync(src));
		} catch {
			return false;
		}
	},
	writeText: (p, text) => {
		try {
			mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
			writeFileSync(p, text, { mode: 0o600 });
			return true;
		} catch {
			return false;
		}
	},
	freeKb: (dir) => {
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const s = statfsSync(dir);
			return Math.floor((s.bavail * s.bsize) / 1024);
		} catch {
			return null;
		}
	},
	volumeKb: (v) => {
		const mp = sh('docker', ['volume', 'inspect', '-f', '{{.Mountpoint}}', v]);
		if (!mp.ok) return null;
		const du = sh('du', ['-sk', mp.out.trim()], 120_000);
		const n = Number(du.out.split(/\s/)[0]);
		return du.ok && Number.isFinite(n) ? n : null;
	},
	imagePresent: (i) => sh('docker', ['image', 'inspect', i]).ok,
	repoDigests: (i) => {
		const r = sh('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', i]);
		try {
			const j = JSON.parse(r.out.trim()) as unknown;
			return r.ok && Array.isArray(j) ? j.filter((x): x is string => typeof x === 'string') : [];
		} catch {
			return [];
		}
	},
	pull: (i) => sh('docker', ['pull', '-q', i], 15 * 60_000).ok,
	envFiles: (ref, service) => {
		const r = sh(
			'docker',
			composeArgs(ref, ['config', '--format', 'json', '--no-env-resolution']),
			60_000
		);
		const svc = r.ok ? parseComposeModel(r.out)?.get(service) : undefined;
		return svc?.envFiles ? [...svc.envFiles] : null;
	},
	composeValid: (ref) => sh('docker', composeArgs(ref, ['config', '-q']), 60_000).ok,
	composeStop: (ref, s) => sh('docker', composeArgs(ref, ['stop', s]), 120_000).ok,
	composeStart: (ref, s) => sh('docker', composeArgs(ref, ['start', s]), 120_000).ok,
	composeUp: (ref, ss) =>
		sh('docker', composeArgs(ref, ['up', '-d', '--no-deps', ...ss]), 600_000).ok,
	composeRm: (ref, ss) => sh('docker', composeArgs(ref, ['rm', '-sf', ...ss]), 180_000).ok,
	volumeSave: (v, dir, image) =>
		sh(
			'docker',
			[
				'run',
				'--rm',
				'--user',
				'0',
				'--entrypoint',
				'sh',
				'-v',
				`${v}:/data:ro`,
				'-v',
				`${dir}:/out`,
				image,
				'-c',
				'cd /data && tar -cpf /out/bw-data.tar .'
			],
			30 * 60_000
		).ok &&
		sh('tar', ['-tf', join(dir, 'bw-data.tar')], 120_000)
			.out.split('\n')
			.includes('./lib/db.sqlite3'),
	volumeRestore: (v, dir, image) =>
		sh(
			'docker',
			[
				'run',
				'--rm',
				'--user',
				'0',
				'--entrypoint',
				'sh',
				'-v',
				`${v}:/data`,
				'-v',
				`${dir}:/in:ro`,
				image,
				'-c',
				`${rmChildren('/data')} && tar -xpf /in/bw-data.tar -C /data`
			],
			30 * 60_000
		).ok,
	removeProPlugins: (v, image) => {
		const r = sh(
			'docker',
			['run', '--rm', '--entrypoint', 'python3', '-v', `${v}:/data`, image, '-c', REMOVE_PRO_PY],
			300_000
		);
		const n = Number((r.out.trim().split('\n').pop() ?? '').trim());
		if (!r.ok || !Number.isInteger(n)) return null;
		if (n > 0) {
			const c = sh(
				'docker',
				[
					'run',
					'--rm',
					'--user',
					'0',
					'--entrypoint',
					'sh',
					'-v',
					`${v}:/data`,
					image,
					'-c',
					`[ ! -d /data/pro/plugins ] || { ${rmChildren('/data/pro/plugins')}; }`
				],
				120_000
			);
			if (!c.ok) return null;
		}
		return n;
	},
	logsSince: (c, since) => {
		const r = sh('docker', ['logs', '--since', since, c], 30_000);
		return `${r.out}${r.err}`;
	},
	execCat: (c, p) => {
		const r = sh('docker', ['exec', c, 'cat', p]);
		return r.ok ? r.out : null;
	},
	configFilesWith: (c, needle) => {
		const r = sh('docker', [
			'exec',
			c,
			'sh',
			'-c',
			`grep -rlF -- '${needle}' /etc/bunkerweb/configs 2>/dev/null | wc -l`
		]);
		const n = Number(r.out.trim());
		return r.ok && Number.isInteger(n) ? n : null;
	},
	nginxVersion: (c) => {
		const r = sh('docker', ['exec', c, 'nginx', '-v']);
		return /nginx\/(\d+\.\d+\.\d+)/.exec(`${r.out}${r.err}`)?.[1] ?? null;
	},
	probe: async (edge, domain, www) => {
		const site = await localRequest('https', domain, '/');
		const w = www ? await localRequest('https', `www.${domain}`, '/') : null;
		return {
			site: site.code,
			www: w ? `${w.code} ${w.location}` : null,
			acme: await acmeThrough(edge, domain),
			acmeWww: www ? await acmeThrough(edge, `www.${domain}`) : null,
			protocol: await alpn(domain),
			nginx: realRuntime.nginxVersion(edge)
		};
	},
	now: () => Date.now(),
	sleep: (ms) => new Promise((r) => setTimeout(r, ms))
};
