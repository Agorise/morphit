/**
 * GET /v1/account/:account/topup (v1.24.10) — shape, validation, and that
 * `eligible` comes from the scanner's own rule (topUpEligibility). The rule
 * itself is exercised against real Postgres in
 * test/integration/low-balance-refill.test.ts.
 */
import { describe, expect, it } from 'vitest';

import { accountTopupRoute, type AccountTopupConfig } from '$api/accountTopup';

const cfg: AccountTopupConfig = {
	relayAccount: 'morphit-relay',
	instanceOperatorTag: 'mine',
	thresholdBlurt: 1.5,
	amountBlurt: 2,
	activityWindowDays: 7,
	refillCooldownDays: 3,
	intervalMs: 60 * 60_000
};

function fakeDb(active: boolean, lastRefill: Date | null) {
	return {
		async query(text: string) {
			if (text.includes('MAX(created_at)')) return { rows: [{ at: lastRefill }] } as never;
			return { rows: [{ ok: active }] } as never;
		}
	};
}

describe('GET /:account/topup', () => {
	it('answers eligible with the configured amounts', async () => {
		const res = await accountTopupRoute(fakeDb(true, null), cfg).request('/sws2009/topup');
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			account: 'sws2009',
			eligible: true,
			threshold_blurt: 1.5,
			amount_blurt: 2,
			cooldown_until: null,
			scan_every_minutes: 60
		});
	});

	it('is not eligible while a refill cooldown runs', async () => {
		const res = await accountTopupRoute(fakeDb(true, new Date()), cfg).request('/sws2009/topup');
		const body = (await res.json()) as { eligible: boolean; cooldown_until: string | null };
		expect(body.eligible).toBe(false);
		expect(body.cooldown_until).not.toBeNull();
	});

	it('is not eligible for an inactive account', async () => {
		const res = await accountTopupRoute(fakeDb(false, null), cfg).request('/sws2009/topup');
		expect(((await res.json()) as { eligible: boolean }).eligible).toBe(false);
	});

	it('rejects a malformed account name', async () => {
		const res = await accountTopupRoute(fakeDb(true, null), cfg).request('/NOT_VALID!/topup');
		expect(res.status).toBe(400);
	});
});
