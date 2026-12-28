import { describe, expect, it } from 'vitest';
import { milliToAsset, paymentLegs, readPaymentQr, type PaymentRequest } from './paymentQr';

const CODE = 'blurt:green-fork?amount=12100.007&memo=482915037&tip=sally-purse:2000';
const read = (raw: string): PaymentRequest => {
	const r = readPaymentQr(raw);
	if (r.kind !== 'payment') throw new Error(`${r.kind}: ${raw}`);
	return r.request;
};

describe('readPaymentQr', () => {
	it('reads the shop, the whole amount, the memo and the tip', () => {
		expect(read(CODE)).toEqual({
			to: 'green-fork',
			amount: 12_100_007n,
			memo: '482915037',
			tip: { to: 'sally-purse', amount: 2_000_000n }
		});
	});
	it('reads when the price ends', () => {
		expect(read(`${CODE}&expires=1798422000`)).toEqual({
			...read(CODE),
			endsAt: Date.parse('2026-12-28T01:40:00Z')
		});
		expect(read('blurt:shop?amount=1&expires=1798422000').endsAt).toBe(1798422000_000);
	});
	it.each(['', 'soon', '1798422000.5', '-1798422000', '179842200', '1798422000000'])(
		'a time that cannot be read ("%s") is no limit',
		(t) => {
			expect(read(`${CODE}&expires=${t}`)).toEqual(read(CODE));
		}
	);
	it('ignores parts it does not know', () => {
		expect(read(`${CODE}&v=2&label=Coffee`)).toEqual(read(CODE));
	});
	it('takes the // form, an upper-case scheme and account, and no memo', () => {
		expect(read('BLURT://Green-Fork/?amount=5')).toEqual({
			to: 'green-fork',
			amount: 5_000n,
			memo: ''
		});
	});
	it('sends the memo exactly as it is', () => {
		expect(read('blurt:shop?amount=1&memo=%20A%2Bb%20').memo).toBe(' A+b ');
	});
	it.each([
		['a bare account', 'green-fork'],
		['a code with only an account', 'blurt:green-fork'],
		['an account and a part it does not know', 'blurt:green-fork?label=x'],
		['another coin', 'bitcoin:1ABCxyz?amount=1'],
		['nothing', '']
	])('%s is no payment code', (_n, raw) => {
		expect(readPaymentQr(raw)).toEqual({ kind: 'none' });
	});
	it.each([
		['two amounts', 'blurt:shop?amount=1&amount=2&memo=1'],
		['two memos', 'blurt:shop?amount=1&memo=1&memo=2'],
		['two tips', 'blurt:shop?amount=9&tip=sally:1&tip=bob:1'],
		['two end times', 'blurt:shop?amount=9&expires=1798422000&expires=1798425000'],
		['no amount beside a tip', 'blurt:shop?tip=sally:1'],
		['an empty amount', 'blurt:shop?amount='],
		['a zero amount', 'blurt:shop?amount=0.000'],
		['a negative amount', 'blurt:shop?amount=-5'],
		['an exponent', 'blurt:shop?amount=1e3'],
		['four decimals', 'blurt:shop?amount=1.0006'],
		['a thousands mark', 'blurt:shop?amount=12,100.007'],
		['digits of another script', 'blurt:shop?amount=١٢'],
		['a tip as large as the bill', 'blurt:shop?amount=5&tip=sally:5'],
		['a tip larger than the bill', 'blurt:shop?amount=5&tip=sally:6'],
		['a zero tip', 'blurt:shop?amount=5&tip=sally:0'],
		['a tip with a third part', 'blurt:shop?amount=5&tip=sally:1:2'],
		['a tip without an amount', 'blurt:shop?amount=5&tip=sally'],
		['a bad tip account', 'blurt:shop?amount=5&tip=-x-:1'],
		['a bad shop account', 'blurt:sh op?amount=5'],
		['no shop account', 'blurt:?amount=5'],
		['a path after the account', 'blurt:shop/other?amount=5'],
		['an encrypted memo', 'blurt:shop?amount=5&memo=%23secret'],
		['a memo that hides characters', 'blurt:shop?amount=5&memo=12%E2%80%AE34'],
		['a memo with a line break', 'blurt:shop?amount=5&memo=1%0A2'],
		['a memo that is too long', `blurt:shop?amount=5&memo=${'1'.repeat(257)}`],
		['a code that is too long', `blurt:shop?amount=5&x=${'1'.repeat(600)}`]
	])('%s is refused, not half-read', (_n, raw) => {
		expect(readPaymentQr(raw)).toEqual({ kind: 'broken' });
	});
});

describe('paymentLegs', () => {
	it('is the bill without the tip, then the tip, both with the memo', () => {
		expect(paymentLegs(read(CODE), true)).toEqual([
			{ to: 'green-fork', amount: '10100.007 BLURT', memo: '482915037' },
			{ to: 'sally-purse', amount: '2000.000 BLURT', memo: '482915037' }
		]);
	});
	it('is one transfer of everything without a tip, or when the tip cannot be paid', () => {
		const all = [{ to: 'green-fork', amount: '12100.007 BLURT', memo: '482915037' }];
		expect(paymentLegs(read(CODE.replace(/&tip.*/, '')), true)).toEqual(all);
		expect(paymentLegs(read(CODE), false)).toEqual(all);
	});
	it('never rounds', () => {
		expect(milliToAsset(1n)).toBe('0.001 BLURT');
		expect(milliToAsset(999_999_999_999_999n)).toBe('999999999999.999 BLURT');
	});
});
