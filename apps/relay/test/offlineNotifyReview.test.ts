/**
 * v1.24.14: "Your trade on <site> is done. Rate the other trader" to the apps
 * under Settings → Offline Notifications, for a finished trade she has not
 * rated (queued by the indexer, reviewReminders.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NotifyConfig } from '../src/notify/config.ts';
import type { DueReview, OfflineNotifyStore } from '../src/notify/store.ts';
import { NOTICE_LOCALES, render } from '../src/notify/text.ts';
import { MAX_ATTEMPTS, OfflineNotifyWorker, Presence } from '../src/notify/worker.ts';
import { DB_TESTS, notifyDb, notifySchema, type NotifyDb } from './notifyDb.ts';

const onion = 'a'.repeat(56) + '.onion';
const cfg = {
	siteName: 'Test',
	audience: 'relay-test',
	linkOrigin: 'http://' + onion,
	linkOrigins: { clearnet: null, tor: null, i2p: null },
	policy: { torSocks: '', hiddenOnly: true },
	// A mail server that cannot be reached: every send fails at once.
	email: { host: onion, port: 1, secure: false, user: 'u', password: 'p', from: 'x@' + onion },
	matrix: null,
	xmpp: null,
	telegram: null,
	simplex: null,
	blurt: null,
	session: null,
	off: {}
} as unknown as NotifyConfig;
const now = new Date('2027-01-06T12:15:00Z');
const due = (attempts = 0): DueReview => ({
	account: 'grandma',
	peer: 'trader-joe',
	orderPermlink: 'order-1',
	attempts
});

function fake(over: Partial<Record<string, unknown>> = {}) {
	const calls: string[] = [];
	const store = {
		reviewSent: async () => false,
		blocked: async () => false,
		verifiedChannels: async () => ({
			channels: [{ channel: 'email', address: 'g@example.onion', linkNet: 'tor', prev: false }],
			locale: 'de'
		}),
		takeDailySlot: async () => (calls.push('slot'), true),
		createLink: async (...a: unknown[]) => (calls.push(`link:${String(a[4])}`), 'tok'.repeat(8)),
		dropLink: async () => void calls.push('dropped'),
		purge: async () => undefined,
		takeDue: async () => [],
		takeReviewsDue: async () => [due()],
		requeueReview: async (n: DueReview) => void calls.push(`again:${n.attempts}`),
		telegramCodeWaiting: async () => false,
		...over
	};
	return { store: store as unknown as OfflineNotifyStore, calls };
}
const worker = (s: OfflineNotifyStore, presence = new Presence()) =>
	new OfflineNotifyWorker(cfg, s, presence, () => now);

describe('offline notes: a finished trade to rate', () => {
	it('is not sent once she has rated, to someone on the site, or about someone she blocked', async () => {
		const rated = fake({ reviewSent: async () => true });
		expect(await worker(rated.store).handleReview(due(), now)).toBe('reviewed');
		const here = new Presence();
		here.mark('grandma');
		const onSite = fake();
		expect(await worker(onSite.store, here).handleReview(due(), now)).toBe('here');
		const blocked = fake({ blocked: async () => true });
		expect(await worker(blocked.store).handleReview(due(), now)).toBe('blocked');
		for (const f of [rated, onSite, blocked]) expect(f.calls).toEqual([]);
	});

	it('its link opens the rating card, it takes a daily slot, and a send that failed is tried again', async () => {
		const f = fake();
		await worker(f.store).tick();
		expect(f.calls).toEqual(['slot', 'link:true', 'dropped', 'again:0']);
		const last = fake();
		expect(await worker(last.store).handleReview(due(MAX_ATTEMPTS - 1), now)).toBe('failed');
	});

	it('something wrong with the reminders does not stop the message notes, or the reverse', async () => {
		let polled = 0;
		const f = fake({
			takeReviewsDue: async () => {
				throw new Error('no such table');
			},
			telegramCodeWaiting: async () => (polled++, false)
		});
		const w = new OfflineNotifyWorker(
			{ ...cfg, telegram: { token: 'x' } } as unknown as NotifyConfig,
			f.store,
			new Presence(),
			() => now
		);
		await w.tick();
		expect(polled).toBe(1);
	});

	it('names the site and nobody else, in every language, with the link', () => {
		const seen = new Set<string>();
		for (const l of NOTICE_LOCALES) {
			const text = render(l, 'review', { site: 'Test', link: 'http://x/y' });
			expect(text).toContain('Test');
			expect(text).toContain('http://x/y');
			expect(text).not.toMatch(/[{}@]/);
			expect(render(l, 'review_subject', { site: 'Test' })).toContain('Test');
			seen.add(text);
		}
		expect(seen.size).toBe(NOTICE_LOCALES.length);
	});
});

describe.skipIf(!DB_TESTS)('offline notes: review reminders in the real store', () => {
	let d: NotifyDb;
	let store: OfflineNotifyStore;
	beforeAll(async () => {
		d = await notifyDb({
			sql: `${notifySchema()}
				CREATE TABLE ops (signer TEXT, op_id TEXT, payload JSONB);
				CREATE TABLE chat_read_state (reader_account TEXT, peer_account TEXT, order_permlink TEXT, last_read_at TIMESTAMPTZ);
				CREATE TABLE chat_messages (sender TEXT, recipient TEXT, created_at TIMESTAMPTZ);`
		});
		store = await d.open();
	}, 60_000);
	afterAll(async () => {
		await d?.close();
	});

	it('takes what is due once, and a retry comes back counted', async () => {
		await d.pool.query(
			`INSERT INTO offline_notify_review_pending (account, peer, order_permlink, due_at)
			 VALUES ('grandma', 'trader-joe', 'order-1', $1), ('grandma', 'bob', 'order-2', $2)`,
			[now, new Date(now.getTime() + 60_000)]
		);
		expect(await store.takeReviewsDue(25, now)).toEqual([due()]);
		expect(await store.takeReviewsDue(25, now)).toEqual([]);
		await store.requeueReview(due(), now);
		expect(await store.takeReviewsDue(25, now)).toEqual([due(1)]);
	});

	it('knows a review that was sent, counted or not', async () => {
		expect(await store.reviewSent('grandma', 'trader-joe', 'order-1')).toBe(false);
		await d.pool.query(
			`INSERT INTO ops VALUES ('grandma', 'morphit_feedback_v1', '{"subject":"trader-joe","order_permlink":"order-1"}')`
		);
		expect(await store.reviewSent('grandma', 'trader-joe', 'order-1')).toBe(true);
		expect(await store.reviewSent('grandma', 'trader-joe', 'order-2')).toBe(false);
	});

	it('its link says so, and never counts as a note about a message', async () => {
		const t = await store.createLink('grandma', 'trader-joe', 'order-1', now, true);
		expect(await store.resolveLink('grandma', t, now)).toEqual({
			peer: 'trader-joe',
			orderPermlink: 'order-1',
			forReview: true
		});
		const before = new Date(now.getTime() - 1000);
		expect(await store.alreadyNoticed('grandma', 'trader-joe', 'order-1')).toBe(false);
		expect(await store.noticedSince('grandma', 'trader-joe', before)).toBe(false);
		await store.createLink('grandma', 'trader-joe', 'order-1', now);
		expect(await store.alreadyNoticed('grandma', 'trader-joe', 'order-1')).toBe(true);
		expect(await store.noticedSince('grandma', 'trader-joe', before)).toBe(true);
	});

	it('all her apps off: her reminders go too', async () => {
		await d.pool.query(
			`INSERT INTO offline_notify_review_pending (account, peer, order_permlink, due_at)
			 VALUES ('leaver', 'bob', 'order-3', $1)`,
			[now]
		);
		await store.remove('leaver', 'all');
		expect(
			await d.count(
				`SELECT count(*) AS n FROM offline_notify_review_pending WHERE account = 'leaver'`
			)
		).toBe(0);
	});
});
