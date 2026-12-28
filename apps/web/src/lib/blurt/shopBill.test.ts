// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findBill, keepBillFromHash, readBill, shopPage, takeBill } from './shopBill';

const BILL =
	'blurt:green-fork?amount=12100.007&memo=482915037&tip=sally-purse:2000&expires=1798422000';
const KEY = 'aB3_-'.repeat(8) + 'xyz';
const HOME = 'https://morphit.io';

beforeEach(() => {
	sessionStorage.clear();
	vi.useFakeTimers({ now: 1_798_421_000_000 });
});
afterEach(() => vi.useRealTimers());

describe('a bill in a text', () => {
	it.each([
		[BILL],
		[`  ${BILL}\n`],
		[`Your bill: ${BILL}`],
		[`Green Fork, "${BILL}" thanks`],
		[`Pay ${BILL}.`],
		[`(${BILL})`]
	])('%s', (text) => {
		expect(findBill(text)).toBe(BILL);
		expect(readBill(text)).toMatchObject({
			kind: 'payment',
			request: { to: 'green-fork', amount: 12_100_007n, endsAt: 1_798_422_000_000 }
		});
	});
	it('nothing in it, or a bill that is not sound', () => {
		for (const t of ['', 'hello', 'blurt:green-fork', 'bitcoin:abc?amount=1'])
			expect(readBill(t).kind).toBe('none');
		expect(readBill('blurt:green-fork?amount=1&amount=2').kind).toBe('broken');
	});
	it('a huge text is not searched to its end', () => {
		expect(findBill('x '.repeat(1500) + BILL)).toBe('');
	});
});

describe('/pay: from the address to the wallet', () => {
	it.each([`#${BILL}`, `#${encodeURIComponent(BILL)}`, `#${encodeURIComponent(`Bill ${BILL}`)}`])(
		'%s',
		(hash) => {
			keepBillFromHash(hash);
			expect(takeBill()).toMatchObject({ to: 'green-fork', memo: '482915037' });
			expect(takeBill()).toBeNull(); // once
			expect(sessionStorage.length).toBe(0);
		}
	);
	it('keeps nothing that is no sound bill', () => {
		for (const h of ['', '#', '#hello', '#%E0%A4%A', '#blurt:green-fork?amount=1&amount=2'])
			keepBillFromHash(h);
		expect(sessionStorage.length).toBe(0);
	});
	it('forgets it after 10 minutes', () => {
		keepBillFromHash(`#${BILL}`);
		vi.advanceTimersByTime(10 * 60_000);
		expect(takeBill()).toBeNull();
		expect(sessionStorage.length).toBe(0);
	});
	it.each(['{', 'null', '[]', '{"bill":1,"at":2}', '{"bill":"blurt:x"}'])(
		'a tampered slot reads as nothing: %s',
		(raw) => {
			sessionStorage.setItem('morphit.bill', raw);
			expect(takeBill()).toBeNull();
		}
	);
});

describe("a sticker's page", () => {
	it('gets this site as the way back', () => {
		expect(shopPage(`https://palmpay.io/tap#${KEY}`, HOME)).toEqual({
			site: 'palmpay.io',
			url: `https://palmpay.io/tap#${KEY}&back=https%3A%2F%2Fmorphit.io`
		});
	});
	it("takes nothing else over: not the sticker's own way back, name or query", () => {
		expect(
			shopPage(
				`https://user:pw@palmpay.io/tap?x=1#${KEY}&back=https%3A%2F%2Fevil.example&y=2`,
				HOME
			)?.url
		).toBe(`https://palmpay.io/tap#${KEY}&back=https%3A%2F%2Fmorphit.io`);
	});
	it('shows a look-alike name as it really is', () => {
		expect(shopPage(`https://pаlmpay.io/tap#${KEY}`, HOME)?.site).toMatch(/^xn--/);
	});
	it('http only on a hidden network', () => {
		expect(shopPage(`http://palmpay.io/tap#${KEY}`, HOME)).toBeNull();
		expect(shopPage(`http://abc.onion/tap#${KEY}`, HOME)?.site).toBe('abc.onion');
		expect(shopPage(`http://abc.onion.evil.example/tap#${KEY}`, HOME)).toBeNull();
	});
	it.each([
		'',
		'hello',
		BILL,
		'https://palmpay.io/tap',
		`https://palmpay.io/tap#${KEY}x`,
		`https://palmpay.io/tap#${KEY.slice(1)}`,
		`https://palmpay.io/other#${KEY}`,
		`javascript:alert(1)//tap#${KEY}`
	])('no such sticker: %s', (link) => expect(shopPage(link, HOME)).toBeNull());
});
