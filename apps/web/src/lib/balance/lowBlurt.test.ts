/**
 * v1.24.10 — the chat's "running low on BLURT" line (lowBlurt.ts).
 */
import { describe, expect, it } from 'vitest';

import {
	chainReadAckAffordable,
	lowBlurtLine,
	shortMessageCost,
	LOW_BLURT_WARN_AT
} from './lowBlurt';

const cost = shortMessageCost({ flatFeeBlurt: 0.05, kbFeeBlurt: 0.2 });

describe('shortMessageCost', () => {
	it('is about 0.2 BLURT at the December 2026 fees, and falls back when unknown', () => {
		expect(cost).toBeCloseTo(0.2, 5);
		expect(shortMessageCost({ flatFeeBlurt: null, kbFeeBlurt: null })).toBeCloseTo(0.2, 5);
		expect(shortMessageCost({ flatFeeBlurt: 0, kbFeeBlurt: 0 })).toBeCloseTo(0.2, 5);
	});
});

describe('lowBlurtLine', () => {
	it('nothing while the balance is healthy or unknown', () => {
		expect(lowBlurtLine({ liquidBlurt: 4, messageCost: cost, topUp: null })).toEqual({
			kind: 'none'
		});
		expect(lowBlurtLine({ liquidBlurt: null, messageCost: cost, topUp: null })).toEqual({
			kind: 'none'
		});
	});

	it('the member from 2026-12-20: about 1.5 BLURT is about 7 messages, top-up on its way', () => {
		expect(
			lowBlurtLine({
				liquidBlurt: LOW_BLURT_WARN_AT,
				messageCost: cost,
				topUp: { eligible: true, amount_blurt: 2 }
			})
		).toEqual({ kind: 'low', messagesLeft: 7, topUpBlurt: 2 });
	});

	it('no top-up promised when this site would not refill the account', () => {
		expect(
			lowBlurtLine({
				liquidBlurt: 0.5,
				messageCost: cost,
				topUp: { eligible: false, amount_blurt: 2 }
			})
		).toEqual({ kind: 'low', messagesLeft: 2, topUpBlurt: null });
		expect(lowBlurtLine({ liquidBlurt: 0.1, messageCost: cost, topUp: null })).toEqual({
			kind: 'low',
			messagesLeft: 0,
			topUpBlurt: null
		});
	});
});

describe('chainReadAckAffordable', () => {
	it('read receipts stop going on chain below 1 BLURT', () => {
		expect(chainReadAckAffordable(null)).toBe(true);
		expect(chainReadAckAffordable(1)).toBe(true);
		expect(chainReadAckAffordable(0.99)).toBe(false);
	});
});
