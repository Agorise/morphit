#!/usr/bin/env node
/**
 * Put the Matrix bot's two native add-ons in place, each checked against a
 * pinned SHA-256, and prove better-sqlite3 loads.
 *
 * Every Morphit install path runs `npm ci --ignore-scripts`, so no dependency's
 * install script runs. Two packages need one to work at all, and only the
 * Matrix bot (and its smokes) loads them — matrix-bot-sdk loads both when it is
 * imported:
 *   - @matrix-org/matrix-sdk-crypto-nodejs: its script downloads a binary from
 *     GitHub and checks nothing;
 *   - better-sqlite3: since 13.x the npm package itself carries its prebuilt
 *     (prebuilds/linux-<cpu>.node, N-API, so one file works on every Node
 *     22+). Nothing is downloaded for it: the file is checked against its pin
 *     (npm already checked the whole package against the lockfile), a build/
 *     copy that would be loaded first is removed, and it is loaded once.
 * The crypto add-on is downloaded and refused when its SHA-256 is not the one
 * pinned below for that package version and CPU. The pins are the ones
 * roles/morphit/tasks/clone_and_build.yml uses on Ansible installs.
 *
 *   node scripts/fetch-matrix-bot-natives.mjs [repo-root] [--verify-only]
 *
 * --verify-only downloads nothing (a zero-clearnet box): it only says whether
 * both add-ons are in place and match their pins (better-sqlite3 needs no
 * download, so it is handled the same either way).
 *
 * Exit 0: both add-ons are in place and match their pins (downloaded, or
 * already there), and better-sqlite3 loads. Exit 1: a version or CPU with no
 * pin, a failed download, bytes that do not match, or a better-sqlite3 that
 * does not load — nothing unverified is left in place.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';

export const PINS = {
	crypto: {
		version: '0.1.0-beta.6',
		sha256: {
			x64: 'f9b8ca0350a2085d189e06b19ffada5689ef843a394705e473a1106893d9f483',
			arm64: 'c1c166690787b12a6bd97070871e8c729082b7d3d3038e15d100612df15e2881'
		}
	},
	sqlite: {
		version: '13.2.0',
		/** prebuilds/linux-<cpu>.node inside the npm package. */
		prebuiltSha256: {
			x64: '1a03a2916dd210925f8a074d460f0f7a2a28b1aeed2a1c3e2bf1a3b0322276cf',
			arm64: 'bfa8c1f220b9430cb99c1197d5772e255aad3c90847572a202b29872ce1bcb4e'
		}
	}
};

const args = process.argv.slice(2);
const verifyOnly = args.includes('--verify-only');
const root = args.find((a) => !a.startsWith('--')) ?? process.cwd();
const say = (m) => console.log(m);
const fail = (m) => {
	console.error(`✗ Matrix bot native add-ons: ${m}`);
	process.exit(1);
};
const sha = (b) => createHash('sha256').update(b).digest('hex');
const version = (dir) => {
	try {
		return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
	} catch {
		return null;
	}
};
/** Seconds to wait before each retry. GitHub's release downloads answer 5xx
 *  for a while now and then (a 504 failed CI on 2026-11-08): a server error,
 *  a 429 or a dropped connection is tried again; any other answer is final.
 *  Every byte is still checked against its pin, so a retry cannot install
 *  anything else. */
export const RETRY_WAITS_S = [5, 15, 30, 60];

async function download(url) {
	if (verifyOnly)
		fail(`not in place, and --verify-only downloads nothing (${url.replace(/^.*\//, '')})`);
	for (let attempt = 0; ; attempt++) {
		const ctrl = new AbortController();
		const t = setTimeout(() => ctrl.abort(), 180_000);
		let problem;
		try {
			const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
			if (res.ok) return Buffer.from(await res.arrayBuffer());
			if (res.status < 500 && res.status !== 429) fail(`HTTP ${res.status} from ${url}`);
			problem = `HTTP ${res.status}`;
		} catch (e) {
			problem = e?.message ?? String(e);
		} finally {
			clearTimeout(t);
		}
		const wait = RETRY_WAITS_S[attempt];
		if (wait === undefined)
			fail(`download failed from ${url} (${problem}; tried ${attempt + 1} times)`);
		say(`  ${problem} from ${url.replace(/^.*\//, '')}; trying again in ${wait} s`);
		await new Promise((r) => setTimeout(r, wait * 1000));
	}
}
function place(file, bytes) {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.part`;
	writeFileSync(tmp, bytes, { mode: 0o755 });
	renameSync(tmp, file);
}

/** As root: the uid/gid of the Matrix bot's user, else nobody's. */
function unprivileged() {
	if (process.getuid?.() !== 0) return {};
	for (const user of ['morphit-matrix-bot', 'nobody']) {
		const u = spawnSync('id', ['-u', user], { encoding: 'utf8' });
		const g = spawnSync('id', ['-g', user], { encoding: 'utf8' });
		const uid = Number.parseInt(u.stdout, 10);
		const gid = Number.parseInt(g.stdout, 10);
		if (u.status === 0 && g.status === 0 && uid > 0 && gid > 0) return { uid, gid };
	}
	fail('neither the morphit-matrix-bot user nor nobody exists to load better-sqlite3 as');
}

if (process.platform !== 'linux') fail(`no pins for ${process.platform}`);
let libc = 'gnu';
try {
	if (!process.report.getReport().header.glibcVersionRuntime) libc = 'musl';
} catch {
	/* assume glibc */
}
if (libc !== 'gnu') fail('no pins for musl systems');
const arch = process.arch;
if (!PINS.crypto.sha256[arch]) fail(`no pins for CPU ${arch}`);

// ── the matrix crypto add-on ──
{
	const dir = join(root, 'node_modules', '@matrix-org', 'matrix-sdk-crypto-nodejs');
	const v = version(dir);
	if (v !== PINS.crypto.version)
		fail(
			`matrix-sdk-crypto-nodejs is ${v ?? 'not installed'}; pinned ${PINS.crypto.version} — update the pins`
		);
	const want = PINS.crypto.sha256[arch];
	const file = join(dir, `matrix-sdk-crypto.linux-${arch}-gnu.node`);
	if (existsSync(file) && sha(readFileSync(file)) === want) {
		say(`✓ matrix crypto add-on ${v} (${arch}) in place and matches its pin`);
	} else {
		if (!verifyOnly) say(`Downloading the matrix crypto add-on ${v} (${arch})…`);
		const bytes = await download(
			`https://github.com/matrix-org/matrix-rust-sdk/releases/download/matrix-sdk-crypto-nodejs-v${v}/matrix-sdk-crypto.linux-${arch}-gnu.node`
		);
		if (sha(bytes) !== want)
			fail(`the matrix crypto add-on has SHA-256 ${sha(bytes)}, pinned ${want}; not installed`);
		place(file, bytes);
		say(`✓ matrix crypto add-on ${v} (${arch}) installed and matches its pin`);
	}
}

// ── better-sqlite3 ──
{
	const dir = join(root, 'node_modules', 'better-sqlite3');
	const v = version(dir);
	if (v !== PINS.sqlite.version)
		fail(
			`better-sqlite3 is ${v ?? 'not installed'}; pinned ${PINS.sqlite.version} — update the pins`
		);
	const want = PINS.sqlite.prebuiltSha256[arch];
	const file = join(dir, 'prebuilds', `linux-${arch}.node`);
	if (!existsSync(file)) fail(`better-sqlite3 ${v} has no prebuilt for linux-${arch}`);
	const got = sha(readFileSync(file));
	if (got !== want) fail(`better-sqlite3's prebuilt has SHA-256 ${got}, pinned ${want}; not used`);
	// better-sqlite3 loads build/Debug or build/Release before prebuilds/: a
	// copy there (an older release's download, or a hand `npm rebuild`) would
	// be used instead of the checked file.
	const build = join(dir, 'build');
	if (existsSync(build)) {
		rmSync(build, { recursive: true, force: true });
		say(`  removed ${build} (it would have been loaded instead of the checked prebuilt)`);
	}
	// Loading runs the package's own code: as root (an install or an upgrade),
	// it runs as the bot's user, or nobody before that user exists — never as
	// root, as no dependency code runs as root here.
	const load = spawnSync(
		process.execPath,
		[
			'-e',
			"const D = require(process.argv[1]); const d = new D(':memory:'); if (d.prepare('select 1 as x').get().x !== 1) process.exit(3); d.close();",
			resolve(dir)
		],
		{ encoding: 'utf8', timeout: 60_000, cwd: '/', ...unprivileged() }
	);
	if (load.status !== 0)
		fail(
			`better-sqlite3 ${v} did not load on this Node ${process.version}: ${
				(load.stderr || '').split('\n').find((l) => /Error/.test(l)) ??
				load.error?.message ??
				`exit ${load.status}`
			}`
		);
	say(`✓ better-sqlite3 ${v} (${arch}) matches its pin and loads`);
}
