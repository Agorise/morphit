/**
 * Offline notices — SimpleX (simplex.chat), through the site's own SimpleX bot
 * (v1.24.12).
 *
 * The bot is SimpleX's own command-line program, `simplex-chat`, run by the
 * server's install as a local service: `-p <port>` makes it answer on a
 * WebSocket that listens on localhost only (SimpleX: "CLI binds only to
 * localhost"), `-x` sends everything it does through this server's Tor, so
 * SimpleX's servers never see the site's address. This file speaks that
 * WebSocket's documented bot API (bots/api in SimpleX's repository): a command
 * is `{corrId, cmd}`, its answer `{corrId, resp}`, an event `{resp}`. No SimpleX
 * library is used.
 *
 * SimpleX has no user names: nobody can be written to first. So, as with
 * Telegram, she links the bot herself: the Settings card shows the bot's
 * SimpleX address (it accepts every contact request by itself) and a code;
 * she connects and sends the code; the relay sees it arrive (newChatItems)
 * and keeps the contact's number, sealed, as her address. A notice is then a
 * text message to that contact. The relay reads nothing else she sends.
 *
 * The WebSocket has no authentication (any process on this server could use
 * it); it is the operator's own machine.
 */

/** What a WebSocket must offer here (Node's global WebSocket does). */
export interface SocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(): void;
	addEventListener(type: 'open' | 'close' | 'error', fn: () => void): void;
	addEventListener(type: 'message', fn: (ev: { data: unknown }) => void): void;
}
export type OpenSocket = (url: string) => SocketLike;

const OPEN = 1;
/** Time for one command's answer. */
export const SIMPLEX_COMMAND_MS = 30_000;

export class SimplexError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SimplexError';
	}
}

/** A text she sent the bot: from which contact, when. */
export interface SimplexIncoming {
	readonly contactId: string;
	readonly text: string;
	readonly sentAt: Date;
}

type Resp = Record<string, unknown> & { type?: unknown };

const defaultOpen: OpenSocket = (url) =>
	new (globalThis as unknown as { WebSocket: new (u: string) => SocketLike }).WebSocket(url);

export class SimplexBot {
	private socket: SocketLike | null = null;
	private connecting: Promise<SocketLike> | null = null;
	private nextId = 1;
	private readonly pending = new Map<
		string,
		{ resolve: (r: Resp) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
	>();
	private readonly listeners = new Set<(m: SimplexIncoming) => void>();
	private userIdCache: number | null = null;
	private addressCache: string | null = null;

	constructor(
		private readonly port: number,
		private readonly open: OpenSocket = defaultOpen,
		private readonly commandMs = SIMPLEX_COMMAND_MS
	) {}

	private connect(): Promise<SocketLike> {
		if (this.socket !== null && this.socket.readyState === OPEN)
			return Promise.resolve(this.socket);
		this.connecting ??= new Promise<SocketLike>((resolve, reject) => {
			let ws: SocketLike;
			try {
				ws = this.open(`ws://127.0.0.1:${this.port}`);
			} catch (err) {
				reject(new SimplexError(`cannot open: ${err instanceof Error ? err.name : 'error'}`));
				return;
			}
			let opened = false;
			ws.addEventListener('open', () => {
				opened = true;
				this.socket = ws;
				resolve(ws);
			});
			ws.addEventListener('error', () => {
				if (!opened) reject(new SimplexError('the SimpleX bot is not running'));
			});
			ws.addEventListener('close', () => {
				if (this.socket === ws) this.socket = null;
				for (const [id, p] of this.pending) {
					clearTimeout(p.timer);
					p.reject(new SimplexError('the SimpleX bot closed the connection'));
					this.pending.delete(id);
				}
				if (!opened) reject(new SimplexError('the SimpleX bot is not running'));
			});
			ws.addEventListener('message', (ev) => this.onMessage(ev.data));
		}).finally(() => {
			this.connecting = null;
		});
		return this.connecting;
	}

	private onMessage(data: unknown): void {
		let msg: { corrId?: unknown; resp?: unknown; result?: unknown };
		try {
			msg = JSON.parse(typeof data === 'string' ? data : String(data)) as typeof msg;
		} catch {
			return;
		}
		const resp = (msg.resp ?? msg.result) as Resp | undefined;
		if (resp === undefined || resp === null || typeof resp !== 'object') return;
		const corr = typeof msg.corrId === 'string' ? msg.corrId : null;
		if (corr !== null && this.pending.has(corr)) {
			const p = this.pending.get(corr)!;
			this.pending.delete(corr);
			clearTimeout(p.timer);
			p.resolve(resp);
			return;
		}
		if (resp.type === 'newChatItems') {
			for (const m of incomingTexts(resp)) for (const fn of this.listeners) fn(m);
		}
	}

	/** One command and its answer; a SimpleX error answer throws. */
	async command(cmd: string): Promise<Resp> {
		const ws = await this.connect();
		const corrId = `m${this.nextId++}`;
		const resp = await new Promise<Resp>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(corrId);
				reject(new SimplexError('the SimpleX bot did not answer in time'));
			}, this.commandMs);
			this.pending.set(corrId, { resolve, reject, timer });
			ws.send(JSON.stringify({ corrId, cmd }));
		});
		if (resp.type === 'chatCmdError' || resp.type === 'chatError') {
			throw new SimplexError(`SimpleX refused: ${String(resp.type)}`);
		}
		return resp;
	}

	/** Texts sent to the bot (a link code). Heard while connected: see
	 *  {@link keepListening}. */
	onIncoming(fn: (m: SimplexIncoming) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** (Re)connect when the bot restarted; never throws. */
	async keepListening(): Promise<boolean> {
		try {
			await this.connect();
			return true;
		} catch {
			return false;
		}
	}

	async userId(): Promise<number> {
		if (this.userIdCache !== null) return this.userIdCache;
		const r = await this.command('/user');
		const id = (r.user as { userId?: unknown } | undefined)?.userId;
		if (r.type !== 'activeUser' || typeof id !== 'number')
			throw new SimplexError('the SimpleX bot has no profile');
		this.userIdCache = id;
		return id;
	}

	/**
	 * The bot's SimpleX address (the short link when there is one), made the
	 * first time, and set to accept every contact request by itself.
	 */
	async address(): Promise<string> {
		if (this.addressCache !== null) return this.addressCache;
		const uid = await this.userId();
		let link: unknown;
		try {
			const r = await this.command(`/_show_address ${uid}`);
			link = (r.contactLink as { connLinkContact?: unknown } | undefined)?.connLinkContact;
		} catch (err) {
			if (!(err instanceof SimplexError)) throw err;
			const r = await this.command(`/_address ${uid}`);
			link = r.connLinkContact;
		}
		const l = link as { connFullLink?: unknown; connShortLink?: unknown } | undefined;
		const address =
			typeof l?.connShortLink === 'string' && l.connShortLink !== ''
				? l.connShortLink
				: typeof l?.connFullLink === 'string'
					? l.connFullLink
					: null;
		if (address === null) throw new SimplexError('the SimpleX bot has no address');
		await this.command(
			`/_address_settings ${uid} ${JSON.stringify({
				businessAddress: false,
				autoAccept: { acceptIncognito: false }
			})}`
		);
		this.addressCache = address;
		return address;
	}

	/** A text message to the contact `contactId` (her linked address). */
	async send(contactId: string, text: string): Promise<void> {
		if (!/^[1-9][0-9]{0,17}$/.test(contactId)) throw new SimplexError('not a contact');
		const r = await this.command(
			`/_send @${contactId} json ${JSON.stringify([
				{ msgContent: { type: 'text', text }, mentions: {} }
			])}`
		);
		if (r.type !== 'newChatItems') throw new SimplexError('the message was not sent');
	}

	close(): void {
		this.socket?.close();
		this.socket = null;
	}
}

/** The texts in a newChatItems event that contacts sent the bot directly. */
export function incomingTexts(resp: Resp): SimplexIncoming[] {
	const out: SimplexIncoming[] = [];
	const items = Array.isArray(resp.chatItems) ? (resp.chatItems as unknown[]) : [];
	for (const it of items) {
		const ci = it as {
			chatInfo?: { type?: unknown; contact?: { contactId?: unknown } };
			chatItem?: {
				content?: { type?: unknown; msgContent?: { type?: unknown; text?: unknown } };
				meta?: { itemTs?: unknown };
			};
		};
		if (ci.chatInfo?.type !== 'direct') continue;
		const id = ci.chatInfo.contact?.contactId;
		const content = ci.chatItem?.content;
		if (content?.type !== 'rcvMsgContent' || content.msgContent?.type !== 'text') continue;
		const text = content.msgContent.text;
		const ts = Date.parse(String(ci.chatItem?.meta?.itemTs ?? ''));
		if (typeof id !== 'number' || typeof text !== 'string' || !Number.isFinite(ts)) continue;
		out.push({ contactId: String(id), text, sentAt: new Date(ts) });
	}
	return out;
}

/** One bot per port for the whole relay (one WebSocket). */
const bots = new Map<number, SimplexBot>();
export function simplexBot(port: number): SimplexBot {
	let b = bots.get(port);
	if (b === undefined) {
		b = new SimplexBot(port);
		bots.set(port, b);
	}
	return b;
}

/** Send a notice or a code-linked reply to her SimpleX contact. */
export async function sendSimplex(
	cfg: { port: number },
	contactId: string,
	text: string
): Promise<void> {
	await simplexBot(cfg.port).send(contactId, text);
}
