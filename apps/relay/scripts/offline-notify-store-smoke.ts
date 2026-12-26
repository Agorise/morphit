/**
 * offline-notify-store-smoke — the relay's notice store against a real
 * Postgres (TEST_DATABASE_URL; skipped when unset), the indexer's schema.sql
 * v69 tables in a private schema. The rules that keep what is kept short and
 * the limits honest:
 *
 *   - a notice link opens for seven days, then never again;
 *   - the daily clean-up drops yesterday's code counts, expired links, and
 *     waiting messages older than a day — and keeps today's;
 *   - Telegram codes share the daily code limit; a Telegram code that ran out
 *     links nothing;
 *   - "read everything from this person" (thread '*') counts as reading the
 *     thread, for both "has she read it" and "was she already told";
 *   - turning a channel off leaves no waiting messages or links behind for
 *     accounts that have nothing left, and touches no one else's;
 *   - v1.24.12 (v79): SimpleX links by code like Telegram, its codes apart;
 *     Blurt notes are on by default once another app is on, her "off" is kept
 *     (not expired by the clean-up, not undone by removing), and an "off"
 *     alone keeps nothing of hers.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { schemaSection } from '../test/notifyDb.ts';
import type { Database } from '../src/db/pool.ts';
import {
	CODE_TTL_MS,
	CODES_PER_ACCOUNT_PER_DAY,
	LINK_TTL_MS,
	openSealedStore
} from '../src/notify/store.ts';

let n = 0;
let failures = 0;
const check = (label: string, ok: boolean, detail = ''): void => {
	n++;
	if (!ok) failures++;
	console.log(`  ${ok ? '✓' : '✗'} ${label}${ok || detail === '' ? '' : ` — ${detail}`}`);
};

const url = process.env.TEST_DATABASE_URL;
if (!url) {
	console.log('offline-notify-store-smoke: skipped — TEST_DATABASE_URL is not set');
	process.exit(0);
}

const schemaSql = readFileSync(
	join(import.meta.dirname, '../../indexer/src/db/schema.sql'),
	'utf8'
);
// The offline-notice sections (v69–v71) only: later ones change tables of the
// indexer's (v73 `feedback`) that the private schema has not got.
const v69 = schemaSql.slice(schemaSql.indexOf('-- ─── v69:'), schemaSql.indexOf('-- ─── v72:'));
if (!v69.startsWith('-- ─── v69:')) throw new Error('schema.sql has no v69 section');
const SCHEMA = `offline_notify_store_${process.pid}`;
const admin = new pg.Client({ connectionString: url });
await admin.connect();
await admin.query(
	`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; SET search_path = ${SCHEMA}`
);
await admin.query(v69);
await admin.query(schemaSection(80)); // review reminders (v1.24.14)
// v79 (v1.24.12): the two new channels.
const v79 = schemaSql.slice(schemaSql.indexOf('-- ─── v79:'));
if (!v79.startsWith('-- ─── v79:')) throw new Error('schema.sql has no v79 section');
await admin.query(
	v79.slice(0, v79.indexOf('\n-- ─── v', 10) > 0 ? v79.indexOf('\n-- ─── v', 10) : undefined)
);
await admin.query(
	`CREATE TABLE chat_messages (sender TEXT NOT NULL, recipient TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL)`
);
await admin.query(`CREATE TABLE chat_read_state (reader_account TEXT NOT NULL, peer_account TEXT NOT NULL,
	order_permlink TEXT NOT NULL DEFAULT '', last_read_at TIMESTAMPTZ NOT NULL)`);
const pool = new pg.Pool({ connectionString: url, max: 4, options: `-c search_path=${SCHEMA}` });
const db: Database = {
	async withTx(fn) {
		const c = await pool.connect();
		try {
			await c.query('BEGIN');
			const r = await fn(c);
			await c.query('COMMIT');
			return r;
		} catch (e) {
			await c.query('ROLLBACK').catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	},
	query: (t, p) => pool.query(t, p as unknown[] | undefined) as never,
	connect: () => pool.connect(),
	close: () => pool.end()
};
const count = async (sql: string, params: unknown[] = []): Promise<number> =>
	Number((await pool.query(sql, params)).rows[0].n);
const keyDir = mkdtempSync(join(tmpdir(), 'notify-store-'));

try {
	const { store } = await openSealedStore(db, keyDir);
	const t0 = new Date('2026-10-15T12:00:00Z');
	const at = (ms: number): Date => new Date(t0.getTime() + ms);
	const DAY = 24 * 60 * 60_000;

	// ── Links: seven days, for her only ──────────────────────────────────
	{
		const token = await store.createLink('grandma', 'trader-joe', 'thread-1', t0);
		const justBefore = await store.resolveLink('grandma', token, at(LINK_TTL_MS - 1000));
		const after = await store.resolveLink('grandma', token, at(LINK_TTL_MS + 1000));
		const someoneElse = await store.resolveLink('mallory', token, at(1000));
		check(
			'a notice link opens for seven days, then never again (and never for anyone else)',
			LINK_TTL_MS === 7 * DAY &&
				justBefore?.peer === 'trader-joe' &&
				justBefore.orderPermlink === 'thread-1' &&
				after === null &&
				someoneElse === null,
			`${JSON.stringify(justBefore)} ${JSON.stringify(after)} ${JSON.stringify(someoneElse)}`
		);
	}

	// ── The daily clean-up ───────────────────────────────────────────────
	{
		await pool.query(`DELETE FROM offline_notify_links`);
		const old = await store.createLink('grandma', 'p1', '', at(-8 * DAY));
		const fresh = await store.createLink('grandma', 'p2', '', at(-1 * DAY));
		await pool.query(
			`INSERT INTO offline_notify_code_log (account, sent_on) VALUES ('a', $1::date), ('a', $2::date)`,
			[at(-DAY), t0]
		);
		await pool.query(
			`INSERT INTO offline_notify_address_log (address_mac, sent_on, sent)
			 VALUES ('\\x01'::bytea, $1::date, 1), ('\\x02'::bytea, $2::date, 1)`,
			[at(-DAY), t0]
		);
		await pool.query(
			`INSERT INTO offline_notify_pending (account, sender, order_permlink, event_at, due_at)
			 VALUES ('grandma', 'stale', '', $1, $1), ('grandma', 'recent', '', $2, $2)`,
			[at(-DAY - 60_000), at(-DAY + 60_000)]
		);
		await store.purge(t0);
		const codeDays = (await pool.query(`SELECT sent_on FROM offline_notify_code_log`)).rows.length;
		const addrDays = (await pool.query(`SELECT sent_on FROM offline_notify_address_log`)).rows
			.length;
		const pending = (await pool.query(`SELECT sender FROM offline_notify_pending`)).rows.map(
			(r) => r.sender as string
		);
		check(
			"the daily clean-up drops yesterday's code counts, expired links and day-old waiting messages — and keeps today's",
			codeDays === 1 &&
				addrDays === 1 &&
				(await store.resolveLink('grandma', old, t0)) === null &&
				(await count(`SELECT count(*) AS n FROM offline_notify_links`)) === 1 &&
				(await store.resolveLink('grandma', fresh, t0))?.peer === 'p2' &&
				JSON.stringify(pending) === JSON.stringify(['recent']),
			`code days ${codeDays}, address days ${addrDays}, pending ${pending.join(',')}`
		);
		await pool.query(`DELETE FROM offline_notify_pending; DELETE FROM offline_notify_links;
			DELETE FROM offline_notify_code_log; DELETE FROM offline_notify_address_log`);
	}

	// ── Telegram codes ───────────────────────────────────────────────────
	{
		// Two address codes today, then Telegram codes: they share the limit.
		await pool.query(
			`INSERT INTO offline_notify_code_log (account, sent_on) VALUES ('tilly', $1::date), ('tilly', $1::date)`,
			[t0]
		);
		const codes: Array<string | null> = [];
		for (let i = 0; i < CODES_PER_ACCOUNT_PER_DAY; i++)
			codes.push(await store.beginTelegram('tilly', 'en', 'tor', t0));
		const given = codes.filter((c) => c !== null).length;
		check(
			'Telegram codes count against the same daily code limit as the others',
			given === CODES_PER_ACCOUNT_PER_DAY - 2 && codes.at(-1) === null,
			`${given} given`
		);
		const last = codes.filter((c): c is string => c !== null).at(-1)!;
		// Sent after the code ran out: links nothing.
		const late = await store.linkTelegram(
			last,
			'424242',
			at(CODE_TTL_MS + 1000),
			at(CODE_TTL_MS + 2000)
		);
		const status = await store.status('tilly');
		check(
			'a Telegram code that ran out links nothing',
			late === null &&
				JSON.stringify(status.channels) ===
					JSON.stringify([{ channel: 'telegram', state: 'pending' }]),
			`${JSON.stringify(late)} ${JSON.stringify(status)}`
		);
		// The same code in time does link.
		const inTime = await store.linkTelegram(last, '424242', at(60_000), at(61_000));
		check('…and in time it does', inTime?.account === 'tilly');
	}

	// ── "Read everything from this person" ────────────────────────────────
	{
		const msgAt = at(-30 * 60_000);
		await store.createLink('grandma', 'bob', 'deal-7', at(-20 * 60_000));
		const toldBefore = await store.alreadyNoticed('grandma', 'bob', 'deal-7');
		const readBefore = await store.readSince('grandma', 'bob', 'deal-7', msgAt);
		await pool.query(
			`INSERT INTO chat_read_state (reader_account, peer_account, order_permlink, last_read_at)
			 VALUES ('grandma', 'bob', '*', $1)`,
			[at(-10 * 60_000)]
		);
		const toldAfter = await store.alreadyNoticed('grandma', 'bob', 'deal-7');
		const readAfter = await store.readSince('grandma', 'bob', 'deal-7', msgAt);
		check(
			'"read everything from this person" counts as reading each thread with them',
			toldBefore && !readBefore && !toldAfter && readAfter,
			`told ${toldBefore}→${toldAfter}, read ${readBefore}→${readAfter}`
		);
	}

	// ── Turning a channel off ────────────────────────────────────────────
	{
		const seal = (a: string, ch: string): Buffer => store.vault.seal(a, a, ch, 'address');
		await pool.query(
			`INSERT INTO offline_notify_channels (account, channel, address_sealed, verified_at, locale)
			 VALUES ('onlyxmpp', 'xmpp', $1, now(), 'en'),
			        ('both', 'xmpp', $2, now(), 'en'),
			        ('both', 'email', $3, now(), 'en')`,
			[seal('onlyxmpp', 'xmpp'), seal('both', 'xmpp'), seal('both', 'email')]
		);
		for (const a of ['onlyxmpp', 'both']) {
			await pool.query(
				`INSERT INTO offline_notify_pending (account, sender, order_permlink, event_at, due_at)
				 VALUES ($1, 'x', '', now(), now())`,
				[a]
			);
			await store.createLink(a, 'x', '', new Date());
		}
		const r = await store.purgeChannel('xmpp');
		const left = async (table: string, a: string): Promise<number> =>
			count(`SELECT count(*) AS n FROM ${table} WHERE account = $1`, [a]);
		check(
			"turning a channel off leaves nothing waiting for accounts left with no address — and keeps others'",
			r.removed === 2 &&
				(await left('offline_notify_pending', 'onlyxmpp')) === 0 &&
				(await left('offline_notify_links', 'onlyxmpp')) === 0 &&
				(await left('offline_notify_pending', 'both')) === 1 &&
				(await left('offline_notify_links', 'both')) === 1 &&
				(await left('offline_notify_channels', 'both')) === 1,
			JSON.stringify(r)
		);
	}

	// ── A failed send gives back only for ITS code ───────────────────────
	{
		const first = await store.beginAddress(
			'una',
			'email',
			'una1@example.net',
			'en',
			'111111',
			'clearnet',
			t0
		);
		const second = await store.beginAddress(
			'una',
			'email',
			'una2@example.net',
			'en',
			'222222',
			'clearnet',
			t0
		);
		if (!first.ok || !second.ok) throw new Error('codes refused');
		// The first send fails late: the newer code must survive it.
		await store.restoreOrDrop('una', 'email', first.codeMac);
		const r = await store.verifyCode('una', 'email', '222222', at(60_000));
		check('a late failure of an older code leaves the newer one waiting', r === 'verified', r);
	}

	// ── The silent path still counts ─────────────────────────────────────
	{
		const target = 'popular@example.net';
		for (let i = 0; i < 5; i++)
			await store.beginAddress(`fan${i}`, 'email', target, 'en', '333333', 'clearnet', t0);
		const answers: string[] = [];
		for (let i = 0; i < 4; i++) {
			const b = await store.beginAddress('vic', 'email', target, 'en', '444444', 'clearnet', t0);
			answers.push(b.ok ? (b.send ? 'send' : 'silent') : 'refused');
		}
		const logged = await count(
			`SELECT count(*) AS n FROM offline_notify_code_log WHERE account = 'vic'`
		);
		check(
			'codes not sent (the address had its five) still count against her own limits',
			JSON.stringify(answers) === JSON.stringify(['silent', 'silent', 'silent', 'refused']) &&
				logged === 3,
			`${answers.join(',')} logged ${logged}`
		);
	}

	// ── Telegram: a re-link forgets the chat she had ─────────────────────
	{
		const c1 = await store.beginTelegram('tom', 'en', 'clearnet', t0);
		await store.linkTelegram(c1!, '1001', at(1000), at(2000));
		const c2 = await store.beginTelegram('tom', 'en', 'clearnet', at(3000));
		await store.linkTelegram(c2!, '1002', at(4000), at(5000));
		const row = (
			await pool.query(
				`SELECT prev_address_sealed, prev_verified_at, prev_link_net
				   FROM offline_notify_channels WHERE account = 'tom' AND channel = 'telegram'`
			)
		).rows[0];
		const chats = (await store.verifiedChannels('tom')).channels
			.filter((c) => c.channel === 'telegram')
			.map((c) => c.address);
		check(
			'a Telegram re-link keeps nothing of the chat she had',
			row.prev_address_sealed === null &&
				row.prev_verified_at === null &&
				row.prev_link_net === null &&
				JSON.stringify(chats) === JSON.stringify(['1002']),
			JSON.stringify({ chats, prev: row.prev_verified_at })
		);
	}

	// ── Her address set again (sealed anew): its room stays ──────────────
	{
		await pool.query(`DELETE FROM offline_notify_leave`);
		const b = await store.beginAddress(
			'vera',
			'matrix',
			'@vera:hs.org',
			'en',
			'111111',
			'clearnet',
			t0
		);
		if (!b.ok) throw new Error('begin');
		await store.verifyCode('vera', 'matrix', '111111', t0);
		const book = store.matrixRoomBook();
		await book.claim('@vera:hs.org', null, '!vera:hs');
		await store.beginAddress('vera', 'matrix', '@vera:hs.org', 'en', '222222', 'clearnet', t0);
		await store.verifyCode('vera', 'matrix', '222222', t0);
		const queued = await count(`SELECT count(*) AS n FROM offline_notify_leave`);
		check(
			'her address set again (sealed anew) keeps its room: nothing queued to be left',
			queued === 0 && (await book.get('@vera:hs.org'))?.room === '!vera:hs',
			`queued ${queued}`
		);
	}

	// ── During a change the address kept aside keeps its room ───────────
	{
		await pool.query(`DELETE FROM offline_notify_leave`);
		const book = store.matrixRoomBook();
		const b = await store.beginAddress(
			'wes',
			'matrix',
			'@wes-old:hs.org',
			'en',
			'333333',
			'clearnet',
			t0
		);
		if (!b.ok) throw new Error('begin');
		await store.verifyCode('wes', 'matrix', '333333', t0);
		await book.claim('@wes-old:hs.org', null, '!wes-old:hs');
		await store.beginAddress('wes', 'matrix', '@wes-new:hs.org', 'en', '444444', 'clearnet', t0);
		const whileChanging = await count(`SELECT count(*) AS n FROM offline_notify_leave`);
		await book.claim('@wes-new:hs.org', null, '!wes-new:hs');
		await store.verifyCode('wes', 'matrix', '444444', t0);
		const after = await count(`SELECT count(*) AS n FROM offline_notify_leave`);
		check(
			'during a change the address kept aside keeps its room; confirming the new one lets it go',
			whileChanging === 0 &&
				after === 1 &&
				(await book.get('@wes-new:hs.org'))?.room === '!wes-new:hs',
			`while changing ${whileChanging}, after ${after}`
		);
	}

	// ── v1.24.12: SimpleX by code, like Telegram ─────────────────────────
	{
		const code = await store.beginBotLink('simplex', 'sally', 'es', 'tor', t0);
		const tgWaiting = await store.telegramCodeWaiting(at(1000));
		const sxWaiting = await store.botCodeWaiting('simplex', at(1000));
		const viaTelegram = await store.linkTelegram(code!, '999', at(1000), at(2000));
		const linked = await store.linkBotChat('simplex', code!, '41', at(1000), at(2000));
		const v = await store.verifiedChannels('sally');
		check(
			'a SimpleX code waits on SimpleX only, links her contact, and is no Telegram code',
			code !== null &&
				!tgWaiting &&
				sxWaiting &&
				viaTelegram === null &&
				linked?.account === 'sally' &&
				linked.locale === 'es' &&
				v.channels.some(
					(c) => c.channel === 'simplex' && c.address === '41' && c.linkNet === 'tor'
				),
			JSON.stringify({ code, tgWaiting, sxWaiting, viaTelegram, linked, v })
		);
	}

	// ── v1.24.12: Blurt notes — default on, her "off" kept ───────────────
	{
		const b = await store.beginAddress('bea', 'xmpp', 'bea@x.org', 'en', '555555', 'i2p', t0);
		if (!b.ok) throw new Error('begin');
		await store.verifyCode('bea', 'xmpp', '555555', t0);
		const dflt = await store.verifiedChannels('bea');
		check(
			'Blurt notes are on by default once another app is on, to her own account',
			dflt.channels.some(
				(c) => c.channel === 'blurt' && c.address === 'bea' && c.linkNet === 'i2p'
			),
			JSON.stringify({ dflt })
		);
		await store.remove('bea', 'blurt');
		await store.purge(at(3 * DAY));
		const off = await store.verifiedChannels('bea');
		const offStatus = await store.status('bea');
		check(
			'her "off" is kept through the daily clean-up; removing Blurt does not bring the default back',
			!off.channels.some((c) => c.channel === 'blurt') &&
				off.channels.some((c) => c.channel === 'xmpp') &&
				offStatus.channels.some((c) => c.channel === 'blurt' && c.state === 'off'),
			JSON.stringify({ off, offStatus })
		);
		await store.setBlurt('bea', true, 'en', 'clearnet', at(3 * DAY));
		const on = await store.verifiedChannels('bea');
		check(
			'turned on again: one Blurt address, her account',
			on.channels.filter((c) => c.channel === 'blurt').length === 1 &&
				on.channels.some((c) => c.channel === 'blurt' && c.address === 'bea'),
			JSON.stringify(on)
		);
		// Only Blurt, then off: nothing of hers is left waiting.
		await store.setBlurt('ben', true, 'en', 'clearnet', t0);
		const benOn = await store.hasVerified('ben');
		await store.createLink('ben', 'trader', 't', t0);
		await store.remove('ben', 'blurt');
		const benLinks = await count(
			`SELECT count(*) AS n FROM offline_notify_links WHERE account = 'ben'`
		);
		const benOff = await store.verifiedChannels('ben');
		check(
			'Blurt alone counts as on; turned off, nothing is sent and her links go',
			benOn && benLinks === 0 && benOff.channels.length === 0,
			JSON.stringify({ benOn, benLinks, benOff })
		);
		// No other app: no default.
		const none = await store.verifiedChannels('nobody');
		check('no app on: no Blurt default either', none.channels.length === 0);
		// The operator turns her only app off: her Blurt "off" keeps nothing.
		const cb = await store.beginAddress(
			'cal',
			'email',
			'cal@x.org',
			'en',
			'666666',
			'clearnet',
			t0
		);
		if (!cb.ok) throw new Error('begin');
		await store.verifyCode('cal', 'email', '666666', t0);
		await store.remove('cal', 'blurt');
		await store.createLink('cal', 'trader', 't', t0);
		await store.purgeChannel('email');
		check(
			'the operator turns off her only app: her Blurt "off" alone keeps no links',
			(await count(`SELECT count(*) AS n FROM offline_notify_links WHERE account = 'cal'`)) === 0
		);
	}
} catch (err) {
	check('ran to the end', false, String((err as Error)?.stack ?? err));
} finally {
	await pool.end();
	await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
	await admin.end();
	rmSync(keyDir, { recursive: true, force: true });
}
console.log(
	failures === 0
		? `\n✓ all ${n} offline-notify store checks passed`
		: `\n✗ ${failures} of ${n} offline-notify store checks failed`
);
process.exit(failures === 0 ? 0 : 1);
