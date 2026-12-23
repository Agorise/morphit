/**
 * Offline notices — to her own Blurt account (v1.24.12).
 *
 * The owner: "people who spend a lot of time on blurt.blog could be notified
 * there as well if a morphit trader is pinging them." A note is a transfer of
 * 0.001 BLURT from the relay's account to hers, with the note as its memo;
 * Blurt's wallets and blurt.blog show an incoming transfer and its memo.
 *
 * Everything on Blurt is public: anyone can see that this site sent her
 * account a note, and when (never who wrote her or what they said — the memo
 * is the same short note the other apps get). The Settings card says so.
 *
 * The site pays: the 0.001 BLURT and the chain's fees (the flat fee for the
 * operation and the fee per kilobyte). `dailyMax` bounds how many notes the
 * site sends in a day, whoever they are for; past it a note is not sent on
 * this channel (her other apps still get it). The day is counted in this
 * process; a restart starts it again, which can at most double one day's
 * spending.
 */
import { BLURT_NOTE_AMOUNT, type BlurtNoteSender } from '../config.ts';

export { BLURT_NOTE_AMOUNT };

/** Blurt's memo limit is 2048 bytes; a note is far shorter. */
const MEMO_MAX_BYTES = 2000;
const ACCOUNT_RE = /^[a-z][a-z0-9.-]{1,14}[a-z0-9]$/;

export class BlurtNoteCapReached extends Error {
	constructor() {
		super('the daily number of Blurt notes was reached');
		this.name = 'BlurtNoteCapReached';
	}
}

let day = '';
let sentToday = 0;

/** For tests: the day's count starts again. */
export function resetBlurtNoteCount(): void {
	day = '';
	sentToday = 0;
}

export async function sendBlurtNote(
	cfg: BlurtNoteSender,
	account: string,
	text: string,
	now: Date = new Date()
): Promise<void> {
	if (!ACCOUNT_RE.test(account)) throw new Error('not a Blurt account');
	if (account === cfg.from) throw new Error('a note to the site itself');
	const today = now.toISOString().slice(0, 10);
	if (today !== day) {
		day = today;
		sentToday = 0;
	}
	if (sentToday >= cfg.dailyMax) throw new BlurtNoteCapReached();
	let memo = text.replace(/\s+/g, ' ').trim();
	while (new TextEncoder().encode(memo).length > MEMO_MAX_BYTES) memo = memo.slice(0, -1);
	// Counted before sending: a send that fails after the chain took it must
	// not let more through than the cap.
	sentToday++;
	await cfg.send(account, memo);
}
