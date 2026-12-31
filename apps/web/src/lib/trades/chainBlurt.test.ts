/**
 * v1.24.11 — the BLURT that moved between two accounts on the chain, from the
 * viewer's own history (chainBlurt.ts).
 */
import { describe, expect, it } from 'vitest';
import type { AccountHistoryEntry } from '@morphit/indexer-client';

import { blurtAmountOf, blurtMovedBetween, historyReaches } from './chainBlurt';

let seq = 0;
function transfer(
	from: string,
	to: string,
	amount: string,
	at: string,
	name = 'transfer'
): AccountHistoryEntry {
	seq++;
	return [
		seq,
		{ block: seq, trx_id: `t${seq}`, timestamp: at, op: [name, { from, to, amount, memo: '' }] }
	];
}
const SINCE = Date.parse('2026-12-20T12:00:00Z');

describe('blurtAmountOf', () => {
	it('reads BLURT only', () => {
		expect(blurtAmountOf('2000.000 BLURT')).toBe(2000);
		expect(blurtAmountOf('0.001 BLURT')).toBe(0.001);
		expect(blurtAmountOf('5.000 HIVE')).toBeNull();
		expect(blurtAmountOf('0.000 BLURT')).toBeNull();
		expect(blurtAmountOf(5)).toBeNull();
	});
});

describe('blurtMovedBetween', () => {
	it('sums each way since the trade began; other accounts, other ops and earlier transfers do not count', () => {
		const entries = [
			transfer('khrom', 'swsbuyer', '1500.000 BLURT', '2026-12-20T15:00:00'),
			transfer('khrom', 'swsbuyer', '500.000 BLURT', '2026-12-20T15:05:00'),
			transfer('swsbuyer', 'khrom', '0.001 BLURT', '2026-12-20T13:00:00'),
			transfer('khrom', 'swsbuyer', '9.000 BLURT', '2026-12-19T10:00:00'), // before the trade
			transfer('someone', 'swsbuyer', '50.000 BLURT', '2026-12-20T15:00:00'),
			transfer('khrom', 'swsbuyer', '7.000 BLURT', '2026-12-20T15:00:00', 'transfer_to_savings')
		];
		expect(blurtMovedBetween(entries, 'swsbuyer', 'khrom', SINCE)).toEqual({
			in: 2000,
			out: 0.001
		});
		expect(blurtMovedBetween(entries, 'khrom', 'swsbuyer', SINCE)).toEqual({
			in: 0.001,
			out: 2000
		});
	});
	it('a chain time with no zone is UTC; the same entry twice counts once', () => {
		const e = transfer('khrom', 'swsbuyer', '1.000 BLURT', '2026-12-20T11:59:59');
		expect(blurtMovedBetween([e], 'swsbuyer', 'khrom', SINCE).in).toBe(0);
		const f = transfer('khrom', 'swsbuyer', '1.000 BLURT', '2026-12-20T12:00:00');
		expect(blurtMovedBetween([f, f], 'swsbuyer', 'khrom', SINCE).in).toBe(1);
	});
});

describe('historyReaches (v1.24.19)', () => {
	it('"none left" can only be said of a history that goes back to the trade', () => {
		const later = transfer('a', 'b', '1.000 BLURT', '2026-12-20T15:00:00');
		const before = transfer('a', 'b', '1.000 BLURT', '2026-12-20T11:00:00');
		expect(historyReaches([], SINCE)).toBe(false);
		expect(historyReaches([later], SINCE)).toBe(false);
		expect(historyReaches([later, before], SINCE)).toBe(true);
		// The account's very first entry: there is nothing further back.
		expect(historyReaches([[0, later[1]]], SINCE)).toBe(true);
	});
});
