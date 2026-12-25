/**
 * Your own circle of trust (v1.24.11, ADR-0055 M3).
 *
 * A sock-puppet ring can give itself a high score, but it cannot get into
 * YOUR circle: the people you traded with and rated 4★ or more, and the
 * people THEY rated 4★ or more. Order cards and the chat header show the
 * nearest link:
 *
 *   "You rated them ★★★★★"            (amber at 2★ or fewer; in a chat,
 *                                       only the amber warning — v1.24.13)
 *   "You traded with them before"
 *   "Rated 4★ or more by 3 people you trust"
 *
 * Worked out in the browser from public chain data (GET
 * /v1/accounts/:account/partners): your partners, then the lists of the
 * newest MAX_TRUSTED_LISTS people you trust. Nothing about who you trust is
 * sent anywhere it is not already public (your reviews are on the chain).
 */
import { writable, type Readable } from 'svelte/store';
import type { TradingPartner } from '@morphit/indexer-client';
import { getPartners } from '$lib/indexer/client';

/** A rating at least this high makes a partner trusted, and their own
 *  ratings this high vouch for someone. */
export const TRUSTED_MIN_RATING = 4;
/** You rated them this low or lower: shown in amber. */
export const POOR_MAX_RATING = 2;
/** The lists of at most this many trusted partners are read (the newest). */
export const MAX_TRUSTED_LISTS = 25;
/** A circle is read again after this long. */
export const TRUST_CIRCLE_TTL_MS = 10 * 60_000;
/** Lists read at once. */
const CONCURRENCY = 4;

export interface TrustCircle {
	readonly me: string;
	/** My partners: the rating I gave each (null: none). */
	readonly mine: ReadonlyMap<string, number | null>;
	/** Accounts rated 4★+ by someone I trust → who. */
	readonly vouchedBy: ReadonlyMap<string, ReadonlySet<string>>;
}

export type TrustMarker =
	| { readonly kind: 'you_rated'; readonly rating: number; readonly poor: boolean }
	| { readonly kind: 'traded_before' }
	| { readonly kind: 'vouched'; readonly n: number };

/** The partners I rated 4★ or more, newest first, at most MAX_TRUSTED_LISTS. */
export function trustedOf(mine: readonly TradingPartner[]): string[] {
	return mine
		.filter((p) => p.rating_given !== null && p.rating_given >= TRUSTED_MIN_RATING)
		.slice(0, MAX_TRUSTED_LISTS)
		.map((p) => p.account);
}

/** PURE: the circle from my partners and the lists of those I trust. */
export function buildTrustCircle(
	me: string,
	mine: readonly TradingPartner[],
	listsOfTrusted: ReadonlyMap<string, readonly TradingPartner[]>
): TrustCircle {
	const m = new Map<string, number | null>();
	for (const p of mine) if (p.account !== me && !m.has(p.account)) m.set(p.account, p.rating_given);
	const trusted = new Set(trustedOf(mine));
	const vouchedBy = new Map<string, Set<string>>();
	for (const [who, list] of listsOfTrusted) {
		if (!trusted.has(who)) continue;
		for (const p of list) {
			if (p.account === me || p.account === who) continue;
			if (p.rating_given === null || p.rating_given < TRUSTED_MIN_RATING) continue;
			let s = vouchedBy.get(p.account);
			if (!s) vouchedBy.set(p.account, (s = new Set()));
			s.add(who);
		}
	}
	return { me, mine: m, vouchedBy };
}

/**
 * PURE: what to show about `account`, or null.
 *
 * `where` (v1.24.13): on an order card ('card', the default) your own rating
 * of them shows. In a chat ('chat') a GOOD rating you gave is left out — you
 * are already talking to them, and an earlier trade that went well says
 * nothing about this one — so the chat shows the circle's word instead, if
 * any. A poor rating (2★ or fewer) still shows there, as a warning.
 */
export function trustMarkerFor(
	circle: TrustCircle | null,
	account: string,
	where: 'card' | 'chat' = 'card'
): TrustMarker | null {
	if (circle === null || account === circle.me) return null;
	if (circle.mine.has(account)) {
		const r = circle.mine.get(account) ?? null;
		if (r === null) return { kind: 'traded_before' };
		const poor = r <= POOR_MAX_RATING;
		if (poor || where === 'card') return { kind: 'you_rated', rating: r, poor };
	}
	const n = circle.vouchedBy.get(account)?.size ?? 0;
	return n > 0 ? { kind: 'vouched', n } : null;
}

const _circle = writable<TrustCircle | null>(null);
/** The viewer's circle (null until read, or when it cannot be). */
export const trustCircle: Readable<TrustCircle | null> = { subscribe: _circle.subscribe };

let readFor: { me: string; at: number } | null = null;
let inflight: Promise<void> | null = null;

/** Read the viewer's circle unless it was read for them in the last
 *  TRUST_CIRCLE_TTL_MS. Never throws; a failed read leaves what was there. */
export function ensureTrustCircle(me: string, now: number = Date.now()): Promise<void> {
	if (!me) return Promise.resolve();
	if (readFor !== null && readFor.me === me && now - readFor.at < TRUST_CIRCLE_TTL_MS) {
		return inflight ?? Promise.resolve();
	}
	readFor = { me, at: now };
	inflight = (async () => {
		// Through a promise, so even a synchronous throw is "no answer".
		const r = await Promise.resolve()
			.then(() => getPartners(me))
			.catch(() => null);
		if (!r || !r.ok) {
			readFor = null;
			return;
		}
		const mine = r.data.partners;
		const trusted = trustedOf(mine);
		const lists = new Map<string, readonly TradingPartner[]>();
		for (let i = 0; i < trusted.length; i += CONCURRENCY) {
			await Promise.all(
				trusted.slice(i, i + CONCURRENCY).map(async (who) => {
					const l = await Promise.resolve()
						.then(() => getPartners(who))
						.catch(() => null);
					if (l && l.ok) lists.set(who, l.data.partners);
				})
			);
		}
		_circle.set(buildTrustCircle(me, mine, lists));
	})().finally(() => {
		inflight = null;
	});
	return inflight;
}

/** Tests: forget the circle. */
export function _resetTrustCircle(): void {
	readFor = null;
	inflight = null;
	_circle.set(null);
}
