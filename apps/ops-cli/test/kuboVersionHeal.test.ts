/**
 * The Kubo binary of an installed node (v1.24.9): an installed Kubo older than
 * the release's is updated from the bundle or a download kept only when its
 * SHA-512 is the release's (a real .tar.gz here, unpacked for real); a running
 * ipfs must come back answering on the new version, else the old binary is put
 * back. The "ipfs" binaries are small scripts that print a version; the daemon
 * is a stand-in that, once restarted, reports the version of the binary on disk
 * (or none, for a Kubo that will not start).
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	KUBO_RUNTIME,
	compareKuboVersions,
	healKuboVersion,
	kuboTarballName,
	kuboTarballUrls
} from '../src/lib/kuboVersionHeal.ts';

const WANT = 'v0.43.1';
const ctx = { info: () => {}, warn: () => {}, spinner: () => () => {} };
const fakeIpfs = (p: string, v: string) => {
	mkdirSync(join(p, '..'), { recursive: true });
	writeFileSync(p, `#!/bin/sh\n[ "$1 $2" = "version --number" ] && echo ${v.replace(/^v/, '')}\n`, {
		mode: 0o755
	});
};
const reports = (bin: string): string | null => {
	try {
		const v = execFileSync(bin, ['version', '--number'], { encoding: 'utf8' }).trim();
		return /^\d+\.\d+\.\d+$/.test(v) ? `v${v}` : null;
	} catch {
		return null;
	}
};

/** A real kubo_<v>_linux-amd64.tar.gz whose kubo/ipfs prints `inside`. */
function tarball(inside = WANT): { file: string; sha: string } {
	const d = mkdtempSync(join(tmpdir(), 'kubotar-'));
	fakeIpfs(join(d, 'kubo', 'ipfs'), inside);
	writeFileSync(join(d, 'kubo', 'LICENSE'), 'MIT');
	const file = join(d, kuboTarballName(WANT, 'amd64'));
	execFileSync('tar', ['-czf', file, '-C', d, 'kubo']);
	return { file, sha: createHash('sha512').update(readFileSync(file)).digest('hex') };
}

function box(installed: string | null, opts: { bundle?: string } = {}) {
	const d = mkdtempSync(join(tmpdir(), 'kuboheal-'));
	const bin = join(d, 'usr', 'local', 'bin', 'ipfs');
	if (installed) fakeIpfs(bin, installed);
	const installDir = join(d, 'install');
	if (opts.bundle) {
		mkdirSync(join(installDir, 'vendor', 'kubo'), { recursive: true });
		copyFileSync(opts.bundle, join(installDir, 'vendor', 'kubo', kuboTarballName(WANT, 'amd64')));
	}
	return { d, bin, installDir, workDir: join(d, 'work') };
}

/** A stand-in ipfs.service: once (re)started it runs whatever binary is on
 *  disk; `brokenOn` is a version that exits at once. */
function service(bin: string, running: boolean, brokenOn?: string) {
	const s = { running, restarts: 0, runs: null as string | null };
	if (running) s.runs = reports(bin);
	return {
		s,
		isActive: () => s.running,
		restart: () => {
			s.restarts++;
			const v = reports(bin);
			s.runs = v === brokenOn ? null : v;
			s.running = s.runs !== null;
			return true;
		},
		daemonVersion: () => (s.running ? s.runs : null)
	};
}

const pinOf = (sha: string) => ({ version: WANT, sha512: { amd64: sha, arm64: 'f'.repeat(128) } });
const quick = { sleep: async () => {}, tries: 3, waitMs: 1, arch: 'x64' };

describe('Kubo pin and URLs', () => {
	it('names v0.43.1 and both tarballs', () => {
		expect(KUBO_RUNTIME.version).toBe(WANT);
		expect(KUBO_RUNTIME.sha512.amd64).toMatch(/^[0-9a-f]{128}$/);
		expect(KUBO_RUNTIME.sha512.arm64).toMatch(/^[0-9a-f]{128}$/);
		expect(kuboTarballUrls(WANT, 'amd64')).toEqual([
			'https://dist.ipfs.tech/kubo/v0.43.1/kubo_v0.43.1_linux-amd64.tar.gz',
			'https://github.com/ipfs/kubo/releases/download/v0.43.1/kubo_v0.43.1_linux-amd64.tar.gz'
		]);
	});
	it('compares versions numerically', () => {
		expect(compareKuboVersions('v0.42.0', 'v0.43.1')).toBe(-1);
		expect(compareKuboVersions('0.43.1', 'v0.43.1')).toBe(0);
		expect(compareKuboVersions('v0.100.0', 'v0.43.1')).toBe(1);
	});
});

describe('healKuboVersion', () => {
	it('no Kubo installed: nothing to do', async () => {
		const b = box(null);
		const r = await healKuboVersion(ctx, { installDir: b.installDir, bin: b.bin, ...quick });
		expect(r.strategy).toBe('not-installed');
		expect(r.routine).toBe(true);
	});

	it('the pinned Kubo or a newer one (an operator’s own) is left alone, nothing downloaded', async () => {
		for (const v of [WANT, 'v0.44.0']) {
			const b = box(v);
			let downloads = 0;
			const r = await healKuboVersion(ctx, {
				installDir: b.installDir,
				bin: b.bin,
				...quick,
				download: async () => (downloads++, false)
			});
			expect(r.strategy).toBe('already');
			expect(downloads).toBe(0);
			expect(reports(b.bin)).toBe(v);
		}
	});

	it('a running v0.42.0 is updated from a download checked against its SHA-512, and the restarted daemon answers on it', async () => {
		const t = tarball();
		const b = box('v0.42.0');
		const svc = service(b.bin, true);
		const urls: string[] = [];
		const r = await healKuboVersion(ctx, {
			installDir: b.installDir,
			bin: b.bin,
			workDir: b.workDir,
			runtime: pinOf(t.sha),
			hiddenOnly: () => false,
			download: async (url, dest, viaTor) => {
				urls.push(`${viaTor ? 'tor ' : ''}${url}`);
				copyFileSync(t.file, dest);
				return true;
			},
			...svc,
			...quick
		});
		expect(r).toMatchObject({ strategy: 'updated', verified: true });
		expect(r.detail).toMatch(
			/v0\.42\.0 → v0\.43\.1 \(from dist\.ipfs\.tech, its SHA-512 checked\); the ipfs service restarted on it and answers/
		);
		expect(urls).toEqual([kuboTarballUrls(WANT, 'amd64')[0]]);
		expect(reports(b.bin)).toBe(WANT);
		expect(svc.s.runs).toBe(WANT);
		expect(existsSync(`${b.bin}.morphit-prev`)).toBe(false);
		expect(existsSync(b.workDir)).toBe(false);
	});

	it('the bundle’s Kubo is used without downloading', async () => {
		const t = tarball();
		const b = box('v0.42.0', { bundle: t.file });
		let downloads = 0;
		const svc = service(b.bin, true);
		const r = await healKuboVersion(ctx, {
			installDir: b.installDir,
			bin: b.bin,
			workDir: b.workDir,
			runtime: pinOf(t.sha),
			download: async () => (downloads++, false),
			...svc,
			...quick
		});
		expect(r.strategy).toBe('updated');
		expect(r.detail).toMatch(/from the bundle/);
		expect(downloads).toBe(0);
		expect(reports(b.bin)).toBe(WANT);
	});

	it('clearnet: dist.ipfs.tech, then GitHub, then both through Tor; a zero-clearnet server only through Tor', async () => {
		const t = tarball();
		for (const [hidden, expected] of [
			[
				false,
				['direct dist.ipfs.tech', 'direct github.com', 'tor dist.ipfs.tech', 'tor github.com']
			],
			[true, ['tor dist.ipfs.tech', 'tor github.com']]
		] as const) {
			const b = box('v0.42.0');
			const tried: string[] = [];
			const r = await healKuboVersion(ctx, {
				installDir: b.installDir,
				bin: b.bin,
				workDir: b.workDir,
				runtime: pinOf(t.sha),
				hiddenOnly: () => hidden,
				download: async (url, dest, viaTor) => {
					tried.push(`${viaTor ? 'tor' : 'direct'} ${new URL(url).host}`);
					if (tried.length < expected.length) return false;
					copyFileSync(t.file, dest);
					return true;
				},
				...service(b.bin, true),
				...quick
			});
			expect(tried).toEqual(expected);
			expect(r.strategy).toBe('updated');
			expect(r.detail).toMatch(/github\.com through Tor/);
		}
	});

	it('nothing downloads: the old Kubo stays, calmly', async () => {
		const b = box('v0.42.0');
		const r = await healKuboVersion(ctx, {
			installDir: b.installDir,
			bin: b.bin,
			workDir: b.workDir,
			hiddenOnly: () => true,
			download: async () => false,
			...service(b.bin, true),
			...quick
		});
		expect(r).toMatchObject({ strategy: 'download-failed', verified: false });
		expect(r.detail).toMatch(/release hosting keeps running/);
		expect(reports(b.bin)).toBe('v0.42.0');
	});

	it('a download whose SHA-512 is not the release’s is thrown away', async () => {
		const t = tarball();
		const b = box('v0.42.0');
		const svc = service(b.bin, true);
		const r = await healKuboVersion(ctx, {
			installDir: b.installDir,
			bin: b.bin,
			workDir: b.workDir,
			runtime: pinOf('0'.repeat(128)),
			hiddenOnly: () => false,
			download: async (_u, dest) => (copyFileSync(t.file, dest), true),
			...svc,
			...quick
		});
		expect(r.strategy).toBe('checksum-mismatch');
		expect(reports(b.bin)).toBe('v0.42.0');
		expect(svc.s.restarts).toBe(0);
		expect(existsSync(b.workDir)).toBe(false);
	});

	it('a checked tarball whose binary reports another version is not put in place', async () => {
		const t = tarball('v0.41.0');
		const b = box('v0.42.0');
		const r = await healKuboVersion(ctx, {
			installDir: b.installDir,
			bin: b.bin,
			workDir: b.workDir,
			runtime: pinOf(t.sha),
			hiddenOnly: () => false,
			download: async (_u, dest) => (copyFileSync(t.file, dest), true),
			...service(b.bin, true),
			...quick
		});
		expect(r.strategy).toBe('unpack-failed');
		expect(reports(b.bin)).toBe('v0.42.0');
	});

	it('the daemon does not come back on the new Kubo: the previous binary is put back and running again', async () => {
		const t = tarball();
		const b = box('v0.42.0');
		const svc = service(b.bin, true, WANT);
		const r = await healKuboVersion(ctx, {
			installDir: b.installDir,
			bin: b.bin,
			workDir: b.workDir,
			runtime: pinOf(t.sha),
			hiddenOnly: () => false,
			download: async (_u, dest) => (copyFileSync(t.file, dest), true),
			...svc,
			...quick
		});
		expect(r).toMatchObject({ strategy: 'rolled-back', verified: false });
		expect(r.detail).toMatch(/v0\.42\.0 was put back and it is running again/);
		expect(reports(b.bin)).toBe('v0.42.0');
		expect(svc.s.runs).toBe('v0.42.0');
		expect(svc.s.restarts).toBe(2);
		expect(existsSync(`${b.bin}.morphit-prev`)).toBe(false);
	});

	it('a daemon that answers once and then stops is not taken as running', async () => {
		const t = tarball();
		const b = box('v0.42.0');
		const svc = service(b.bin, true);
		let asked = 0;
		const r = await healKuboVersion(ctx, {
			installDir: b.installDir,
			bin: b.bin,
			workDir: b.workDir,
			runtime: pinOf(t.sha),
			hiddenOnly: () => false,
			download: async (_u, dest) => (copyFileSync(t.file, dest), true),
			isActive: svc.isActive,
			restart: svc.restart,
			// The new Kubo answers once, then has exited; the old one keeps running.
			daemonVersion: () => {
				const v = svc.daemonVersion();
				if (v === WANT && asked++ > 0) return null;
				return v;
			},
			...quick
		});
		expect(r.strategy).toBe('rolled-back');
		expect(reports(b.bin)).toBe('v0.42.0');
	});

	it('a stopped ipfs is updated but not started', async () => {
		const t = tarball();
		const b = box('v0.42.0');
		const svc = service(b.bin, false);
		const r = await healKuboVersion(ctx, {
			installDir: b.installDir,
			bin: b.bin,
			workDir: b.workDir,
			runtime: pinOf(t.sha),
			hiddenOnly: () => false,
			download: async (_u, dest) => (copyFileSync(t.file, dest), true),
			...svc,
			...quick
		});
		expect(r).toMatchObject({ strategy: 'updated', verified: true });
		expect(r.detail).toMatch(/was not running and was left stopped/);
		expect(svc.s.restarts).toBe(0);
		expect(reports(b.bin)).toBe(WANT);
	});

	it('another CPU is named, nothing changed', async () => {
		const b = box('v0.42.0');
		const r = await healKuboVersion(ctx, {
			installDir: b.installDir,
			bin: b.bin,
			...quick,
			arch: 'riscv64'
		});
		expect(r.strategy).toBe('unsupported-arch');
		expect(reports(b.bin)).toBe('v0.42.0');
	});
});
