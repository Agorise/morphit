/**
 * Trades where the coin was sent first and the money is still to come
 * (v1.24.19, chat/moneyGuide.ts). The chain shows such a trade as finished: the
 * BLURT arrived. But the seller agreed to go first and has not been paid, so
 * until he says that the money is there nobody is asked to rate it on other
 * pages, and the owner's app does not complete it by itself.
 *
 * Only the two of them know (the chat is encrypted), so each keeps it on his
 * own device, where the session's own state lives; swept at sign-out.
 */
import { personGet, personSet } from '$lib/storage/personStorage';

export const MONEY_OPEN_KEY = 'morphit.moneyOpen.v1';
/** Not for ever: a chat never opened again must not hold a review back. */
export const MONEY_OPEN_MS = 14 * 24 * 60 * 60_000;
const MAX = 50;

const keyOf = (me: string, peer: string, permlink: string): string =>
	[me, peer, permlink].join('/');

function read(now: number): Record<string, number> {
	try {
		const v: unknown = JSON.parse(personGet(MONEY_OPEN_KEY) ?? '{}');
		if (typeof v !== 'object' || v === null) return {};
		return Object.fromEntries(
			Object.entries(v).filter(([, t]) => typeof t === 'number' && t > now)
		) as Record<string, number>;
	} catch {
		return {};
	}
}

export function moneyIsOpen(me: string, peer: string, permlink: string, now = Date.now()): boolean {
	return read(now)[keyOf(me, peer, permlink)] !== undefined;
}

/** Noted from the chat, which reads both sides' words. */
export function noteMoneyOpen(
	me: string,
	peer: string,
	permlink: string,
	open: boolean,
	now = Date.now()
): void {
	const all = read(now);
	const k = keyOf(me, peer, permlink);
	if (open === (all[k] !== undefined)) return;
	if (open) all[k] = now + MONEY_OPEN_MS;
	else delete all[k];
	const keep = Object.entries(all)
		.sort((a, b) => b[1] - a[1])
		.slice(0, MAX);
	personSet(MONEY_OPEN_KEY, JSON.stringify(Object.fromEntries(keep)));
}
