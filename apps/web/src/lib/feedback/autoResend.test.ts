// @vitest-environment jsdom
/**
 * v1.24.14: a review that did not count when it was sent is sent in again by
 * the app, never asked for twice (2026-12-25, see autoResend.ts). The REAL
 * kept-review store and watcher; only the instance's answer and the broadcast
 * are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let answer: unknown = null;
const asked: unknown[] = [];
vi.mock('$lib/indexer/client', () => ({
	getFeedbackStatus: vi.fn(async (q: unknown) => {
		asked.push(q);
		return { ok: true, data: answer };
	})
}));

import { setPersonStorageTier } from '$lib/storage/personStorage';
import { AUTO_RESEND_RETRY_MS, startReviewAutoResend } from './autoResend';
import {
	_resetSentReviewsForTests,
	AUTO_RESEND_MAX,
	rememberSentReview,
	resendsByItself,
	sentReviewFor,
	watchSentReview,
	type SentReview
} from './sentReviews';

const LIVE = { posting: {} } as never;
const REFUSED = {
	state: 'refused',
	reason: 'order_permlink_not_found_or_unverified',
	trx_id: '1'.repeat(40),
	rating: 5,
	comment: 'Awesome fast trade'
};
const review = (over: Partial<SentReview> = {}): SentReview => ({
	reviewer: 'sally',
	subject: 'bob',
	order_permlink: 'order-bob1',
	rating: 5,
	comment: 'Awesome fast trade',
	trx_id: '1'.repeat(40),
	sent_at: new Date().toISOString(),
	...over
});
const kept = () => sentReviewFor('sally', 'bob', 'order-bob1');
let stop: (() => void) | null = null;
const run = (
	live: () => never | null = () => LIVE,
	send = vi.fn(async () => ({ trx_id: '2'.repeat(40) }))
) => {
	stop = startReviewAutoResend('sally', { live, send });
	return send;
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	setPersonStorageTier('local');
	_resetSentReviewsForTests();
	asked.length = 0;
	answer = { ...REFUSED, block_time: new Date().toISOString() };
});
afterEach(() => {
	stop?.();
	stop = null;
	vi.useRealTimers();
});

describe('a review waiting for its trade', () => {
	it('is sent in again, word for word, soon after the order is completed; then left alone', async () => {
		rememberSentReview(review());
		const send = run();
		await pass(5_000);
		expect(send).not.toHaveBeenCalled(); // not yet: the order is still open
		answer = { ...(answer as object), resend_from: new Date().toISOString() };
		await pass(20_000);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(LIVE, {
			subject: 'bob',
			rating: 5,
			comment: 'Awesome fast trade',
			order_permlink: 'order-bob1'
		});
		expect(kept()).toMatchObject({ trx_id: '2'.repeat(40), resends: 1 });
		answer = { state: 'indexed', trx_id: '2'.repeat(40) };
		await pass(120_000);
		expect(kept()?.counted).toBe(true);
		const n = asked.length;
		await pass(3_600_000);
		expect(send).toHaveBeenCalledTimes(1);
		expect(asked.length).toBe(n); // counted: nobody asks about it any more
	});

	it('is not sent in by a session that cannot sign, and is by the next one', async () => {
		rememberSentReview(review());
		answer = { ...(answer as object), resend_from: new Date().toISOString() };
		const no = run(() => null);
		await pass(5_000);
		expect(no).not.toHaveBeenCalled();
		stop?.();
		const yes = run();
		await pass(5_000);
		expect(yes).toHaveBeenCalledTimes(1);
	});

	it('is tried again when the connection failed', async () => {
		rememberSentReview(review());
		answer = { ...(answer as object), resend_from: new Date().toISOString() };
		const send = vi
			.fn(async () => ({ trx_id: '2'.repeat(40) }))
			.mockRejectedValueOnce(new Error('offline'));
		run(() => LIVE, send);
		await pass(5_000);
		expect(send).toHaveBeenCalledTimes(1);
		expect(kept()?.resends).toBeUndefined();
		await pass(AUTO_RESEND_RETRY_MS);
		expect(send).toHaveBeenCalledTimes(2);
		expect(kept()?.resends).toBe(1);
	});

	it('after AUTO_RESEND_MAX sends it slows to one a day, and the person is still not asked', async () => {
		rememberSentReview(review({ resends: AUTO_RESEND_MAX }));
		answer = { ...(answer as object), resend_from: new Date().toISOString() };
		const send = run();
		await pass(120_000);
		expect(send).not.toHaveBeenCalled();
		expect(resendsByItself(kept())).toBe(true);
		stop?.();
		await pass(24 * 3_600_000);
		const next = run();
		await pass(5_000);
		expect(next).toHaveBeenCalledTimes(1);
	});

	it('does not send in what another tab just sent in', async () => {
		rememberSentReview(review());
		answer = { ...(answer as object), resend_from: new Date().toISOString() };
		// The other tab's newer send is in storage; this tab has not heard of it.
		localStorage.setItem(
			'morphit.sentReviews.v1',
			JSON.stringify([
				review({ trx_id: '3'.repeat(40), sent_at: new Date(Date.now() + 1000).toISOString() })
			])
		);
		const send = run();
		await pass(5_000);
		expect(send).not.toHaveBeenCalled();
	});

	it('one sent from another device is kept here once found, and sent in as well', async () => {
		const send = run();
		const off = watchSentReview({
			reviewer: 'sally',
			subject: 'bob',
			order_permlink: 'order-bob1'
		}).subscribe(() => undefined);
		await pass(1_000);
		expect(kept()).toMatchObject({ rating: 5, comment: 'Awesome fast trade' });
		answer = { ...(answer as object), resend_from: new Date().toISOString() };
		await pass(20_000);
		off();
		expect(send).toHaveBeenCalledTimes(1);
	});

	it('a second review of the same trade is never sent in again', async () => {
		rememberSentReview(review());
		answer = { ...REFUSED, reason: 'duplicate_feedback', block_time: new Date().toISOString() };
		const send = run();
		await pass(3_600_000);
		expect(send).not.toHaveBeenCalled();
	});
});
