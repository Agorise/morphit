// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { keepPaidBill, paidBillOf } from './paidBills';

const T = 'a'.repeat(40);
const bill = (memo: string, amount = '7.000 BLURT') => [{ to: 'green-fork', amount, memo }];
beforeEach(() => localStorage.clear());

describe('paid bills', () => {
	it('knows the bill again, whether its tip went separately or not, and only from that account', () => {
		keepPaidBill({
			from: 'sam',
			legs: [
				{ to: 'green-fork', amount: '5.000 BLURT', memo: '7' },
				{ to: 'waiter', amount: '2.000 BLURT', memo: '7' }
			],
			trxId: T,
			block: 4
		});
		expect(paidBillOf('sam', bill('7'))).toMatchObject({ trxId: T, block: 4 });
		expect(paidBillOf('eve', bill('7'))).toBeNull();
		expect(paidBillOf('sam', bill('8'))).toBeNull();
		expect(paidBillOf('sam', bill('7', '7.001 BLURT'))).toBeNull();
	});
	it('a code without a memo names no sale: not kept', () => {
		keepPaidBill({ from: 'sam', legs: bill(''), trxId: T });
		expect(localStorage.length).toBe(0);
	});
	it('gives the newest, and keeps 50', () => {
		for (let i = 0; i < 60; i++)
			keepPaidBill({ from: 'sam', legs: bill(String(i)), trxId: String(i).padStart(40, '0') });
		keepPaidBill({ from: 'sam', legs: bill('59'), trxId: T });
		expect(paidBillOf('sam', bill('59'))!.trxId).toBe(T);
		expect(paidBillOf('sam', bill('5'))).toBeNull();
		expect(JSON.parse(localStorage.getItem('morphit.paidBills.v1')!)).toHaveLength(50);
	});
	it.each([
		'{',
		'null',
		'{}',
		'[null,1,{"from":"sam"}]',
		'[{"from":"sam","trxId":"<x>","legs":[]}]'
	])('spoiled storage %s counts for nothing', (raw) => {
		localStorage.setItem('morphit.paidBills.v1', raw);
		expect(paidBillOf('sam', bill('7'))).toBeNull();
		keepPaidBill({ from: 'sam', legs: bill('7'), trxId: T });
		expect(paidBillOf('sam', bill('7'))!.trxId).toBe(T);
	});
});
