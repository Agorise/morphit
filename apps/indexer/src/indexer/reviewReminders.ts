/**
 * "Your BLURT trade with @bob is done. Tap to rate @bob." (v1.24.14)
 *
 * Every few minutes: whoever finished a trade (reviewsDue.ts) and has not sent
 * a review of the other side is reminded, on what they turned on themselves —
 * phone or browser notifications (push_pending, the 'feedback' category they
 * can mute in Settings) and the apps under Settings → Offline Notifications
 * (offline_notify_review_pending, sent by the relay).
 *
 *   - First a quarter of an hour after the trade was done: the app asks at
 *     once on the screen, so this is for someone who has left it.
 *   - One trade at a time, two hours apart at least.
 *   - Once more a day later. Never a third time, never after a week, never
 *     once a review was sent (counted or not), never about someone either of
 *     them blocked.
 *
 * Only accounts that asked this instance for notifications are looked at or
 * written down (review_reminders, local to this node: who was reminded of
 * which trade, how often). Never throws into its caller.
 */
import type pg from 'pg';
import { logger } from '$log';
import { offlineNoticeDueAt } from '$indexer/offlineNoticeEnqueue';
import { localize, normalizeLocale } from '$indexer/pushLocalize';
import { finishedTrades, type ReviewDueRow } from '$indexer/reviewsDue';

const log = logger('review-reminders');

export const REMIND_EVERY_MS = 5 * 60_000;
export const REMIND_AFTER_MS = 15 * 60_000;
export const REMIND_AGAIN_AFTER_MS = 24 * 60 * 60_000;
export const REMIND_WINDOW_MS = 7 * 24 * 60 * 60_000;
export const REMIND_MAX = 2;
/** One account hears about one trade at a time: several unrated trades (a busy
 *  day, or the first round after an upgrade) are not several notes at once. */
export const REMIND_SPACING_MS = 2 * 60 * 60_000;
const BATCH = 2_000;

export interface ReminderDb {
	query<R extends pg.QueryResultRow = pg.QueryResultRow>(
		text: string,
		params?: readonly unknown[]
	): Promise<pg.QueryResult<R>>;
}

/** The coin's ticker for the text, or '' when the order is for goods. */
export function tradeLabel(asset: string): string {
	return asset === 'BARTER' ? '' : asset;
}

/** Is a reminder due, given how many went out and when? */
export function reminderDue(
	doneAt: Date,
	had: { readonly sent: number; readonly last_at: Date } | undefined,
	now: Date
): boolean {
	const age = now.getTime() - doneAt.getTime();
	if (age < REMIND_AFTER_MS || age > REMIND_WINDOW_MS) return false;
	if (had === undefined) return true;
	return had.sent < REMIND_MAX && now.getTime() - had.last_at.getTime() >= REMIND_AGAIN_AFTER_MS;
}

/** Remind about one trade: the push, the offline note, and the record. */
async function remind(db: ReminderDb, t: ReviewDueRow, sent: number, now: Date): Promise<void> {
	// The record first: a failure after it costs a reminder, never repeats one.
	await db.query(
		`INSERT INTO review_reminders (account, peer, order_owner, order_permlink, sent, last_at)
		 VALUES ($1, $2, $3, $4, 1, $5)
		 ON CONFLICT (account, peer, order_owner, order_permlink)
		 DO UPDATE SET sent = review_reminders.sent + 1, last_at = EXCLUDED.last_at`,
		[t.account, t.peer, t.order_owner, t.order_permlink, now]
	);
	const sub = await db.query<{ locale: string }>(
		`SELECT locale FROM push_subscriptions WHERE account = $1 ORDER BY created_at DESC LIMIT 1`,
		[t.account]
	);
	if (sub.rows[0] !== undefined) {
		const locale = normalizeLocale(sub.rows[0].locale);
		await db.query(
			`INSERT INTO push_pending
			   (account, category, title, body, click_path, event_at, source_trx_id)
			 VALUES ($1, 'feedback', $2, $3, $4, $5, $6)
			 ON CONFLICT (account, source_trx_id) WHERE source_trx_id IS NOT NULL DO NOTHING`,
			[
				t.account,
				localize(locale, 'review_due_title'),
				localize(locale, 'review_due_body', t.peer, tradeLabel(t.asset)),
				// `rate=1` opens the rating card of that thread.
				`/${locale}/chat/${t.peer}?order=${t.order_permlink}&rate=1`,
				now,
				`review-due:${t.peer}/${t.order_owner}/${t.order_permlink}:${sent + 1}`
			]
		);
	}
	await db.query(
		`INSERT INTO offline_notify_review_pending (account, peer, order_permlink, due_at)
		 SELECT $1, $2, $3, $4
		  WHERE EXISTS (
		          SELECT 1 FROM offline_notify_channels
		           WHERE account = $1
		             AND (verified_at IS NOT NULL OR prev_verified_at IS NOT NULL))
		 ON CONFLICT (account, peer, order_permlink) DO NOTHING`,
		// On the same shared quarter hours as every other note.
		[t.account, t.peer, t.order_permlink, offlineNoticeDueAt(now, now)]
	);
}

/** One round. Returns how many were reminded. */
export async function runReviewReminders(db: ReminderDb, now: Date = new Date()): Promise<number> {
	// Nothing is reminded of after the window: its record goes with it.
	await db.query(`DELETE FROM review_reminders WHERE last_at < $1`, [
		new Date(now.getTime() - 2 * REMIND_WINDOW_MS)
	]);
	const asked = await db.query<{ account: string }>(
		`SELECT account FROM push_subscriptions
		 UNION
		 SELECT account FROM offline_notify_channels
		  WHERE verified_at IS NOT NULL OR prev_verified_at IS NOT NULL`
	);
	if (asked.rows.length === 0) return 0;
	const wants = new Set(asked.rows.map((r) => r.account));
	const since = new Date(now.getTime() - REMIND_WINDOW_MS);
	const due = (await finishedTrades(db as never, { account: null, since, limit: BATCH })).filter(
		(t) => !t.reviewed && !t.awaiting_blurt && wants.has(t.account)
	);
	const recent = await db.query<{ account: string }>(
		`SELECT DISTINCT account FROM review_reminders WHERE last_at > $1`,
		[new Date(now.getTime() - REMIND_SPACING_MS)]
	);
	const quiet = new Set(recent.rows.map((r) => r.account));
	let n = 0;
	for (const t of due) {
		if (quiet.has(t.account)) continue;
		const had = await db.query<{ sent: number; last_at: Date }>(
			`SELECT sent, last_at FROM review_reminders
			  WHERE account = $1 AND peer = $2 AND order_owner = $3 AND order_permlink = $4`,
			[t.account, t.peer, t.order_owner, t.order_permlink]
		);
		const row = had.rows[0];
		if (!reminderDue(t.done_at, row, now)) continue;
		await remind(db, t, row?.sent ?? 0, now);
		quiet.add(t.account);
		n++;
	}
	return n;
}

/** Start the job; returns its stop function. */
export function startReviewReminders(db: ReminderDb): () => void {
	let running = false;
	const tick = async (): Promise<void> => {
		if (running) return;
		running = true;
		try {
			const n = await runReviewReminders(db);
			if (n > 0) log.info('reminded', { n });
		} catch (err) {
			// No account names in the log.
			log.warn('round_failed', { err: String((err as Error)?.message ?? err) });
		} finally {
			running = false;
		}
	};
	const t = setInterval(() => void tick(), REMIND_EVERY_MS);
	t.unref();
	return () => clearInterval(t);
}
