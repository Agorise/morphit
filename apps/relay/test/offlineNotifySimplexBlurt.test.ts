/**
 * v1.24.12 offline notices: SimpleX (the site's own simplex-chat bot, over its
 * localhost WebSocket) and Blurt notes (0.001 BLURT with the note as memo).
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
	SimplexBot,
	SimplexError,
	incomingTexts,
	type SocketLike,
	type SimplexIncoming
} from '../src/notify/channels/simplex.ts';
import {
	BlurtNoteCapReached,
	resetBlurtNoteCount,
	sendBlurtNote
} from '../src/notify/channels/blurt.ts';
import {
	BLURT_NOTES_DAILY_MAX_DEFAULT,
	notifyConfigFromEnv,
	offeredChannels,
	type NotifyConfig
} from '../src/notify/config.ts';
import { dispatch } from '../src/notify/dispatch.ts';
import type { OfflineNotifyStore } from '../src/notify/store.ts';
import { OfflineNotifyWorker, Presence, TELEGRAM_CHAT_TRIES } from '../src/notify/worker.ts';

/** A stand-in for simplex-chat's WebSocket: answers each command by `answer`. */
class FakeSocket implements SocketLike {
	readyState = 0;
	sent: Array<{ corrId: string; cmd: string }> = [];
	private readonly fns: Record<string, Array<(ev?: { data: unknown }) => void>> = {};
	constructor(
		private readonly answer: (cmd: string) => Record<string, unknown> | null,
		mode: 'open' | 'refuse' = 'open'
	) {
		queueMicrotask(() => {
			if (mode === 'refuse') {
				this.emit('error');
				this.emit('close');
				return;
			}
			this.readyState = 1;
			this.emit('open');
		});
	}
	addEventListener(type: string, fn: (ev: { data: unknown }) => void): void {
		(this.fns[type] ??= []).push(fn as (ev?: { data: unknown }) => void);
	}
	emit(type: string, ev?: { data: unknown }): void {
		for (const f of this.fns[type] ?? []) f(ev);
	}
	send(data: string): void {
		const m = JSON.parse(data) as { corrId: string; cmd: string };
		this.sent.push(m);
		const resp = this.answer(m.cmd);
		if (resp !== null)
			queueMicrotask(() =>
				this.emit('message', { data: JSON.stringify({ corrId: m.corrId, resp }) })
			);
	}
	close(): void {
		this.readyState = 3;
		this.emit('close');
	}
}

const shortLink = 'https://smp.example/a#/?v=1&short';
const fullLink = 'simplex:/contact#/?v=2-7&smp=full';

function botWith(answer: (cmd: string) => Record<string, unknown> | null) {
	let sock: FakeSocket | null = null;
	const bot = new SimplexBot(5225, () => (sock = new FakeSocket(answer)), 200);
	return { bot, sock: () => sock! };
}

const directText = (contactId: number, text: string, itemTs = '2026-12-22T10:00:00Z') => ({
	chatInfo: { type: 'direct', contact: { contactId, localDisplayName: 'someone' } },
	chatItem: {
		content: { type: 'rcvMsgContent', msgContent: { type: 'text', text } },
		meta: { itemTs }
	}
});

describe('SimpleX bot client', () => {
	it('makes the address the first time, prefers the short link, and turns on auto-accept', async () => {
		const { bot, sock } = botWith((cmd) => {
			if (cmd === '/user') return { type: 'activeUser', user: { userId: 7 } };
			if (cmd === '/_show_address 7') return { type: 'chatCmdError' };
			if (cmd === '/_address 7')
				return {
					type: 'userContactLinkCreated',
					connLinkContact: { connFullLink: fullLink, connShortLink: shortLink }
				};
			if (cmd.startsWith('/_address_settings 7 ')) return { type: 'userContactLinkUpdated' };
			return null;
		});
		expect(await bot.address()).toBe(shortLink);
		const settings = sock().sent.find((m) => m.cmd.startsWith('/_address_settings'))!;
		expect(JSON.parse(settings.cmd.slice('/_address_settings 7 '.length))).toEqual({
			businessAddress: false,
			autoAccept: { acceptIncognito: false }
		});
		// Asked once: the second time comes from memory.
		const n = sock().sent.length;
		expect(await bot.address()).toBe(shortLink);
		expect(sock().sent.length).toBe(n);
	});

	it('uses an address it already has (full link when there is no short one)', async () => {
		const { bot, sock } = botWith((cmd) => {
			if (cmd === '/user') return { type: 'activeUser', user: { userId: 1 } };
			if (cmd === '/_show_address 1')
				return {
					type: 'userContactLink',
					contactLink: { connLinkContact: { connFullLink: fullLink } }
				};
			if (cmd.startsWith('/_address_settings')) return { type: 'userContactLinkUpdated' };
			return null;
		});
		expect(await bot.address()).toBe(fullLink);
		expect(sock().sent.some((m) => m.cmd === '/_address 1')).toBe(false);
	});

	it('sends a text to a contact number in the bot API shape', async () => {
		const { bot, sock } = botWith(() => ({ type: 'newChatItems', chatItems: [] }));
		await bot.send('42', 'hello "there"');
		const cmd = sock().sent[0]!.cmd;
		expect(cmd.startsWith('/_send @42 json ')).toBe(true);
		expect(JSON.parse(cmd.slice('/_send @42 json '.length))).toEqual([
			{ msgContent: { type: 'text', text: 'hello "there"' }, mentions: {} }
		]);
	});

	it('refuses anything that is not a contact number (no command injection)', async () => {
		const { bot, sock } = botWith(() => ({ type: 'newChatItems' }));
		for (const bad of ['', '0', '1 /_delete', '@1', '12a', '1'.repeat(19)]) {
			await expect(bot.send(bad, 'x')).rejects.toBeInstanceOf(SimplexError);
		}
		expect(sock).toBeDefined();
	});

	it('a SimpleX error answer, a send that made nothing, or no bot at all: an error', async () => {
		const { bot } = botWith(() => ({ type: 'chatCmdError', chatError: {} }));
		await expect(bot.send('3', 'x')).rejects.toThrow(/refused/);
		const { bot: b2 } = botWith(() => ({ type: 'cmdOk' }));
		await expect(b2.send('3', 'x')).rejects.toThrow(/not sent/);
		const down = new SimplexBot(5225, () => new FakeSocket(() => null, 'refuse'), 200);
		await expect(down.send('3', 'x')).rejects.toThrow(/not running/);
		const silent = new SimplexBot(5225, () => new FakeSocket(() => null), 30);
		await expect(silent.send('3', 'x')).rejects.toThrow(/in time/);
	});

	it('hears the texts contacts send it, and only those', async () => {
		const { bot, sock } = botWith(() => null);
		const got: SimplexIncoming[] = [];
		bot.onIncoming((m) => got.push(m));
		expect(await bot.keepListening()).toBe(true);
		sock().emit('message', {
			data: JSON.stringify({
				resp: {
					type: 'newChatItems',
					chatItems: [
						directText(9, '12345678'),
						{
							...directText(10, 'group'),
							chatInfo: { type: 'group', groupInfo: {}, contact: { contactId: 10 } }
						},
						{
							...directText(11, 'mine'),
							chatItem: {
								content: { type: 'sndMsgContent', msgContent: { type: 'text', text: 'x' } }
							}
						}
					]
				}
			})
		});
		sock().emit('message', { data: 'not json' });
		expect(got).toEqual([
			{ contactId: '9', text: '12345678', sentAt: new Date('2026-12-22T10:00:00Z') }
		]);
	});

	it('incomingTexts drops items with no time or a non-text message', () => {
		expect(
			incomingTexts({
				type: 'newChatItems',
				chatItems: [
					directText(1, 'a', 'nonsense'),
					{
						...directText(2, 'b'),
						chatItem: {
							content: { type: 'rcvMsgContent', msgContent: { type: 'image' } },
							meta: {}
						}
					}
				]
			})
		).toEqual([]);
	});

	it('connects again after the bot restarted', async () => {
		let opened = 0;
		let last: FakeSocket | null = null;
		const bot = new SimplexBot(
			5225,
			() => {
				opened++;
				return (last = new FakeSocket(() => ({ type: 'newChatItems' })));
			},
			200
		);
		await bot.send('5', 'a');
		last!.close();
		await bot.send('5', 'b');
		expect(opened).toBe(2);
		// Closing, its close event not here yet: not used either.
		last!.readyState = 2;
		await bot.send('5', 'c');
		expect(opened).toBe(3);
	});
});

describe('Blurt notes', () => {
	afterEach(() => resetBlurtNoteCount());
	const sends: Array<[string, string]> = [];
	const sender = (dailyMax: number) => ({
		from: 'site-relay',
		dailyMax,
		send: async (to: string, memo: string) => {
			sends.push([to, memo]);
		}
	});

	it('sends the note as one line to her account', async () => {
		sends.length = 0;
		await sendBlurtNote(sender(5), 'grandma', 'Someone wrote you.\n  Open: http://x/y');
		expect(sends).toEqual([['grandma', 'Someone wrote you. Open: http://x/y']]);
	});

	it('stops at the daily number, and starts again the next day', async () => {
		sends.length = 0;
		const day1 = new Date('2026-12-22T10:00:00Z');
		await sendBlurtNote(sender(2), 'alice', 'n', day1);
		await sendBlurtNote(sender(2), 'bobby', 'n', day1);
		await expect(sendBlurtNote(sender(2), 'carol', 'n', day1)).rejects.toBeInstanceOf(
			BlurtNoteCapReached
		);
		await sendBlurtNote(sender(2), 'carol', 'n', new Date('2026-12-23T00:00:01Z'));
		expect(sends.map((s) => s[0])).toEqual(['alice', 'bobby', 'carol']);
	});

	it('a send that fails still counts (the chain may have taken it)', async () => {
		const s = {
			from: 'site-relay',
			dailyMax: 1,
			send: async () => Promise.reject(new Error('rpc'))
		};
		await expect(sendBlurtNote(s, 'alice', 'n')).rejects.toThrow('rpc');
		await expect(sendBlurtNote(s, 'alice', 'n')).rejects.toBeInstanceOf(BlurtNoteCapReached);
	});

	it('never to the site itself or to something that is not an account', async () => {
		sends.length = 0;
		await expect(sendBlurtNote(sender(9), 'site-relay', 'n')).rejects.toThrow(/site itself/);
		for (const bad of ['', 'A', 'x', 'bad name', 'ends-', '1abc']) {
			await expect(sendBlurtNote(sender(9), bad, 'n')).rejects.toThrow(/not a Blurt account/);
		}
		expect(sends).toEqual([]);
	});

	it('dispatch sends a Blurt notice through the sender', async () => {
		sends.length = 0;
		const cfg = { blurt: sender(9), simplex: null } as unknown as NotifyConfig;
		await dispatch(cfg, 'blurt', 'grandma', { subject: 's', text: 'note' });
		expect(sends).toEqual([['grandma', 'note']]);
		await expect(
			dispatch({ blurt: null } as unknown as NotifyConfig, 'blurt', 'grandma', {
				subject: 's',
				text: 'n'
			})
		).rejects.toThrow(/not offered/);
	});
});

describe('config for the new channels', () => {
	const base = {
		MORPHIT_INSTANCE_ORIGIN: 'https://site.example',
		MORPHIT_NOTIFY_XMPP_JID: 'bot@x.org',
		MORPHIT_NOTIFY_XMPP_PASSWORD: 'p'
	};
	const signer = { from: 'site-relay', send: async () => undefined };
	const tor = { torSocks: '127.0.0.1:9050', hiddenOnly: false };

	it('Blurt notes are offered with the default daily number when nothing is set', async () => {
		const cfg = await notifyConfigFromEnv(base, tor, signer);
		expect(cfg.blurt?.dailyMax).toBe(BLURT_NOTES_DAILY_MAX_DEFAULT);
		expect(offeredChannels(cfg)).toEqual(['xmpp', 'blurt']);
	});

	it('the operator sets the daily number, 0 or off turns them off; nonsense is the default', async () => {
		expect(
			(await notifyConfigFromEnv({ ...base, MORPHIT_NOTIFY_BLURT_DAILY_MAX: '25' }, tor, signer))
				.blurt?.dailyMax
		).toBe(25);
		const zero = await notifyConfigFromEnv(
			{ ...base, MORPHIT_NOTIFY_BLURT_DAILY_MAX: '0' },
			tor,
			signer
		);
		expect(offeredChannels(zero)).toEqual(['xmpp']);
		const off = await notifyConfigFromEnv({ ...base, MORPHIT_NOTIFY_BLURT: 'OFF' }, tor, signer);
		expect(off.blurt).toBeNull();
		for (const junk of ['-3', '1.5', 'lots', ' ']) {
			const c = await notifyConfigFromEnv(
				{ ...base, MORPHIT_NOTIFY_BLURT_DAILY_MAX: junk },
				tor,
				signer
			);
			expect(c.blurt?.dailyMax).toBe(BLURT_NOTES_DAILY_MAX_DEFAULT);
		}
		// No signer (the relay's key is not there): never offered.
		expect((await notifyConfigFromEnv(base, tor)).blurt).toBeNull();
	});

	it('SimpleX needs Tor and a port, and shows after Session in the card order', async () => {
		const cfg = await notifyConfigFromEnv(
			{ ...base, MORPHIT_NOTIFY_SIMPLEX_PORT: '5225' },
			tor,
			signer
		);
		expect(cfg.simplex).toEqual({ port: 5225 });
		expect(offeredChannels(cfg)).toEqual(['simplex', 'xmpp', 'blurt']);
		const noTor = await notifyConfigFromEnv(
			{ ...base, MORPHIT_NOTIFY_SIMPLEX_PORT: '5225' },
			{ torSocks: '', hiddenOnly: false }
		);
		expect(noTor.simplex).toBeNull();
		expect(noTor.off.simplex).toBe('no_tor');
		const bad = await notifyConfigFromEnv({ ...base, MORPHIT_NOTIFY_SIMPLEX_PORT: 'x' }, tor);
		expect(bad.off.simplex).toBe('incomplete');
	});
});

describe('worker: linking SimpleX by code', () => {
	function setup(linkResult: { account: string; locale: string } | null, waiting = true) {
		const linked: Array<[string, string, string]> = [];
		const replies: Array<[string, string]> = [];
		const store = {
			botCodeWaiting: async (ch: string) => ch === 'simplex' && waiting,
			linkBotChat: async (ch: string, code: string, contact: string) => {
				linked.push([ch, code, contact]);
				return linkResult;
			}
		} as unknown as OfflineNotifyStore;
		const bot = {
			send: async (id: string, text: string) => {
				replies.push([id, text]);
			},
			onIncoming: () => () => undefined,
			keepListening: async () => true
		} as unknown as SimplexBot;
		const cfg = {
			siteName: 'Test',
			simplex: { port: 5225 },
			telegram: null
		} as unknown as NotifyConfig;
		const w = new OfflineNotifyWorker(
			cfg,
			store,
			new Presence(),
			() => new Date('2026-12-22T10:00:05Z'),
			bot
		);
		return { w, linked, replies };
	}
	const msg = (text: string, contactId = '7'): SimplexIncoming => ({
		contactId,
		text,
		sentAt: new Date('2026-12-22T10:00:00Z')
	});

	it('a right code links the contact and answers it', async () => {
		const { w, linked, replies } = setup({ account: 'grandma', locale: 'en' });
		await w.simplexText(msg(' 12345678 '));
		expect(linked).toEqual([['simplex', '12345678', '7']]);
		expect(replies.length).toBe(1);
		expect(replies[0]![0]).toBe('7');
		expect(replies[0]![1]).toContain('Test');
	});

	it('anything that is not a code, or no code waiting: nothing asked, nothing answered', async () => {
		const a = setup({ account: 'g', locale: 'en' });
		await a.w.simplexText(msg('hello'));
		expect(a.linked).toEqual([]);
		const b = setup({ account: 'g', locale: 'en' }, false);
		await b.w.simplexText(msg('12345678'));
		expect(b.linked).toEqual([]);
		expect(b.replies).toEqual([]);
	});

	it('a contact that sends too many wrong codes is not listened to', async () => {
		const { w, linked, replies } = setup(null);
		for (let i = 0; i < TELEGRAM_CHAT_TRIES + 3; i++) await w.simplexText(msg('11111111'));
		expect(linked.length).toBe(TELEGRAM_CHAT_TRIES);
		expect(replies).toEqual([]);
		// Another contact still is.
		await w.simplexText(msg('22222222', '8'));
		expect(linked.length).toBe(TELEGRAM_CHAT_TRIES + 1);
	});
});

/** A WebSocket server just big enough for SimpleX's bot API (RFC 6455 text
 *  frames), answering each command by `answer` and able to push events. */
async function wsServer(answer: (cmd: string) => Record<string, unknown>) {
	const sockets: Socket[] = [];
	const frame = (obj: unknown): Buffer => {
		const body = Buffer.from(JSON.stringify(obj));
		const head =
			body.length < 126
				? Buffer.from([0x81, body.length])
				: Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]);
		return Buffer.concat([head, body]);
	};
	const server = createServer();
	server.on('upgrade', (req, socket: Socket) => {
		sockets.push(socket);
		const accept = createHash('sha1')
			.update(`${String(req.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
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
			const m = JSON.parse(data.toString()) as { corrId: string; cmd: string };
			socket.write(frame({ corrId: m.corrId, resp: answer(m.cmd) }));
		});
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
	const a = server.address();
	return {
		port: typeof a === 'object' && a ? a.port : 0,
		push: (resp: unknown) => {
			for (const s of sockets) s.write(frame({ resp }));
		},
		close: () => {
			for (const s of sockets) s.destroy();
			server.close();
		}
	};
}

describe("SimpleX bot client with Node's own WebSocket", () => {
	it('makes the address, sends a message and hears a code over a real WebSocket', async () => {
		const cmds: string[] = [];
		const srv = await wsServer((cmd) => {
			cmds.push(cmd);
			if (cmd === '/user') return { type: 'activeUser', user: { userId: 3 } };
			if (cmd === '/_show_address 3') return { type: 'chatCmdError', chatError: {} };
			if (cmd === '/_address 3')
				return { type: 'userContactLinkCreated', connLinkContact: { connFullLink: fullLink } };
			if (cmd.startsWith('/_address_settings 3 ')) return { type: 'userContactLinkUpdated' };
			if (cmd.startsWith('/_send @')) return { type: 'newChatItems', chatItems: [] };
			return { type: 'chatCmdError' };
		});
		const bot = new SimplexBot(srv.port);
		try {
			expect(await bot.address()).toBe(fullLink);
			await bot.send('12', 'a note é');
			const got: SimplexIncoming[] = [];
			bot.onIncoming((m) => got.push(m));
			srv.push({ type: 'newChatItems', chatItems: [directText(12, '12345678')] });
			for (let i = 0; i < 50 && got.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
			expect(got.map((m) => [m.contactId, m.text])).toEqual([['12', '12345678']]);
			expect(cmds.at(-1)).toBe(
				'/_send @12 json [{"msgContent":{"type":"text","text":"a note é"},"mentions":{}}]'
			);
		} finally {
			bot.close();
			srv.close();
		}
	});

	it('no bot listening: a plain error, not a hang', async () => {
		const srv = await wsServer(() => ({}));
		const port = srv.port;
		srv.close();
		const bot = new SimplexBot(port);
		await expect(bot.send('1', 'x')).rejects.toBeInstanceOf(SimplexError);
	});
});
