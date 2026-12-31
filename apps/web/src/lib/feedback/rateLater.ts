/**
 * Which finished trade the "How did your trade with @bob go?" bar asks about
 * (v1.24.14), and "Later". Pure but for the small store of what was put off.
 */
import type { ReviewDue } from '@morphit/indexer-client';
import { personGet, personSet } from '$lib/storage/personStorage';
import { moneyIsOpen } from '$lib/trades/moneyOpen';

/** Kept where the session's own state lives, and swept at sign-out: it names
 *  the people this person traded with. */
export const RATE_LATER_KEY = 'morphit.rateLater.v1';
/** "Later" hides that trade for this long. */
export const RATE_LATER_MS = 20 * 60 * 60_000;

type Later = Record<string, number>;

const keyOf = (account: string, d: ReviewDue): string =>
	[account, d.peer, d.order_owner, d.order_permlink].join('/');

function read(now: number): Later {
	try {
		const v: unknown = JSON.parse(personGet(RATE_LATER_KEY) ?? '{}');
		if (typeof v !== 'object' || v === null) return {};
		return Object.fromEntries(
			Object.entries(v).filter(([, t]) => typeof t === 'number' && t > now)
		) as Later;
	} catch {
		return {};
	}
}

export function putOff(account: string, d: ReviewDue, now = Date.now()): void {
	const all = { ...read(now), [keyOf(account, d)]: now + RATE_LATER_MS };
	try {
		personSet(RATE_LATER_KEY, JSON.stringify(all));
	} catch {
		/* no storage: asked again on the next visit */
	}
}

/** The newest finished trade to ask about, or null. */
export function tradeToRate(
	account: string,
	due: readonly ReviewDue[],
	/** This device sent a review of that trade already. */
	sent: (d: ReviewDue) => boolean,
	now = Date.now()
): ReviewDue | null {
	const later = read(now);
	return (
		due.find(
			(d) =>
				!d.reviewed &&
				// v1.24.19: his BLURT has not come yet.
				d.awaiting_blurt !== true &&
				// …or it came first and the money has not.
				!moneyIsOpen(account, d.peer, d.order_permlink, now) &&
				!sent(d) &&
				later[keyOf(account, d)] === undefined
		) ?? null
	);
}
