/**
 * A review that did not count when it was sent is sent in again by the app,
 * not by the person who wrote it (v1.24.14).
 *
 * 2026-12-25: a trade was done in minutes, the seller left five stars and a
 * kind comment, and the chat told him it had not counted and that he would be
 * asked to send it again. Nothing was missing on his side: a review of a
 * newcomer's free first order counts once its owner's app has marked the order
 * complete, and that had not happened yet.
 *
 * What was written is kept (sentReviews.ts), the reviewer's own instance is
 * asked about it, and once it answers that the same review would count now,
 * the app sends exactly that review in again, signed with the same key as the
 * first time. Runs on every page while the session is unlocked; a session that
 * cannot sign (locked, or read-only by QR) leaves it for the next one.
 *
 * Harmless when done twice (another tab, another device): the indexers keep
 * the first and refuse the second as a duplicate. Where the browser offers
 * locks, two tabs do not even try.
 */
import type { LiveIdentity } from '$crypto/keygen';
import {
	markReviewCounted,
	newestSentReview,
	rememberSentReview,
	resendDue,
	reviewRefOf,
	sentReviewsBy,
	sentReviewsTick,
	watchSentReview,
	type SentReview
} from './sentReviews';

/** At most this many of the newest reviews not counted yet are watched. */
export const AUTO_RESEND_WATCH_MAX = 20;
/** A send that failed (no connection) is tried again after this long. */
export const AUTO_RESEND_RETRY_MS = 60_000;

export interface AutoResendDeps {
	/** The unlocked session's keys, or null when it cannot sign. */
	readonly live: () => LiveIdentity | null;
	readonly send: (
		live: LiveIdentity,
		review: { subject: string; rating: number; comment?: string; order_permlink: string }
	) => Promise<{ trx_id: string }>;
}

const keyOf = (r: SentReview): string => [r.reviewer, r.subject, r.order_permlink].join('\u0000');

/** Reviews being sent in again right now, in this tab. */
const sending = new Set<string>();

/** One tab at a time, where the browser can say so (locks need a secure
 *  page, so not on an .onion or .i2p address: there both may send). */
async function alone<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
	const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
	if (locks === undefined) return fn();
	return locks.request(name, { ifAvailable: true }, async (lock) => (lock === null ? null : fn()));
}

/** Send one kept review in again. True when it reached the chain. */
export async function resendReview(r: SentReview, deps: AutoResendDeps): Promise<boolean> {
	const key = keyOf(r);
	if (sending.has(key)) return false;
	sending.add(key);
	try {
		return (
			(await alone(`morphit-review-${key}`, async () => {
				const now = newestSentReview(r);
				// Another tab sent it in meanwhile, or it was tried often enough.
				if (now === null || now.trx_id !== r.trx_id || !resendDue(now, Date.now())) return false;
				const live = deps.live();
				if (live === null) return false;
				const { trx_id } = await deps.send(live, {
					subject: now.subject,
					rating: now.rating,
					...(now.comment !== null ? { comment: now.comment } : {}),
					order_permlink: now.order_permlink
				});
				rememberSentReview({
					...now,
					trx_id,
					sent_at: new Date().toISOString(),
					resends: (now.resends ?? 0) + 1
				});
				return true;
			})) ?? false
		);
	} finally {
		sending.delete(key);
	}
}

/** Watch `account`'s reviews that have not counted yet and send each in again
 *  when it would count. Returns the stop function. */
export function startReviewAutoResend(account: string, deps: AutoResendDeps): () => void {
	let stopped = false;
	const watches = new Map<string, () => void>();
	const retries = new Set<ReturnType<typeof setTimeout>>();

	const send = (r: SentReview): void => {
		if (stopped) return;
		resendReview(r, deps).catch(() => {
			if (stopped) return;
			const t = setTimeout(() => {
				retries.delete(t);
				send(r);
			}, AUTO_RESEND_RETRY_MS);
			retries.add(t);
		});
	};
	const sync = (): void => {
		if (stopped) return;
		const wanted = new Map(
			sentReviewsBy(account)
				.filter((r) => r.counted !== true)
				.slice(0, AUTO_RESEND_WATCH_MAX)
				.map((r) => [`${keyOf(r)}\u0000${r.trx_id}`, r])
		);
		for (const [k, stop] of watches) {
			if (wanted.has(k)) continue;
			watches.delete(k);
			stop();
		}
		for (const [k, r] of wanted) {
			if (watches.has(k)) continue;
			watches.set(k, () => undefined); // the first answer may come at once
			const stop = watchSentReview(
				reviewRefOf(r.reviewer, r.subject, r.order_permlink, r)
			).subscribe((v) => {
				if (v.kind === 'counted') queueMicrotask(() => markReviewCounted(r));
				else if (v.kind === 'resend') queueMicrotask(() => send(r));
			});
			if (stopped || !watches.has(k)) stop();
			else watches.set(k, stop);
		}
	};
	// A write to the kept reviews runs `sync` again; never inside that write.
	const offTick = sentReviewsTick.subscribe(() => queueMicrotask(sync));
	return () => {
		stopped = true;
		offTick();
		for (const stop of watches.values()) stop();
		watches.clear();
		for (const t of retries) clearTimeout(t);
		retries.clear();
	};
}
