/**
 * The site's SimpleX bot, for offline notices on SimpleX Chat (v1.24.12).
 *
 * WHAT. SimpleX's own command-line program (simplex-chat) runs as a local
 * service, morphit-simplex (ops/systemd/morphit-simplex.service), as the site's
 * SimpleX bot. The relay talks to it on 127.0.0.1 (apps/relay/src/notify/
 * channels/simplex.ts); everything it sends goes through this server's Tor.
 * The owner: "install it on every server … SimpleX shows up in the OFFLINE
 * Notifications card on each site along with the matrix, session and xmpp
 * choices." So every upgrade makes sure it is installed and running, and tells
 * the relay (MORPHIT_NOTIFY_SIMPLEX_PORT in /etc/morphit/relay-notify.env).
 *
 * HOW. The program comes from the offline bundle (vendor/simplex) when the
 * upgrade brought one, else from SimpleX's GitHub release — directly, else
 * through this server's Tor (a zero-clearnet server: through Tor only). It is
 * kept only when its SHA-256 is the one this release names (SIMPLEX_RUNTIME).
 * Its own user (morphit-simplex), its folder (/var/lib/morphit-simplex, 0700),
 * its settings (/etc/morphit/simplex.env) and its unit are made when missing.
 *
 * VERIFY, THEN FALL BACK. The bot must answer on its WebSocket (`/user` gives
 * its profile) before the relay is told about it, and the relay must answer
 * after its restart. A new program that does not answer is replaced by the one
 * it replaced; if the bot still does not answer, it is stopped and the relay is
 * not told (SimpleX is simply not offered; nothing else changes), and the next
 * upgrade tries again.
 *
 * NOT WANTED. MORPHIT_NOTIFY_SIMPLEX=off in /etc/morphit/relay-notify.env: the
 * bot is stopped and turned off, and the relay is not told; its folder (the
 * bot's SimpleX profile and contacts) is kept, so turning it on again keeps the
 * same SimpleX address.
 *
 * WHERE. In the after-restart unit (lib/afterRestartHeal.ts), after the Kubo
 * update: a download through Tor can take minutes. SIMPLEX_HEAL_MAX_MS is part
 * of that unit's time limit. A fresh install runs it at its end.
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
	rmSync,
	writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { HealCtx, HealResult } from './healTypes.ts';
import { isHiddenOnlyNode } from './hiddenOnly.ts';
import { runAsync } from './spinRun.ts';
import { torSocksFromEnv } from './torOnlyOsHeal.ts';

/** The SimpleX program this release runs: SimpleX's own release asset for
 *  Ubuntu 24.04 (the base every Morphit server runs, ops/ansible/playbook.yml),
 *  x64. The SHA-256 and size are of that file as SimpleX's GitHub release
 *  serves it (checked against the download, 2026-12-22). Keep in step with
 *  scripts/build-offline-bundle.sh (test/simplexBotHeal.test.ts checks it). */
export const SIMPLEX_RUNTIME = {
	version: 'v7.1.10',
	asset: 'simplex-chat-ubuntu-24_04-x86_64',
	sha256: 'bbfb8b691ecc2ccbe08fa262a70490634635816f1183aaa19ad44a8450e7b9ee',
	bytes: 91013248
} as const;

/** The bot's WebSocket port (localhost only). */
export const SIMPLEX_PORT = 5225;
export const SIMPLEX_UNIT = 'morphit-simplex';
export const SIMPLEX_USER = 'morphit-simplex';
export const SIMPLEX_BIN = '/usr/local/bin/simplex-chat';
export const SIMPLEX_STATE = '/var/lib/morphit-simplex';
export const SIMPLEX_ENV = '/etc/morphit/simplex.env';
export const NOTIFY_ENV = '/etc/morphit/relay-notify.env';
export const PORT_KEY = 'MORPHIT_NOTIFY_SIMPLEX_PORT';
export const OPT_OUT_KEY = 'MORPHIT_NOTIFY_SIMPLEX';

/** Where the program can be downloaded. PURE. */
export function simplexUrl(rt: typeof SIMPLEX_RUNTIME = SIMPLEX_RUNTIME): string {
	return `https://github.com/simplex-chat/simplex-chat/releases/download/${rt.version}/${rt.asset}`;
}

/** One download try (about 90 MB): directly, and through Tor (slower). */
export const SIMPLEX_DIRECT_MS = 6 * 60_000;
export const SIMPLEX_TOR_MS = 15 * 60_000;
/** How long the bot may take to answer after a start (its first start makes
 *  its profile; answering `/user` needs no network). */
export const SIMPLEX_ANSWER_MS = 2 * 60_000;
/** The longest the heal can take: one direct and one Tor try, the bot's
 *  answer, the fallback onto the previous program, and the relay's restart. */
export const SIMPLEX_HEAL_MAX_MS =
	SIMPLEX_DIRECT_MS + SIMPLEX_TOR_MS + 2 * SIMPLEX_ANSWER_MS + 5 * 60_000;

/** The bot's SimpleX name from the site's name: SimpleX names are shown to
 *  her, so letters and digits only, joined by "_". PURE. */
export function botName(site: string): string {
	const words =
		site
			.normalize('NFKD')
			.replace(/\p{M}+/gu, '')
			.match(/[A-Za-z0-9]+/g) ?? [];
	const base = words.join('_').slice(0, 40).replace(/_+$/, '');
	return `${base === '' ? 'Morphit' : base}_notes`;
}

/** The settings file's text. PURE. */
export function simplexEnvText(socks: string, name: string, port = SIMPLEX_PORT): string {
	if (!/^[0-9.]+:[0-9]{1,5}$/.test(socks)) throw new Error(`not a SOCKS address: ${socks}`);
	if (!/^[A-Za-z0-9_]{1,60}$/.test(name)) throw new Error(`not a bot name: ${name}`);
	return [
		'# Written by morphit-ops upgrade (apps/ops-cli/src/lib/simplexBotHeal.ts).',
		'# The SimpleX bot for offline notices: its local port, this server’s Tor,',
		'# and its name (used once, when its SimpleX profile is made).',
		`MORPHIT_SIMPLEX_PORT=${port}`,
		`MORPHIT_SIMPLEX_SOCKS=${socks}`,
		`MORPHIT_SIMPLEX_NAME=${name}`,
		''
	].join('\n');
}

/** A KEY=value line's value in env-file text ('' when absent). PURE. */
export function envValue(text: string, key: string): string {
	let out = '';
	for (const line of text.split('\n')) {
		const m = new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*(.*?)[ \\t]*$`).exec(line);
		if (m) out = (m[1] ?? '').replace(/^(['"])(.*)\1$/, '$2');
	}
	return out;
}

/** The relay's settings text with the SimpleX port set (or removed: null),
 *  every other line as it was. PURE. */
export function withPortLine(text: string, port: number | null): string {
	const kept = text
		.split('\n')
		.filter((l) => !new RegExp(`^[ \\t]*${PORT_KEY}[ \\t]*=`).test(l))
		.filter((l) => l !== '# simplex (morphit-ops upgrade: the local SimpleX bot)');
	while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
	if (port !== null)
		kept.push('# simplex (morphit-ops upgrade: the local SimpleX bot)', `${PORT_KEY}='${port}'`);
	return kept.length === 0 ? '' : `${kept.join('\n')}\n`;
}

export interface SimplexDeps {
	readonly installDir: string;
	readonly bin?: string;
	readonly stateDir?: string;
	readonly envPath?: string;
	readonly notifyEnvPath?: string;
	readonly unitPath?: string;
	readonly runtime?: typeof SIMPLEX_RUNTIME;
	readonly workDir?: string;
	readonly arch?: string;
	readonly hiddenOnly?: () => boolean;
	readonly torSocks?: () => string;
	readonly siteName?: () => string;
	readonly download?: (url: string, dest: string, viaTor: boolean) => Promise<boolean>;
	readonly sha256Of?: (file: string) => Promise<string | null>;
	/** The bot's user exists, or is made now; true when it exists after. */
	readonly ensureUser?: () => boolean;
	/** chown/chmod a path. */
	readonly own?: (path: string, owner: string, mode: number) => boolean;
	/** `systemctl <args>`; true on success. */
	readonly systemctl?: (args: readonly string[]) => boolean;
	readonly isActive?: (unit: string) => boolean;
	/** The bot answers `/user` on its WebSocket. */
	readonly botAnswers?: (port: number) => Promise<boolean>;
	/** The relay answers its health check after a restart. */
	readonly relayAnswers?: () => Promise<boolean>;
	readonly sleep?: (ms: number) => Promise<void>;
	/** How many times, and how often, to ask the bot (default 40 × 3 s). */
	readonly tries?: number;
	readonly waitMs?: number;
}

const realSha256 = (file: string): Promise<string | null> =>
	new Promise((resolve) => {
		const h = createHash('sha256');
		const s = createReadStream(file);
		s.on('error', () => resolve(null));
		s.on('data', (d) => h.update(d));
		s.on('end', () => resolve(h.digest('hex')));
	});

const realDownload = async (url: string, dest: string, viaTor: boolean): Promise<boolean> => {
	const limit = viaTor ? SIMPLEX_TOR_MS : SIMPLEX_DIRECT_MS;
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

const realSystemctl = (args: readonly string[]): boolean =>
	spawnSync('systemctl', [...args], { timeout: 120_000 }).status === 0;

const realIsActive = (unit: string): boolean =>
	spawnSync('systemctl', ['is-active', '--quiet', unit]).status === 0;

const realEnsureUser = (): boolean => {
	if (spawnSync('id', ['-u', SIMPLEX_USER]).status === 0) return true;
	spawnSync(
		'useradd',
		[
			'--system',
			'--no-create-home',
			'--home-dir',
			SIMPLEX_STATE,
			'--shell',
			'/usr/sbin/nologin',
			SIMPLEX_USER
		],
		{ timeout: 60_000 }
	);
	return spawnSync('id', ['-u', SIMPLEX_USER]).status === 0;
};

const realOwn = (path: string, owner: string, mode: number): boolean => {
	try {
		chmodSync(path, mode);
	} catch {
		return false;
	}
	return spawnSync('chown', [owner, path]).status === 0;
};

/** `/user` on the bot's WebSocket answers with its profile. */
export async function realBotAnswers(port: number, timeoutMs = 10_000): Promise<boolean> {
	const WS = (globalThis as { WebSocket?: new (u: string) => WebSocket }).WebSocket;
	if (WS === undefined) return false;
	return new Promise<boolean>((resolve) => {
		let done = false;
		let ws: WebSocket;
		const finish = (ok: boolean): void => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				ws.close();
			} catch {
				/* closed */
			}
			resolve(ok);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		try {
			ws = new WS(`ws://127.0.0.1:${port}`);
		} catch {
			finish(false);
			return;
		}
		ws.addEventListener('open', () => ws.send(JSON.stringify({ corrId: 'ops1', cmd: '/user' })));
		ws.addEventListener('message', (ev) => {
			try {
				const m = JSON.parse(String(ev.data)) as { corrId?: unknown; resp?: { type?: unknown } };
				if (m.corrId === 'ops1') finish(m.resp?.type === 'activeUser');
			} catch {
				/* not ours */
			}
		});
		ws.addEventListener('error', () => finish(false));
		ws.addEventListener('close', () => finish(false));
	});
}

/** The site's name as the relay forms it (brand, instance name, host). */
function realSiteName(installDir: string): string {
	let text = '';
	for (const f of ['morphit.env', 'morphit.config.env']) {
		try {
			text += `${readFileSync(join(installDir, f), 'utf8')}\n`;
		} catch {
			/* next */
		}
	}
	const host = (() => {
		try {
			return new URL(envValue(text, 'MORPHIT_INSTANCE_ORIGIN')).hostname;
		} catch {
			return '';
		}
	})();
	return (
		envValue(text, 'MORPHIT_INSTANCE_BRAND_NAME') ||
		envValue(text, 'MORPHIT_INSTANCE_NAME') ||
		host ||
		'Morphit'
	);
}

const readText = (path: string): string | null => {
	try {
		return readFileSync(path, 'utf8');
	} catch {
		return null;
	}
};

/** Write a file whole (a temporary file renamed over it), with its owner and
 *  mode set before it takes the name. */
function writeAtomic(
	path: string,
	text: string,
	owner: string,
	mode: number,
	own: NonNullable<SimplexDeps['own']>
): boolean {
	const tmp = `${path}.morphit-new`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		rmSync(tmp, { force: true });
		writeFileSync(tmp, text, { mode });
		if (!own(tmp, owner, mode)) {
			rmSync(tmp, { force: true });
			return false;
		}
		renameSync(tmp, path);
		return readText(path) === text;
	} catch {
		rmSync(tmp, { force: true });
		return false;
	}
}

export async function healSimplexBot(ctx: HealCtx, deps: SimplexDeps): Promise<HealResult> {
	const rt = deps.runtime ?? SIMPLEX_RUNTIME;
	const bin = deps.bin ?? SIMPLEX_BIN;
	const stateDir = deps.stateDir ?? SIMPLEX_STATE;
	const envPath = deps.envPath ?? SIMPLEX_ENV;
	const notifyEnvPath = deps.notifyEnvPath ?? NOTIFY_ENV;
	const unitPath = deps.unitPath ?? `/etc/systemd/system/${SIMPLEX_UNIT}.service`;
	const systemctl = deps.systemctl ?? realSystemctl;
	const isActive = deps.isActive ?? realIsActive;
	const own = deps.own ?? realOwn;
	const botAnswers = deps.botAnswers ?? ((p: number) => realBotAnswers(p));
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const tries = deps.tries ?? 40;
	const waitMs = deps.waitMs ?? 3000;
	const notifyText = readText(notifyEnvPath) ?? '';

	/** The relay told (or no longer told) about the bot; restarted when that
	 *  changed, and seen answering. null: nothing to change. */
	const tellRelay = async (port: number | null): Promise<boolean | null> => {
		const now = readText(notifyEnvPath) ?? '';
		const next = withPortLine(now, port);
		if (next === now || (now === '' && port === null)) return null;
		if (!writeAtomic(notifyEnvPath, next, 'root:morphit-relay', 0o640, own)) return false;
		const stop = ctx.spinner('Restarting the relay so its offline notices include SimpleX…');
		try {
			if (!systemctl(['restart', 'morphit-relay'])) return false;
			return await (deps.relayAnswers ?? (async () => isActive('morphit-relay')))();
		} finally {
			stop();
		}
	};

	// 0. Not wanted on this site.
	if (envValue(notifyText, OPT_OUT_KEY).toLowerCase() === 'off') {
		const wasOn = isActive(SIMPLEX_UNIT) || envValue(notifyText, PORT_KEY) !== '';
		if (existsSync(unitPath)) systemctl(['disable', '--now', SIMPLEX_UNIT]);
		const told = await tellRelay(null);
		const off = !isActive(SIMPLEX_UNIT) && envValue(readText(notifyEnvPath) ?? '', PORT_KEY) === '';
		return {
			strategy: 'off',
			verified: off,
			routine: !wasOn && off,
			detail: off
				? `SimpleX notes: turned off on this site (${OPT_OUT_KEY}=off in ${notifyEnvPath}); the bot is stopped and its SimpleX profile kept.`
				: `SimpleX notes: ${OPT_OUT_KEY}=off is set, but the bot could not be stopped${told === false ? ' or the relay restarted' : ''}. On this server: sudo systemctl disable --now ${SIMPLEX_UNIT}`
		};
	}

	// SimpleX publishes this program for x64 only.
	if ((deps.arch ?? process.arch) !== 'x64') {
		return {
			strategy: 'unsupported-arch',
			verified: true,
			detail:
				'SimpleX notes: SimpleX publishes its program for x64 servers only, so this site does not offer SimpleX; the other apps for offline notices work as before.'
		};
	}

	// 1. The program, checked against this release's SHA-256.
	const sha256Of = deps.sha256Of ?? realSha256;
	const had = existsSync(bin) ? await sha256Of(bin) : null;
	let replaced = false;
	const prev = `${bin}.morphit-prev`;
	if (had !== rt.sha256) {
		const work = deps.workDir ?? '/var/lib/morphit/simplex-runtime';
		const file = join(work, rt.asset);
		const cleanup = () => rmSync(work, { recursive: true, force: true });
		try {
			cleanup();
			mkdirSync(work, { recursive: true, mode: 0o700 });
		} catch {
			/* the copy or download below fails and says so */
		}
		// A copy is kept only when its SHA-256 is right; a wrong one (from the
		// bundle, or a download) is thrown away and the next way tried — a
		// download that came wrong directly is tried again through Tor.
		let from = '';
		const wrong: string[] = [];
		const good = async (where: string): Promise<boolean> => {
			if ((await sha256Of(file)) === rt.sha256) {
				from = where;
				return true;
			}
			wrong.push(where);
			rmSync(file, { force: true });
			return false;
		};
		const bundled = join(deps.installDir, 'vendor', 'simplex', rt.asset);
		if (existsSync(bundled)) {
			try {
				copyFileSync(bundled, file);
				await good('the bundle');
			} catch {
				/* a download instead */
			}
		}
		const hidden = (deps.hiddenOnly ?? isHiddenOnlyNode)();
		if (from === '') {
			const download = deps.download ?? realDownload;
			for (const viaTor of hidden ? [true] : [false, true]) {
				const stop = ctx.spinner(
					`Downloading SimpleX ${rt.version} for offline notices from github.com${viaTor ? ' through Tor' : ''}…`
				);
				let came = false;
				try {
					rmSync(file, { force: true });
					came = await download(simplexUrl(rt), file, viaTor);
				} finally {
					stop();
				}
				if (came && (await good(`github.com${viaTor ? ' through Tor' : ''}`))) break;
			}
		}
		const notYet = (why: string): HealResult => {
			cleanup();
			return {
				strategy: 'download-failed',
				verified: false,
				detail: `SimpleX notes: ${why}, so this site does not offer SimpleX yet (the other apps work as before); the next upgrade tries again (on this server: sudo morphit-ops upgrade --heals).`
			};
		};
		if (from === '')
			return notYet(
				wrong.length > 0
					? `the SimpleX program from ${wrong.join(' and from ')} is not the file this release names (its SHA-256 differs) and was thrown away${wrong.length === 1 && !hidden && !wrong[0]!.includes('Tor') ? ', and it could not be downloaded through Tor' : ''}`
					: `SimpleX ${rt.version} could not be downloaded${hidden ? ' through Tor' : ', directly or through Tor'}`
			);
		const stop = ctx.spinner(`Installing SimpleX ${rt.version}…`);
		try {
			if (existsSync(bin)) {
				rmSync(prev, { force: true });
				copyFileSync(bin, prev);
			}
			const tmp = `${bin}.new`;
			rmSync(tmp, { force: true });
			copyFileSync(file, tmp);
			chmodSync(tmp, 0o755);
			renameSync(tmp, bin);
		} catch (e) {
			cleanup();
			return {
				strategy: 'failed',
				verified: false,
				detail: `SimpleX notes: could not put SimpleX ${rt.version} in place (${e instanceof Error ? e.message : String(e)}); this site does not offer SimpleX yet. On this server: sudo morphit-ops upgrade --heals`
			};
		} finally {
			stop();
		}
		cleanup();
		if ((await sha256Of(bin)) !== rt.sha256) {
			putBack(bin, prev);
			return {
				strategy: 'failed',
				verified: false,
				detail: `SimpleX notes: ${bin} did not read back as SimpleX ${rt.version} after it was put in place, so the previous file was put back; this site does not offer SimpleX yet.`
			};
		}
		replaced = true;
	}

	// 2. Its user, folder, settings and unit.
	const name = botName((deps.siteName ?? (() => realSiteName(deps.installDir)))());
	const socks = (deps.torSocks ?? (() => torSocksFromEnv()))();
	const userOk = (deps.ensureUser ?? realEnsureUser)();
	let dirOk = false;
	try {
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		dirOk = own(stateDir, `${SIMPLEX_USER}:${SIMPLEX_USER}`, 0o700);
	} catch {
		dirOk = false;
	}
	const envText = simplexEnvText(socks, name);
	// The name is only used when the profile is first made: a site renamed
	// later keeps the bot's name, so the file is rewritten only for the rest.
	const oldEnv = readText(envPath);
	const keepName = oldEnv !== null ? envValue(oldEnv, 'MORPHIT_SIMPLEX_NAME') : '';
	const wantEnv = /^[A-Za-z0-9_]{1,60}$/.test(keepName) ? simplexEnvText(socks, keepName) : envText;
	const envChanged = oldEnv !== wantEnv;
	const envOk = !envChanged || writeAtomic(envPath, wantEnv, 'root:root', 0o644, own);
	const template = readText(join(deps.installDir, 'ops', 'systemd', `${SIMPLEX_UNIT}.service`));
	const unitNow = readText(unitPath);
	const unitChanged = template !== null && unitNow !== template;
	const unitOk =
		template !== null && (!unitChanged || writeAtomic(unitPath, template, 'root:root', 0o644, own));
	if (!userOk || !dirOk || !envOk || !unitOk) {
		return {
			strategy: 'failed',
			verified: false,
			detail: `SimpleX notes: could not set up the bot's ${!userOk ? 'user' : !dirOk ? `folder (${stateDir})` : !envOk ? `settings (${envPath})` : template === null ? 'unit (it is missing from this release)' : `unit (${unitPath})`}; this site does not offer SimpleX yet. On this server: sudo morphit-ops upgrade --heals`
		};
	}

	// 3. Running, and answering.
	if (unitChanged) systemctl(['daemon-reload']);
	const wasActive = isActive(SIMPLEX_UNIT);
	const startOrRestart = (): boolean =>
		systemctl(['enable', SIMPLEX_UNIT]) &&
		systemctl([
			wasActive && (replaced || envChanged || unitChanged) ? 'restart' : 'start',
			SIMPLEX_UNIT
		]);
	const answers = async (): Promise<boolean> => {
		for (let i = 0; i < tries; i++) {
			if (isActive(SIMPLEX_UNIT) && (await botAnswers(SIMPLEX_PORT))) return true;
			await sleep(waitMs);
		}
		return false;
	};
	let stop = ctx.spinner('Starting the SimpleX bot and waiting for it to answer…');
	let up = false;
	try {
		up = startOrRestart() && (await answers());
	} finally {
		stop();
	}
	if (!up && replaced && existsSync(prev)) {
		putBack(bin, prev);
		stop = ctx.spinner(
			'The SimpleX bot did not answer on the new program; putting the previous one back…'
		);
		try {
			up = systemctl(['restart', SIMPLEX_UNIT]) && (await answers());
		} finally {
			stop();
		}
		if (up) {
			rmSync(prev, { force: true });
			const told = await tellRelay(SIMPLEX_PORT);
			return {
				strategy: 'rolled-back',
				verified: told !== false,
				detail: `SimpleX notes: the bot did not answer on SimpleX ${rt.version}, so the previous program was put back and it answers again${told === false ? ', but the relay could not be restarted (on this server: sudo systemctl restart morphit-relay)' : ''}. On this server: sudo journalctl -u ${SIMPLEX_UNIT} -n 50 --no-pager`
			};
		}
	}
	rmSync(prev, { force: true });
	if (!up) {
		systemctl(['disable', '--now', SIMPLEX_UNIT]);
		const told = await tellRelay(null);
		return {
			strategy: 'not-answering',
			verified: false,
			detail: `SimpleX notes: the SimpleX bot did not answer, so it was stopped and this site does not offer SimpleX for now${told === false ? ' (the relay could not be restarted: sudo systemctl restart morphit-relay)' : ''}; the other apps work as before, and the next upgrade tries again. On this server: sudo journalctl -u ${SIMPLEX_UNIT} -n 50 --no-pager`
		};
	}

	// 4. The relay offers it.
	const told = await tellRelay(SIMPLEX_PORT);
	if (told === false)
		return {
			strategy: 'relay-not-restarted',
			verified: false,
			detail: `SimpleX notes: the bot answers, but the relay could not be restarted to offer it. On this server: sudo systemctl restart morphit-relay`
		};
	if (!replaced && !envChanged && !unitChanged && told === null)
		return { strategy: 'already', verified: true, routine: true, detail: '' };
	return {
		strategy: had === null ? 'installed' : replaced ? 'updated' : 'applied',
		verified: true,
		detail:
			had === null
				? `SimpleX notes: SimpleX ${rt.version} installed (its SHA-256 checked) and the site's SimpleX bot answers; users can now choose SimpleX in Settings → Offline Notifications.`
				: replaced
					? `SimpleX notes: the SimpleX bot updated to ${rt.version} (its SHA-256 checked) and answers.`
					: `SimpleX notes: the SimpleX bot's settings were brought up to date and it answers.`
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
		/* the restart that follows reports how the bot is */
	}
}

/**
 * `morphit-ops offline-notify` → SimpleX: want the bot or not
 * (MORPHIT_NOTIFY_SIMPLEX=off in the relay's settings, read by the heal), every
 * other line as it was. True when the file reads back so.
 */
export function setSimplexWanted(
	wanted: boolean,
	opts: { readonly notifyEnvPath?: string; readonly own?: SimplexDeps['own'] } = {}
): boolean {
	const path = opts.notifyEnvPath ?? NOTIFY_ENV;
	const now = readText(path) ?? '';
	const kept = now.split('\n').filter((l) => !new RegExp(`^[ \\t]*${OPT_OUT_KEY}[ \\t]*=`).test(l));
	while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
	if (!wanted) kept.push(`${OPT_OUT_KEY}='off'`);
	const next = kept.length === 0 ? '' : `${kept.join('\n')}\n`;
	if (next === now) return true;
	return writeAtomic(path, next, 'root:morphit-relay', 0o640, opts.own ?? realOwn);
}

/**
 * `morphit-ops offline-notify` → SimpleX → a new bot: the bot is stopped and
 * its profile (its SimpleX identity, address and contacts) deleted; the next
 * start makes a new one. True when the folder is gone.
 */
export function forgetSimplexProfile(
	opts: {
		readonly stateDir?: string;
		readonly systemctl?: SimplexDeps['systemctl'];
	} = {}
): boolean {
	const dir = opts.stateDir ?? SIMPLEX_STATE;
	(opts.systemctl ?? realSystemctl)(['stop', SIMPLEX_UNIT]);
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		return false;
	}
	return !existsSync(dir);
}

/** The after-restart unit's entry point (and a fresh install's). */
export function heal(ctx: HealCtx, installDir: string): Promise<HealResult> {
	return healSimplexBot(ctx, { installDir });
}
