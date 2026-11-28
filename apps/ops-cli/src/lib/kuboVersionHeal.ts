/**
 * The Kubo (IPFS) binary of an installed node.
 *
 * WHY A HEAL. Kubo is installed once, by the ipfs role or morphit-ipfs-setup.sh,
 * at the version pinned then; `morphit-ops upgrade` does not re-run either, so
 * a changed pin reached only new installs and every running node kept the Kubo
 * it was installed with. v1.24.9 moves the pin to Kubo v0.43.1 (security and
 * crash fixes): this heal brings an installed /usr/local/bin/ipfs to it.
 *
 * HOW. The tarball comes from the offline bundle (vendor/kubo) when the upgrade
 * brought one, else from dist.ipfs.tech or Kubo's GitHub release — directly,
 * else through this server's Tor (a zero-clearnet server: through Tor only).
 * It is kept only when its SHA-512 is the one this release names, and the
 * binary inside must report the version. The old binary is kept next to it,
 * the new one renamed over it (nothing half-written).
 *
 * VERIFY, THEN FALL BACK. A running ipfs is restarted and must come back with
 * its API reporting the new version (asked on the API, so it is the daemon
 * that runs, not the file on disk), and still be running a few seconds later.
 * If not, the old binary is put back and ipfs restarted on it, and the result
 * says whether it is running again. A service that was not running is not
 * started. A newer Kubo than the pin (an operator's own) is left alone.
 *
 * WHERE. In the after-restart unit (lib/afterRestartHeal.ts), after the Tor
 * bridges heal: a download through Tor can take minutes, more than the
 * self-heal child's 300 s, and on a zero-clearnet server Tor must work first.
 * KUBO_HEAL_MAX_MS is part of that unit's time limit.
 *
 * Proven before the pin moved (2026-11-27): a repo made and seeded by v0.42.0
 * with Morphit's hidden-only or clearnet settings starts under v0.43.1 with
 * --migrate=false and --migrate=true, keeps the release pinned, serves it from
 * the gateway, passes morphit-ipfs-privacy.sh check-*, and opens no outbound
 * connection; `ipfs add` gives the same CIDs as v0.42.0.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	copyFileSync,
	createReadStream,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync
} from 'node:fs';
import { join } from 'node:path';
import type { HealCtx, HealResult } from './healTypes.ts';
import { isHiddenOnlyNode } from './hiddenOnly.ts';
import { runAsync } from './spinRun.ts';
import { torSocksFromEnv } from './torOnlyOsHeal.ts';

/** The Kubo this release runs. The SHA-512s are Kubo's own .sha512 files for
 *  these tarballs (checked against the downloaded files). Keep in step with
 *  ops/ansible/roles/ipfs/defaults/main.yml, group_vars/all.yml,
 *  ops/ipfs/morphit-ipfs-setup.sh, scripts/build-offline-bundle.sh and
 *  release.yml (ipfs-selfseed-smoke checks they agree). */
export const KUBO_RUNTIME: {
	readonly version: string;
	readonly sha512: Readonly<Record<'amd64' | 'arm64', string>>;
} = {
	version: 'v0.43.1',
	sha512: {
		amd64:
			'ff53b2428794fc8cca39505d28c15b4cceaef4b90a09284f291f611fcdc8c06399690575fc89cbd4d85ef71f3652581296c6f2e710386f887c8edf36b6e89d71',
		arm64:
			'70f082584651ef78fb5b07448be53bb0adf141aadcb7eea15ffa59bd9ca78fed46781c2cf5915b3528c591052f97486067fedb0a7a1415abd5bfd44942921501'
	}
};

/** The tarball's file name. PURE. */
export function kuboTarballName(version: string, arch: 'amd64' | 'arm64'): string {
	return `kubo_${version}_linux-${arch}.tar.gz`;
}

/** Where the tarball can be downloaded, in the order tried. PURE. */
export function kuboTarballUrls(version: string, arch: 'amd64' | 'arm64'): string[] {
	const name = kuboTarballName(version, arch);
	return [
		`https://dist.ipfs.tech/kubo/${version}/${name}`,
		`https://github.com/ipfs/kubo/releases/download/${version}/${name}`
	];
}

/** -1 / 0 / 1 for two `vX.Y.Z` (or `X.Y.Z`) strings. PURE. */
export function compareKuboVersions(a: string, b: string): number {
	const pa = a
		.replace(/^v/, '')
		.split('.')
		.map((n) => Number.parseInt(n, 10) || 0);
	const pb = b
		.replace(/^v/, '')
		.split('.')
		.map((n) => Number.parseInt(n, 10) || 0);
	for (let i = 0; i < 3; i++) {
		if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
	}
	return 0;
}

/** One download try (about 40 MB): directly, and through Tor (slower). A
 *  transfer that stalls (under 1 KB/s for a minute) ends sooner. */
export const KUBO_DIRECT_MS = 5 * 60_000;
export const KUBO_TOR_MS = 12 * 60_000;
/** The longest the heal can take: two direct and two Tor tries (a clearnet
 *  server; a zero-clearnet one tries Tor only), the unpack, the restart onto
 *  the new Kubo and, failing that, the restart onto the old one. */
export const KUBO_HEAL_MAX_MS = 2 * KUBO_DIRECT_MS + 2 * KUBO_TOR_MS + 5 * 60_000 + 2 * 5 * 60_000;

const IPFS_REPO = '/var/lib/ipfs/.ipfs';

export interface KuboVersionDeps {
	readonly installDir: string;
	/** The installed binary (default /usr/local/bin/ipfs). */
	readonly bin?: string;
	/** `<binary> version --number` as `vX.Y.Z`, or null when it does not run. */
	readonly versionOf?: (bin: string) => string | null;
	readonly runtime?: typeof KUBO_RUNTIME;
	/** Where a download is unpacked (default /var/lib/morphit/kubo-runtime). */
	readonly workDir?: string;
	/** `process.arch`. */
	readonly arch?: string;
	readonly hiddenOnly?: () => boolean;
	/** Download `url` to `dest`, directly or through Tor; true when it came. */
	readonly download?: (url: string, dest: string, viaTor: boolean) => Promise<boolean>;
	/** SHA-512 (hex) of a file, or null. */
	readonly sha512Of?: (file: string) => Promise<string | null>;
	/** Unpack a .tar.gz into a folder; true when it worked. */
	readonly unpack?: (tarball: string, dir: string) => Promise<boolean>;
	/** ipfs.service is active. */
	readonly isActive?: () => boolean;
	/** Restart ipfs.service; true when systemctl accepted it. */
	readonly restart?: () => boolean;
	/** The RUNNING daemon's version from its API (`vX.Y.Z`), or null. */
	readonly daemonVersion?: () => string | null;
	readonly sleep?: (ms: number) => Promise<void>;
	/** How many times, and how often, to ask the restarted daemon (default 40 × 1.5 s). */
	readonly tries?: number;
	readonly waitMs?: number;
}

const realSha512 = (file: string): Promise<string | null> =>
	new Promise((resolve) => {
		const h = createHash('sha512');
		const s = createReadStream(file);
		s.on('error', () => resolve(null));
		s.on('data', (d) => h.update(d));
		s.on('end', () => resolve(h.digest('hex')));
	});

const realDownload = async (url: string, dest: string, viaTor: boolean): Promise<boolean> => {
	const limit = viaTor ? KUBO_TOR_MS : KUBO_DIRECT_MS;
	const r = await runAsync(
		'curl',
		[
			'-fsSL',
			'--connect-timeout',
			'60',
			'--speed-limit',
			'1024',
			'--speed-time',
			'60',
			'--max-time',
			String(Math.floor(limit / 1000) - 15),
			...(viaTor ? ['--noproxy', '', '--socks5-hostname', torSocksFromEnv()] : []),
			'-o',
			dest,
			url
		],
		{ timeoutMs: limit }
	);
	return r.status === 0 && existsSync(dest);
};

const realUnpack = async (tarball: string, dir: string): Promise<boolean> =>
	(
		await runAsync('tar', ['-xzf', tarball, '-C', dir, '--no-same-owner'], {
			timeoutMs: 5 * 60_000
		})
	).status === 0;

const realVersionOf = (bin: string): string | null => {
	const r = spawnSync(bin, ['version', '--number'], { encoding: 'utf8', timeout: 20_000 });
	const v = (r.stdout ?? '').trim();
	return r.status === 0 && /^\d+\.\d+\.\d+$/.test(v) ? `v${v}` : null;
};

/** The running daemon's version, asked on the API address it wrote into the
 *  repo when it started. */
const realDaemonVersion = (): string | null => {
	let api = '';
	try {
		api = readFileSync(join(IPFS_REPO, 'api'), 'utf8').trim();
	} catch {
		return null;
	}
	const m = /^\/ip4\/(127\.\d+\.\d+\.\d+)\/tcp\/(\d{1,5})$/.exec(api);
	if (!m) return null;
	const r = spawnSync(
		'curl',
		[
			'-fsS',
			'--noproxy',
			'*',
			'--max-time',
			'5',
			'-X',
			'POST',
			`http://${m[1]}:${m[2]}/api/v0/version`
		],
		{ encoding: 'utf8', timeout: 15_000 }
	);
	try {
		const v = (JSON.parse(r.stdout ?? '') as { Version?: unknown }).Version;
		return typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v) ? `v${v}` : null;
	} catch {
		return null;
	}
};

const kuboArch = (arch: string): 'amd64' | 'arm64' | null =>
	arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null;

export async function healKuboVersion(ctx: HealCtx, deps: KuboVersionDeps): Promise<HealResult> {
	const bin = deps.bin ?? '/usr/local/bin/ipfs';
	const versionOf = deps.versionOf ?? realVersionOf;
	const runtime = deps.runtime ?? KUBO_RUNTIME;
	if (!existsSync(bin))
		return { strategy: 'not-installed', verified: true, routine: true, detail: '' };
	const have = versionOf(bin);
	if (have !== null && compareKuboVersions(have, runtime.version) >= 0)
		return { strategy: 'already', verified: true, routine: true, detail: '' };
	const arch = kuboArch(deps.arch ?? process.arch);
	if (arch === null)
		return {
			strategy: 'unsupported-arch',
			verified: true,
			detail: `IPFS (Kubo): ${bin} is ${have ?? 'unknown'}; Morphit updates Kubo only on x64 and arm64 servers. Install Kubo ${runtime.version} yourself to get its fixes.`
		};
	const pin = runtime.sha512[arch];
	const name = kuboTarballName(runtime.version, arch);
	const work = deps.workDir ?? '/var/lib/morphit/kubo-runtime';
	const tarball = join(work, name);
	const cleanup = () => rmSync(work, { recursive: true, force: true });
	try {
		rmSync(work, { recursive: true, force: true });
		mkdirSync(work, { recursive: true, mode: 0o700 });
	} catch {
		/* the copy or download below fails and says so */
	}

	// 1. The tarball: from the bundle, else downloaded.
	let from = '';
	const bundled = join(deps.installDir, 'vendor', 'kubo', name);
	if (existsSync(bundled)) {
		try {
			copyFileSync(bundled, tarball);
			from = 'the bundle';
		} catch {
			/* fall through to a download */
		}
	}
	if (from === '') {
		const download = deps.download ?? realDownload;
		const hidden = (deps.hiddenOnly ?? isHiddenOnlyNode)();
		outer: for (const viaTor of hidden ? [true] : [false, true]) {
			for (const url of kuboTarballUrls(runtime.version, arch)) {
				const host = new URL(url).host;
				const stop = ctx.spinner(
					`Downloading IPFS (Kubo) ${runtime.version} from ${host}${viaTor ? ' through Tor' : ''} (${have ?? 'unknown'} → ${runtime.version})…`
				);
				let came = false;
				try {
					rmSync(tarball, { force: true });
					came = await download(url, tarball, viaTor);
				} finally {
					stop();
				}
				if (came) {
					from = `${host}${viaTor ? ' through Tor' : ''}`;
					break outer;
				}
			}
		}
		if (from === '') {
			cleanup();
			return {
				strategy: 'download-failed',
				verified: false,
				detail: `IPFS (Kubo): ${bin} is ${have ?? 'unknown'}, older than Kubo ${runtime.version} this release runs, and Kubo could not be downloaded${hidden ? ' through Tor' : ', directly or through Tor'}, so it stays as it is for now (release hosting keeps running); the next upgrade tries again (on this server: sudo morphit-ops upgrade --heals).`
			};
		}
	}

	// 2. Checked against the release's SHA-512, unpacked, and the binary inside
	//    reports the version.
	const sum = await (deps.sha512Of ?? realSha512)(tarball);
	if (sum === null || sum !== pin) {
		cleanup();
		return {
			strategy: 'checksum-mismatch',
			verified: false,
			detail: `IPFS (Kubo): the Kubo ${runtime.version} from ${from} is not the file this release names (its SHA-512 differs), so it was thrown away and ${bin} stays ${have ?? 'unknown'}; the next upgrade tries again.`
		};
	}
	let stop = ctx.spinner(`Unpacking IPFS (Kubo) ${runtime.version}…`);
	let unpacked = false;
	try {
		unpacked = await (deps.unpack ?? realUnpack)(tarball, work);
	} finally {
		stop();
	}
	const fresh = join(work, 'kubo', 'ipfs');
	const got = unpacked ? versionOf(fresh) : null;
	if (got !== runtime.version) {
		cleanup();
		return {
			strategy: 'unpack-failed',
			verified: false,
			detail: `IPFS (Kubo): Kubo ${runtime.version} was downloaded and checked, but ${unpacked ? `the binary inside reports ${got ?? 'nothing'}` : 'it could not be unpacked'}, so ${bin} stays ${have ?? 'unknown'}.`
		};
	}

	// 3. In place: the old binary kept beside it, the new one renamed over it.
	const isActive =
		deps.isActive ?? (() => spawnSync('systemctl', ['is-active', '--quiet', 'ipfs']).status === 0);
	const restart =
		deps.restart ??
		(() => spawnSync('systemctl', ['restart', 'ipfs'], { timeout: 90_000 }).status === 0);
	const daemonVersion = deps.daemonVersion ?? realDaemonVersion;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const tries = deps.tries ?? 40;
	const waitMs = deps.waitMs ?? 1500;
	const wasRunning = isActive();
	const prev = `${bin}.morphit-prev`;
	stop = ctx.spinner(`Updating IPFS (Kubo) ${have ?? '(unknown)'} → ${runtime.version}…`);
	try {
		rmSync(prev, { force: true });
		copyFileSync(bin, prev);
		const tmp = `${bin}.new`;
		rmSync(tmp, { force: true });
		copyFileSync(fresh, tmp);
		chmodSync(tmp, 0o755);
		renameSync(tmp, bin);
	} catch (e) {
		cleanup();
		return {
			strategy: 'failed',
			verified: false,
			detail: `IPFS (Kubo): could not put ${runtime.version} in place (${e instanceof Error ? e.message : String(e)}); ${bin} is still ${have ?? 'unknown'}. On this server: sudo morphit-ops upgrade --heals`
		};
	} finally {
		stop();
	}
	cleanup();
	if (versionOf(bin) !== runtime.version) {
		putBack(bin, prev);
		rmSync(prev, { force: true });
		return {
			strategy: 'failed',
			verified: false,
			detail: `IPFS (Kubo): ${bin} did not report ${runtime.version} after the update, so the previous binary was put back.`
		};
	}
	const how = from === 'the bundle' ? 'from the bundle' : `from ${from}, its SHA-512 checked`;
	if (!wasRunning) {
		rmSync(prev, { force: true });
		return {
			strategy: 'updated',
			verified: true,
			detail: `IPFS (Kubo): ${bin} updated ${have ?? '(unknown)'} → ${runtime.version} (${how}); the ipfs service was not running and was left stopped.`
		};
	}

	// 4. The running daemon: restarted, and seen running the new version.
	const cameBack = async (want: string): Promise<boolean> => {
		for (let i = 0; i < tries; i++) {
			if (isActive() && daemonVersion() === want) {
				// Still running a moment later (not starting and failing).
				await sleep(waitMs * 2);
				if (isActive() && daemonVersion() === want) return true;
			}
			await sleep(waitMs);
		}
		return false;
	};
	stop = ctx.spinner(`Restarting IPFS on Kubo ${runtime.version} and waiting for it to answer…`);
	let up = false;
	try {
		up = restart() && (await cameBack(runtime.version));
	} finally {
		stop();
	}
	if (up) {
		rmSync(prev, { force: true });
		return {
			strategy: 'updated',
			verified: true,
			detail: `IPFS (Kubo): updated ${have ?? '(unknown)'} → ${runtime.version} (${how}); the ipfs service restarted on it and answers.`
		};
	}

	// Fall back: the previous binary, and the service back up on it.
	putBack(bin, prev);
	stop = ctx.spinner('IPFS did not come back on the new Kubo; putting the previous one back…');
	let upAgain = false;
	try {
		upAgain = restart() && have !== null && (await cameBack(have));
	} finally {
		stop();
	}
	if (versionOf(bin) === have) rmSync(prev, { force: true });
	return {
		strategy: upAgain ? 'rolled-back' : 'down-after-rollback',
		verified: false,
		detail: upAgain
			? `IPFS (Kubo): the ipfs service did not come back on Kubo ${runtime.version}, so ${have} was put back and it is running again (the marketplace is unaffected). On this server: sudo journalctl -u ipfs -n 50 --no-pager`
			: `IPFS (Kubo): the ipfs service is not running after putting the previous Kubo back. Release hosting is paused; the marketplace is unaffected. On this server: sudo systemctl status ipfs`
	};
}

function putBack(bin: string, prev: string): void {
	try {
		const tmp = `${bin}.new`;
		rmSync(tmp, { force: true });
		copyFileSync(prev, tmp);
		chmodSync(tmp, 0o755);
		renameSync(tmp, bin);
	} catch {
		/* the restart that follows reports how ipfs is */
	}
}

/** The after-restart unit's entry point. */
export function heal(ctx: HealCtx, installDir: string): Promise<HealResult> {
	return healKuboVersion(ctx, { installDir });
}
