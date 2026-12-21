/**
 * v1.24.10 (ADR-0055 M1 + M2) — the review trust factors and the score's
 * 30-day rise cap. The SQL pass that writes the factors is tested on real
 * Postgres in test/integration/review-trust.test.ts.
 */
import { describe, expect, it } from 'vitest';

import {
	maturityFactor,
	ringFactor,
	MATURITY_FLOOR,
	SCORE_RISE_CAP
} from '$indexer/reputation/reviewTrust';
import { computeReputationScoreDetailed, REPUTATION_PRIOR_MEAN } from '$indexer/reputation/score';

const NOW = Date.UTC(2026, 11, 20);

describe('ringFactor (M1)', () => {
	it('a reviewer who trades only inside the subject’s circle counts for a tenth', () => {
		expect(ringFactor(0)).toBe(0.1);
		expect(ringFactor(1)).toBe(0.4);
		expect(ringFactor(2)).toBe(0.7);
		expect(ringFactor(3)).toBe(1);
		expect(ringFactor(40)).toBe(1);
		expect(ringFactor(-1)).toBe(0.1);
		expect(ringFactor(Number.NaN)).toBe(0.1);
	});
});

describe('maturityFactor (M2)', () => {
	it('half for a new account, full at 30 days, full when the age is unknown', () => {
		expect(maturityFactor(0)).toBe(MATURITY_FLOOR);
		expect(maturityFactor(15)).toBeCloseTo(0.75, 10);
		expect(maturityFactor(30)).toBe(1);
		expect(maturityFactor(400)).toBe(1);
		expect(maturityFactor(null)).toBe(1);
		expect(maturityFactor(-5)).toBe(MATURITY_FLOOR);
	});
});

describe('rise cap (M2)', () => {
	const strong = { count: 20, weightedAvg: 5, lastFeedbackAtMs: NOW - 86_400_000, asOfMs: NOW };

	it('a brand-new trader with a burst of perfect reviews is held to 3.0 + 1', () => {
		const uncapped = computeReputationScoreDetailed(strong);
		expect(uncapped.score!).toBeGreaterThan(4.5);
		const capped = computeReputationScoreDetailed(strong, {
			count: 0,
			weightedAvg: null,
			lastFeedbackAtMs: null
		});
		expect(capped.score).toBe(REPUTATION_PRIOR_MEAN + SCORE_RISE_CAP);
		expect(capped.riseCapped).toBe(true);
		expect(capped.previousScore).toBeNull();
	});

	it('a trader who was already good 30 days ago is not held down', () => {
		const r = computeReputationScoreDetailed(strong, {
			count: 15,
			weightedAvg: 5,
			lastFeedbackAtMs: NOW - 40 * 86_400_000
		});
		expect(r.riseCapped).toBe(false);
		expect(r.score).toBe(computeReputationScoreDetailed(strong).score);
	});

	it('a falling score is never held up', () => {
		const falling = { count: 10, weightedAvg: 1.5, lastFeedbackAtMs: NOW, asOfMs: NOW };
		const r = computeReputationScoreDetailed(falling, {
			count: 10,
			weightedAvg: 5,
			lastFeedbackAtMs: NOW - 40 * 86_400_000
		});
		expect(r.score).toBe(computeReputationScoreDetailed(falling).score);
		expect(r.riseCapped).toBe(false);
	});

	it('no reviews at all: still no score', () => {
		expect(
			computeReputationScoreDetailed(
				{ count: 0, weightedAvg: null, lastFeedbackAtMs: null, asOfMs: NOW },
				{ count: 0, weightedAvg: null, lastFeedbackAtMs: null }
			).score
		).toBeNull();
	});
});
