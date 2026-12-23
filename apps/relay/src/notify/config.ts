/**
 * Offline notices — which channels this instance offers, from the operator's
 * settings (/etc/morphit/relay-notify.env, written by
 * `sudo morphit-ops offline-notify`; root:morphit-relay 0640). PURE.
 *
 * A channel is offered only when it is fully set up. On a zero-clearnet
 * instance a channel is offered only when its server is an .onion address
 * (Telegram and Session never are), and the link in a notice is the
 * instance's .onion address.
 */

import type { Channel } from './addresses.ts';
import type { MatrixConfig } from './channels/matrix.ts';
import type { SmtpConfig } from './channels/smtp.ts';
import type { TelegramConfig } from './channels/telegram.ts';
import type { XmppConfig } from './channels/xmpp.ts';
import { isOnionHost, type NetPolicy } from './net.ts';
import { sessionIdOf } from './channels/session.ts';
import { sanitizeBrandName } from '@morphit/operator-config';

/** Which of the site's addresses a user's links open (store.ts LinkNet). */
export type NotifyLinkNet = 'clearnet' | 'tor' | 'i2p' | 'loki';

export interface NotifyConfig {
	/** The site's name as visitors see it ("Vigilante Trading"). */
	readonly siteName: string;
	/** Who signed requests are for (sig.ts): this instance's relay account,
	 *  unique in the federation. Told to the browser by /v1/notify/channels. */
	readonly audience: string;
	/** Origin the links in notices open by default (https://site, or the
	 *  .onion on a zero-clearnet site); null when there is none. */
	readonly linkOrigin: string | null;
	/** The site's address on each network, where it has one. A user who set
	 *  her notices up over Tor gets links to the .onion (and so on). */
	readonly linkOrigins: Readonly<Record<NotifyLinkNet, string | null>>;
	readonly policy: NetPolicy;
	readonly email: SmtpConfig | null;
	readonly matrix: MatrixConfig | null;
	readonly xmpp: XmppConfig | null;
	readonly telegram: TelegramConfig | null;
	readonly session: { readonly mnemonic: string; readonly sessionId: string } | null;
	/** v1.24.12: the SimpleX bot — the local simplex-chat program's WebSocket
	 *  port (it listens on localhost only), set by the server's install. */
	readonly simplex: { readonly port: number } | null;
	/** v1.24.12: notes to her own Blurt account, as a transfer from the relay's
	 *  account with the note as its memo. `send` is the relay's signer;
	 *  `dailyMax` bounds what the site spends on them in a day. */
	readonly blurt: BlurtNoteSender | null;
	/** Why a channel with settings is still off: its server is not an .onion on
	 *  a zero-clearnet site, its settings are incomplete, or (Session) this server
	 *  runs no Tor. */
	readonly off: Partial<Record<Channel, 'zero_clearnet' | 'incomplete' | 'no_tor'>>;
}

type Env = Record<string, string | undefined>;

export interface BlurtNoteSender {
	/** The relay's account: the notes come from it. */
	readonly from: string;
	/** Sends `amount` BLURT to `to` with `memo`; throws when it was not sent. */
	readonly send: (to: string, memo: string) => Promise<void>;
	/** Notes the site sends to Blurt accounts in one day, at most. */
	readonly dailyMax: number;
}

/** v1.24.12: what a Blurt note costs the site besides the network fee. */
export const BLURT_NOTE_AMOUNT = 0.001;
export const BLURT_NOTES_DAILY_MAX_DEFAULT = 200;

const v = (env: Env, k: string): string => (env[k] ?? '').trim().replace(/^(['"])(.*)\1$/, '$2');

function hostOf(url: string): string | null {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return null;
	}
}

/** The site's name: its brand name, else its instance name, else its host. */
export function siteNameFromEnv(env: Env): string {
	return (
		// The same rule as the site's own pages: a brand name they would not
		// show is not put in a note either.
		(sanitizeBrandName(v(env, 'MORPHIT_INSTANCE_BRAND_NAME')) ?? '') ||
		v(env, 'MORPHIT_INSTANCE_NAME') ||
		hostOf(v(env, 'MORPHIT_INSTANCE_ORIGIN')) ||
		'Morphit'
	);
}

/** The site's address on every network it has one on. */
export function linkOriginsFromEnv(
	env: Env,
	hiddenOnly: boolean
): Record<NotifyLinkNet, string | null> {
	const host = (k: string): string =>
		v(env, k)
			.replace(/^https?:\/\//, '')
			.replace(/\/.*$/, '')
			.toLowerCase();
	const tor = host('MORPHIT_INSTANCE_TOR_ADDRESS');
	const i2p = host('MORPHIT_INSTANCE_I2P_B32_ADDRESS');
	const loki = host('MORPHIT_INSTANCE_LOKINET_ADDRESS');
	// Never a clearnet link on a zero-clearnet site.
	const clear = linkOriginFromEnv(env, false);
	return {
		clearnet: hiddenOnly ? null : clear?.startsWith('https://') ? clear : null,
		tor: /^[a-z2-7]{56}\.onion$/.test(tor) ? `http://${tor}` : null,
		i2p: /^[a-z2-7]{52,}\.b32\.i2p$/.test(i2p) ? `http://${i2p}` : null,
		loki: /^[a-z0-9][a-z0-9-]{1,62}\.loki$/.test(loki) ? `http://${loki}` : null
	};
}

/** The link origin for a user who set her notices up over `net`: that
 *  network's address when the site has one, else the default. PURE. */
export function linkOriginFor(
	cfg: Pick<NotifyConfig, 'linkOrigin' | 'linkOrigins'>,
	net: NotifyLinkNet
): string | null {
	return cfg.linkOrigins[net] ?? cfg.linkOrigin;
}

/** Where a notice's link points. */
export function linkOriginFromEnv(env: Env, hiddenOnly: boolean): string | null {
	const onionRaw = v(env, 'MORPHIT_INSTANCE_TOR_ADDRESS')
		.replace(/^https?:\/\//, '')
		.replace(/\/.*$/, '');
	const onion = /^[a-z2-7]{56}\.onion$/i.test(onionRaw) ? `http://${onionRaw.toLowerCase()}` : null;
	if (hiddenOnly) return onion;
	const origin = v(env, 'MORPHIT_INSTANCE_ORIGIN');
	try {
		const u = new URL(origin);
		if (u.protocol === 'https:' && !u.hostname.endsWith('.invalid')) return `https://${u.host}`;
	} catch {
		/* fall through */
	}
	return onion;
}

function port(raw: string, dflt: number): number {
	const n = Number(raw);
	return Number.isInteger(n) && n > 0 && n < 65536 ? n : dflt;
}

export async function notifyConfigFromEnv(
	env: Env,
	net: NetPolicy,
	/** v1.24.12: the relay's signer for Blurt notes (main.ts), when it has one. */
	blurtSigner: { readonly from: string; readonly send: BlurtNoteSender['send'] } | null = null
): Promise<NotifyConfig> {
	const off: NotifyConfig['off'] = {};
	const reachable = (host: string): boolean => !net.hiddenOnly || isOnionHost(host);

	let email: SmtpConfig | null = null;
	if (v(env, 'MORPHIT_NOTIFY_EMAIL_HOST') !== '') {
		const host = v(env, 'MORPHIT_NOTIFY_EMAIL_HOST');
		const security = v(env, 'MORPHIT_NOTIFY_EMAIL_SECURITY') === 'tls' ? 'tls' : 'starttls';
		const cfg: SmtpConfig = {
			host,
			port: port(v(env, 'MORPHIT_NOTIFY_EMAIL_PORT'), security === 'tls' ? 465 : 587),
			security,
			user: v(env, 'MORPHIT_NOTIFY_EMAIL_USER'),
			password: v(env, 'MORPHIT_NOTIFY_EMAIL_PASSWORD'),
			from: v(env, 'MORPHIT_NOTIFY_EMAIL_FROM')
		};
		if (cfg.user === '' || cfg.password === '' || !/^[^\s@<>]+@[^\s@<>]+$/.test(cfg.from))
			off.email = 'incomplete';
		else if (!reachable(host)) off.email = 'zero_clearnet';
		else email = cfg;
	}

	let matrix: MatrixConfig | null = null;
	if (v(env, 'MORPHIT_NOTIFY_MATRIX_HOMESERVER') !== '') {
		const homeserver = v(env, 'MORPHIT_NOTIFY_MATRIX_HOMESERVER').replace(/\/+$/, '');
		const host = hostOf(homeserver);
		const cfg: MatrixConfig = {
			homeserver,
			accessToken: v(env, 'MORPHIT_NOTIFY_MATRIX_TOKEN'),
			userId: v(env, 'MORPHIT_NOTIFY_MATRIX_USER_ID')
		};
		if (host === null || cfg.accessToken === '' || !/^@[^:\s]+:\S+$/.test(cfg.userId))
			off.matrix = 'incomplete';
		else if (!reachable(host)) off.matrix = 'zero_clearnet';
		else matrix = cfg;
	}

	let xmpp: XmppConfig | null = null;
	if (v(env, 'MORPHIT_NOTIFY_XMPP_JID') !== '') {
		const jid = v(env, 'MORPHIT_NOTIFY_XMPP_JID').toLowerCase();
		const domain = jid.slice(jid.indexOf('@') + 1);
		const security = v(env, 'MORPHIT_NOTIFY_XMPP_SECURITY') === 'tls' ? 'tls' : 'starttls';
		const cfg: XmppConfig = {
			jid,
			password: v(env, 'MORPHIT_NOTIFY_XMPP_PASSWORD'),
			host: v(env, 'MORPHIT_NOTIFY_XMPP_HOST') || domain,
			port: port(v(env, 'MORPHIT_NOTIFY_XMPP_PORT'), security === 'tls' ? 5223 : 5222),
			security
		};
		if (!/^[^@\s]+@[^@\s]+$/.test(jid) || cfg.password === '') off.xmpp = 'incomplete';
		else if (!reachable(cfg.host)) off.xmpp = 'zero_clearnet';
		else xmpp = cfg;
	}

	let telegram: TelegramConfig | null = null;
	if (v(env, 'MORPHIT_NOTIFY_TELEGRAM_TOKEN') !== '') {
		const cfg: TelegramConfig = {
			token: v(env, 'MORPHIT_NOTIFY_TELEGRAM_TOKEN'),
			username: v(env, 'MORPHIT_NOTIFY_TELEGRAM_USERNAME').replace(/^@/, '')
		};
		if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(cfg.token) || !/^[A-Za-z0-9_]{5,32}$/.test(cfg.username))
			off.telegram = 'incomplete';
		else if (net.hiddenOnly) off.telegram = 'zero_clearnet';
		else telegram = cfg;
	}

	let session: NotifyConfig['session'] = null;
	if (v(env, 'MORPHIT_NOTIFY_SESSION_MNEMONIC') !== '') {
		const mnemonic = v(env, 'MORPHIT_NOTIFY_SESSION_MNEMONIC').replace(/\s+/g, ' ');
		const sessionId = await sessionIdOf(mnemonic);
		if (sessionId === null) off.session = 'incomplete';
		else if (net.hiddenOnly) off.session = 'zero_clearnet';
		else if (net.torSocks === '') off.session = 'no_tor';
		else session = { mnemonic, sessionId };
	}

	// v1.24.12: SimpleX, when the server's install runs the bot (simplex-chat
	// on localhost; it reaches SimpleX's servers through this server's Tor).
	let simplex: NotifyConfig['simplex'] = null;
	if (v(env, 'MORPHIT_NOTIFY_SIMPLEX_PORT') !== '') {
		const p = port(v(env, 'MORPHIT_NOTIFY_SIMPLEX_PORT'), 0);
		if (p === 0) off.simplex = 'incomplete';
		else if (net.torSocks === '') off.simplex = 'no_tor';
		else simplex = { port: p };
	}

	// v1.24.12: Blurt notes, unless the operator turned them off.
	let blurt: NotifyConfig['blurt'] = null;
	if (blurtSigner !== null && v(env, 'MORPHIT_NOTIFY_BLURT').toLowerCase() !== 'off') {
		// Unset (or not a whole number): the default. 0 turns the notes off.
		const raw = v(env, 'MORPHIT_NOTIFY_BLURT_DAILY_MAX');
		const max = /^[0-9]{1,7}$/.test(raw) ? Number(raw) : NaN;
		blurt = {
			...blurtSigner,
			dailyMax: Number.isInteger(max) && max >= 0 ? max : BLURT_NOTES_DAILY_MAX_DEFAULT
		};
	}

	return {
		siteName: siteNameFromEnv(env),
		audience: v(env, 'MORPHIT_RELAY_ACCOUNT') || siteNameFromEnv(env),
		linkOrigin: linkOriginFromEnv(env, net.hiddenOnly),
		linkOrigins: linkOriginsFromEnv(env, net.hiddenOnly),
		policy: net,
		email,
		matrix,
		xmpp,
		telegram,
		session,
		simplex,
		blurt,
		off
	};
}

/** The channels this instance offers right now. */
export function offeredChannels(cfg: NotifyConfig): Channel[] {
	if (cfg.linkOrigin === null) return [];
	const out: Channel[] = [];
	// In the order the Settings card shows them.
	if (cfg.matrix) out.push('matrix');
	if (cfg.session) out.push('session');
	if (cfg.simplex) out.push('simplex');
	if (cfg.xmpp) out.push('xmpp');
	if (cfg.telegram) out.push('telegram');
	if (cfg.email) out.push('email');
	if (cfg.blurt && cfg.blurt.dailyMax > 0) out.push('blurt');
	return out;
}
