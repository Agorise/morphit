/**
 * The explorer's search parser. v1.24.12: a date and time (UTC) is a search
 * too; the explorer finds the first block produced at or after it.
 */
import { describe, expect, it } from 'vitest';

import { parseSearchInput, parseUtcDateTime } from './search';

const utc = (...a: [number, number, number, number?, number?, number?]) =>
	Date.UTC(a[0], a[1] - 1, a[2], a[3] ?? 0, a[4] ?? 0, a[5] ?? 0) / 1000;

describe('a date and time', () => {
	it('every accepted shape, read as UTC', () => {
		expect(parseSearchInput('2026-12-01')).toEqual({ kind: 'time', seconds: utc(2026, 12, 1) });
		expect(parseSearchInput('2026-12-01 11:10')).toEqual({
			kind: 'time',
			seconds: utc(2026, 12, 1, 11, 10)
		});
		for (const s of [
			'2026-12-01 11:10:09',
			'2026-12-01T11:10:09',
			'2026-12-01T11:10:09Z',
			'2026-12-01 11:10:09 UTC',
			' 2026-12-01 11:10:09utc '
		]) {
			expect(parseSearchInput(s)).toEqual({ kind: 'time', seconds: utc(2026, 12, 1, 11, 10, 9) });
		}
	});

	it('not a real date or time: not a time', () => {
		for (const s of [
			'2026-02-30',
			'2026-13-01',
			'2026-12-01 24:00',
			'2026-12-01 11:60',
			'2026-12-01 11:10:60',
			'2026-1-1',
			'26-12-01'
		]) {
			expect(parseUtcDateTime(s)).toBeNull();
			expect(parseSearchInput(s).kind).not.toBe('time');
		}
	});

	it('the other kinds are unchanged', () => {
		expect(parseSearchInput('@alice')).toEqual({ kind: 'account', account: 'alice' });
		expect(parseSearchInput('65811712')).toEqual({ kind: 'block', blockNumber: 65811712 });
		expect(parseSearchInput('a'.repeat(40))).toEqual({ kind: 'txid', txid: 'a'.repeat(40) });
		expect(parseSearchInput('what?').kind).toBe('unknown');
	});
});
