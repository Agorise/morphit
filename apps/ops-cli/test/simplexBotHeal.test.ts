/**
 * v1.24.12 — the site's SimpleX bot (lib/simplexBotHeal.ts): installed from a
 * checked file, running and answering before the relay offers SimpleX; else
 * the previous program; else stopped and not offered. And off when the
 * operator says so.
 */
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
	PORT_KEY,
	SIMPLEX_PORT,
	SIMPLEX_RUNTIME,
	botName,
	envValue,
	forgetSimplexProfile,
	healSimplexBot,
	setSimplexWanted,
	realBotAnswers,
	simplexEnvText,
	simplexUrl,
	withPortLine,
	type SimplexDeps
} from '../src/lib/simplexBotHeal.ts';
import type { HealCtx } from '../src/lib/healTypes.ts';

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ctx: HealCtx = {
	info: () => undefined,
	warn: () => undefined,
	spinner: () => () => undefined
};
const NEW = 'the new simplex program';
const OLD = 'the old simplex program';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const UNIT = '[Unit]\nDescription=test unit\n';

function setup(
	opts: {
		installed?: string | null;
		answers?: (bin: string) => boolean;
		download?: string | null;
		bundle?: string | null;
		notify?: string;
		hidden?: boolean;
		arch?: string;
		oldEnv?: string;
		unitInstalled?: boolean;
		active?: boolean;
	} = {}
) {
	const root = mkdtempSync(join(tmpdir(), 'simplex-heal-'));
	dirs.push(root);
	const installDir = join(root, 'opt');
	mkdirSync(join(installDir, 'ops', 'systemd'), { recursive: true });
	writeFileSync(join(installDir, 'ops', 'systemd', 'morphit-simplex.service'), UNIT);
	if (opts.bundle != null) {
		mkdirSync(join(installDir, 'vendor', 'simplex'), { recursive: true });
		writeFileSync(join(installDir, 'vendor', 'simplex', SIMPLEX_RUNTIME.asset), opts.bundle);
	}
	const bin = join(root, 'bin', 'simplex-chat');
	mkdirSync(join(root, 'bin'));
	if (opts.installed != null) writeFileSync(bin, opts.installed);
	const envPath = join(root, 'etc', 'simplex.env');
	const notifyEnvPath = join(root, 'etc', 'relay-notify.env');
	const unitPath = join(root, 'systemd', 'morphit-simplex.service');
	mkdirSync(join(root, 'etc'));
	mkdirSync(join(root, 'systemd'));
	if (opts.notify !== undefined) writeFileSync(notifyEnvPath, opts.notify);
	if (opts.oldEnv !== undefined) writeFileSync(envPath, opts.oldEnv);
	if (opts.unitInstalled) writeFileSync(unitPath, UNIT);
	const calls = { systemctl: [] as string[], downloads: [] as Array<[string, boolean]> };
	let active = opts.active ?? false;
	let relayActive = true;
	const deps: SimplexDeps = {
		installDir,
		bin,
		stateDir: join(root, 'state'),
		envPath,
		notifyEnvPath,
		unitPath,
		runtime: { ...SIMPLEX_RUNTIME, sha256: sha(NEW) as typeof SIMPLEX_RUNTIME.sha256 },
		workDir: join(root, 'work'),
		arch: opts.arch ?? 'x64',
		hiddenOnly: () => opts.hidden ?? false,
		torSocks: () => '127.0.0.1:9050',
		siteName: () => 'Vigilante Trading!',
		download: async (url, dest, viaTor) => {
			calls.downloads.push([url, viaTor]);
			if (opts.download == null) return false;
			writeFileSync(dest, opts.download);
			return true;
		},
		sha256Of: async (f) => {
			try {
				return sha(readFileSync(f, 'utf8'));
			} catch {
				return null;
			}
		},
		ensureUser: () => true,
		own: () => true,
		systemctl: (args) => {
			calls.systemctl.push(args.join(' '));
			if (args[1] === 'morphit-relay') relayActive = true;
			else if (args[0] === 'start' || args[0] === 'restart') active = true;
			else if (args[0] === 'disable' && args[1] === '--now') active = false;
			return true;
		},
		isActive: (u) => (u === 'morphit-relay' ? relayActive : active),
		botAnswers: async () => active && (opts.answers ?? (() => true))(readFileSync(bin, 'utf8')),
		relayAnswers: async () => relayActive,
		sleep: async () => undefined,
		tries: 3,
		waitMs: 1
	};
	const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : null);
	return { deps, calls, bin, envPath, notifyEnvPath, unitPath, read, isActive: () => active };
}

describe('pure parts', () => {
	it('the bot name: letters and digits joined by "_", the site name kept short', () => {
		expect(botName('Vigilante Trading!')).toBe('Vigilante_Trading_notes');
		expect(botName('Libertad Latina — México')).toBe('Libertad_Latina_Mexico_notes');
		expect(botName('🌱')).toBe('Morphit_notes');
		expect(botName('x'.repeat(80))).toBe(`${'x'.repeat(40)}_notes`);
	});
	it('the settings file refuses anything that would not be one systemd word', () => {
		expect(simplexEnvText('127.0.0.1:9050', 'A_b')).toContain('MORPHIT_SIMPLEX_NAME=A_b\n');
		expect(() => simplexEnvText('127.0.0.1:9050', 'two words')).toThrow();
		expect(() => simplexEnvText('host;rm:9050', 'a')).toThrow();
	});
	it("the relay's port line: added once, single-quoted, every other line kept, removable", () => {
		const base = "# matrix\nMORPHIT_NOTIFY_MATRIX_TOKEN='t'\n";
		const on = withPortLine(base, SIMPLEX_PORT);
		expect(on).toBe(
			`${base}# simplex (morphit-ops upgrade: the local SimpleX bot)\n${PORT_KEY}='${SIMPLEX_PORT}'\n`
		);
		expect(withPortLine(on, SIMPLEX_PORT)).toBe(on);
		expect(withPortLine(on, null)).toBe(base);
		expect(envValue(on, PORT_KEY)).toBe(String(SIMPLEX_PORT));
		expect(withPortLine('', null)).toBe('');
	});
	it('the download address is SimpleX’s own release asset', () => {
		expect(simplexUrl()).toBe(
			'https://github.com/simplex-chat/simplex-chat/releases/download/v7.1.10/simplex-chat-ubuntu-24_04-x86_64'
		);
	});
	it('the offline bundle carries the same file, checked by the same SHA-256', () => {
		const bundle = readFileSync(
			join(import.meta.dirname, '../../../scripts/build-offline-bundle.sh'),
			'utf8'
		);
		expect(bundle).toContain(`SIMPLEX_VERSION="${SIMPLEX_RUNTIME.version}"`);
		expect(bundle).toContain(`SIMPLEX_ASSET="${SIMPLEX_RUNTIME.asset}"`);
		expect(bundle).toContain(`SIMPLEX_SHA256="${SIMPLEX_RUNTIME.sha256}"`);
	});
	it('the unit runs the bot as the release expects', () => {
		const unit = readFileSync(
			join(import.meta.dirname, '../../../ops/systemd/morphit-simplex.service'),
			'utf8'
		);
		expect(unit).toMatch(/^User=morphit-simplex$/m);
		expect(unit).toContain('EnvironmentFile=/etc/morphit/simplex.env');
		expect(unit).toContain('-p ${MORPHIT_SIMPLEX_PORT}');
		expect(unit).toContain('--socks-proxy=${MORPHIT_SIMPLEX_SOCKS}');
		expect(unit).toContain('--create-bot-display-name ${MORPHIT_SIMPLEX_NAME}');
		expect(unit).toMatch(/^ReadWritePaths=\/var\/lib\/morphit-simplex$/m);
	});
});

describe('the heal', () => {
	it('a fresh server: installed, set up, answering, and only then offered by the relay', async () => {
		const t = setup({ download: NEW, notify: "# matrix\nMORPHIT_NOTIFY_MATRIX_TOKEN='t'\n" });
		const r = await healSimplexBot(ctx, t.deps);
		expect(r.strategy).toBe('installed');
		expect(r.verified).toBe(true);
		expect(t.read(t.bin)).toBe(NEW);
		expect(t.read(t.envPath)).toBe(simplexEnvText('127.0.0.1:9050', 'Vigilante_Trading_notes'));
		expect(t.read(t.unitPath)).toBe(UNIT);
		expect(envValue(t.read(t.notifyEnvPath)!, PORT_KEY)).toBe('5225');
		expect(t.read(t.notifyEnvPath)).toContain("MORPHIT_NOTIFY_MATRIX_TOKEN='t'");
		expect(t.calls.downloads).toEqual([[simplexUrl(), false]]);
		expect(t.calls.systemctl).toEqual([
			'daemon-reload',
			'enable morphit-simplex',
			'start morphit-simplex',
			'restart morphit-relay'
		]);
	});

	it('nothing to do: nothing restarted, nothing said', async () => {
		const t = setup({
			installed: NEW,
			unitInstalled: true,
			active: true,
			oldEnv: simplexEnvText('127.0.0.1:9050', 'Vigilante_Trading_notes'),
			notify: withPortLine('', SIMPLEX_PORT)
		});
		const r = await healSimplexBot(ctx, t.deps);
		expect(r).toEqual({ strategy: 'already', verified: true, routine: true, detail: '' });
		expect(t.calls.systemctl).toEqual(['enable morphit-simplex', 'start morphit-simplex']);
		expect(t.calls.downloads).toEqual([]);
	});

	it('a download that is not the named file is thrown away; nothing else changes', async () => {
		const t = setup({ download: 'something else', notify: '' });
		const r = await healSimplexBot(ctx, t.deps);
		expect(r.strategy).toBe('download-failed');
		expect(r.verified).toBe(false);
		expect(r.detail).toContain('SHA-256 differs');
		expect(existsSync(t.bin)).toBe(false);
		expect(t.read(t.notifyEnvPath)).toBe('');
		expect(t.calls.systemctl).toEqual([]);
		// Tried directly, then through Tor.
		expect(t.calls.downloads.map((d) => d[1])).toEqual([false, true]);
	});

	it('a wrong file directly, the right one through Tor: installed from Tor; a wrong bundle copy is not used', async () => {
		const t = setup({ bundle: 'a damaged copy', download: null });
		let n = 0;
		t.deps = {
			...t.deps,
			download: async (url, dest, viaTor) => {
				t.calls.downloads.push([url, viaTor]);
				writeFileSync(dest, n++ === 0 ? 'tampered' : NEW);
				return true;
			}
		};
		const r = await healSimplexBot(ctx, t.deps);
		expect(r.strategy).toBe('installed');
		expect(t.read(t.bin)).toBe(NEW);
		expect(t.calls.downloads.map((d) => d[1])).toEqual([false, true]);
	});

	it('a zero-clearnet server downloads through Tor only', async () => {
		const t = setup({ download: null, hidden: true });
		const r = await healSimplexBot(ctx, t.deps);
		expect(r.strategy).toBe('download-failed');
		expect(r.detail).toContain('through Tor');
		expect(t.calls.downloads).toEqual([[simplexUrl(), true]]);
	});

	it("the offline bundle's copy is used without downloading", async () => {
		const t = setup({ bundle: NEW, download: null });
		const r = await healSimplexBot(ctx, t.deps);
		expect(r.strategy).toBe('installed');
		expect(t.calls.downloads).toEqual([]);
		expect(t.read(t.bin)).toBe(NEW);
	});

	it('a new program the bot does not answer on: the previous one is put back', async () => {
		const t = setup({
			installed: OLD,
			download: NEW,
			unitInstalled: true,
			active: true,
			oldEnv: simplexEnvText('127.0.0.1:9050', 'Vigilante_Trading_notes'),
			notify: withPortLine('', SIMPLEX_PORT),
			answers: (b) => b === OLD
		});
		const r = await healSimplexBot(ctx, t.deps);
		expect(r.strategy).toBe('rolled-back');
		expect(t.read(t.bin)).toBe(OLD);
		expect(existsSync(`${t.bin}.morphit-prev`)).toBe(false);
		// Still offered: the bot answers on the previous program.
		expect(envValue(t.read(t.notifyEnvPath)!, PORT_KEY)).toBe('5225');
	});

	it('a bot that never answers is stopped and not offered (and stops being offered)', async () => {
		const t = setup({
			installed: NEW,
			unitInstalled: true,
			notify: withPortLine("MORPHIT_NOTIFY_XMPP_JID='a@b'\n", SIMPLEX_PORT),
			answers: () => false
		});
		const r = await healSimplexBot(ctx, t.deps);
		expect(r.strategy).toBe('not-answering');
		expect(r.verified).toBe(false);
		expect(t.isActive()).toBe(false);
		expect(t.read(t.notifyEnvPath)).toBe("MORPHIT_NOTIFY_XMPP_JID='a@b'\n");
		expect(t.calls.systemctl).toContain('disable --now morphit-simplex');
		expect(t.calls.systemctl.at(-1)).toBe('restart morphit-relay');
		expect(r.detail).toContain('journalctl -u morphit-simplex');
	});

	it('turned off by the operator: stopped, no longer offered, its profile kept', async () => {
		const t = setup({
			installed: NEW,
			unitInstalled: true,
			active: true,
			notify: withPortLine("MORPHIT_NOTIFY_SIMPLEX='off'\n", SIMPLEX_PORT)
		});
		const r = await healSimplexBot(ctx, t.deps);
		expect(r.strategy).toBe('off');
		expect(r.verified).toBe(true);
		expect(r.routine).toBe(false);
		expect(t.isActive()).toBe(false);
		expect(envValue(t.read(t.notifyEnvPath)!, PORT_KEY)).toBe('');
		expect(t.read(t.bin)).toBe(NEW);
		// Next time: nothing to say.
		const again = await healSimplexBot(ctx, t.deps);
		expect(again.routine).toBe(true);
	});

	it('other CPUs: said plainly, nothing touched', async () => {
		const t = setup({ arch: 'arm64', download: NEW });
		const r = await healSimplexBot(ctx, t.deps);
		expect(r.strategy).toBe('unsupported-arch');
		expect(t.calls.downloads).toEqual([]);
		expect(t.calls.systemctl).toEqual([]);
	});

	it('a site renamed later keeps its bot’s name (SimpleX made the profile with it)', async () => {
		const t = setup({
			installed: NEW,
			unitInstalled: true,
			active: true,
			oldEnv: simplexEnvText('127.0.0.2:9150', 'Old_Name_notes'),
			notify: withPortLine('', SIMPLEX_PORT)
		});
		const r = await healSimplexBot(ctx, t.deps);
		expect(r.strategy).toBe('applied');
		expect(t.read(t.envPath)).toBe(simplexEnvText('127.0.0.1:9050', 'Old_Name_notes'));
		expect(t.calls.systemctl).toContain('restart morphit-simplex');
	});
});

/** A WebSocket server just big enough for one text exchange (RFC 6455). */
function wsServer(
	answer: (cmd: { corrId: string; cmd: string }) => unknown
): Promise<{ port: number; server: Server }> {
	const server = createServer();
	server.on('upgrade', (req, socket: Socket) => {
		const key = String(req.headers['sec-websocket-key']);
		const accept = createHash('sha1')
			.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest('base64');
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
		);
		socket.on('data', (buf: Buffer) => {
			if ((buf[0]! & 0x0f) !== 1) return;
			let len = buf[1]! & 0x7f;
			let off = 2;
			if (len === 126) {
				len = buf.readUInt16BE(2);
				off = 4;
			}
			const mask = buf.subarray(off, off + 4);
			const data = Buffer.from(
				buf.subarray(off + 4, off + 4 + len).map((b, i) => b ^ mask[i % 4]!)
			);
			const reply = Buffer.from(JSON.stringify(answer(JSON.parse(data.toString()))));
			const head =
				reply.length < 126
					? Buffer.from([0x81, reply.length])
					: Buffer.from([0x81, 126, reply.length >> 8, reply.length & 0xff]);
			socket.write(Buffer.concat([head, reply]));
		});
	});
	return new Promise((r) =>
		server.listen(0, '127.0.0.1', () => {
			const a = server.address();
			r({ port: typeof a === 'object' && a ? a.port : 0, server });
		})
	);
}

describe('asking the real bot API (a stand-in WebSocket server)', () => {
	it('a profile answer is "answers"; an error answer, no server or silence is not', async () => {
		const ok = await wsServer((m) => ({
			corrId: m.corrId,
			resp: { type: 'activeUser', user: { userId: 1 } }
		}));
		const no = await wsServer((m) => ({ corrId: m.corrId, resp: { type: 'chatCmdError' } }));
		const quiet = await wsServer(() => ({ resp: { type: 'newChatItems' } }));
		try {
			expect(await realBotAnswers(ok.port)).toBe(true);
			expect(await realBotAnswers(no.port)).toBe(false);
			expect(await realBotAnswers(quiet.port, 300)).toBe(false);
			const free = quiet.port;
			quiet.server.close();
			quiet.server.closeAllConnections();
			expect(await realBotAnswers(free, 2000)).toBe(false);
		} finally {
			ok.server.close();
			ok.server.closeAllConnections();
			no.server.close();
			no.server.closeAllConnections();
		}
	});
});

describe('the wizard’s helpers', () => {
	it('want / not want: one line in the relay’s settings, every other line kept', () => {
		const root = mkdtempSync(join(tmpdir(), 'simplex-want-'));
		dirs.push(root);
		const p = join(root, 'relay-notify.env');
		writeFileSync(p, "MORPHIT_NOTIFY_XMPP_JID='a@b'\n");
		const own = () => true;
		expect(setSimplexWanted(false, { notifyEnvPath: p, own })).toBe(true);
		expect(readFileSync(p, 'utf8')).toBe(
			"MORPHIT_NOTIFY_XMPP_JID='a@b'\nMORPHIT_NOTIFY_SIMPLEX='off'\n"
		);
		expect(setSimplexWanted(false, { notifyEnvPath: p, own })).toBe(true);
		expect(readFileSync(p, 'utf8').match(/SIMPLEX/g)).toHaveLength(1);
		expect(setSimplexWanted(true, { notifyEnvPath: p, own })).toBe(true);
		expect(readFileSync(p, 'utf8')).toBe("MORPHIT_NOTIFY_XMPP_JID='a@b'\n");
	});
	it('a new bot: stopped first, its profile folder gone', () => {
		const root = mkdtempSync(join(tmpdir(), 'simplex-forget-'));
		dirs.push(root);
		const dir = join(root, 'state');
		mkdirSync(join(dir, 'bot'), { recursive: true });
		writeFileSync(join(dir, 'bot', 'simplex_v1_chat.db'), 'x');
		const calls: string[] = [];
		expect(
			forgetSimplexProfile({ stateDir: dir, systemctl: (a) => (calls.push(a.join(' ')), true) })
		).toBe(true);
		expect(calls).toEqual(['stop morphit-simplex']);
		expect(existsSync(dir)).toBe(false);
	});
});
