/**
 * Morphit indexer — GET /v1/account/:account/topup (v1.24.10).
 *
 *   → { account, eligible, threshold_blurt, amount_blurt,
 *       cooldown_until, scan_every_minutes }
 *
 * Whether this instance's low-balance top-up (lowBalanceScanner) would refill
 * the account once its liquid BLURT drops below `threshold_blurt`. The chat
 * reads it when a member is running low, and says "a free top-up is on its
 * way" only when `eligible` is true — so the promise is never made to someone
 * the scanner would skip.
 *
 * Everything it reveals is public on the chain already: who created the
 * account, its chat and order activity, and earlier refill transfers. The URL
 * names an account, so the answer is not stored (`no-store`, as for
 * /v1/account/:account/balance).
 */

import { Hono } from 'hono';

import type { Database } from '$db/pool';
import { errorBody, isAccountName } from '$api/shared';
import { topUpEligibility } from '$indexer/lowBalanceScanner';

export interface AccountTopupConfig {
	readonly relayAccount: string;
	readonly instanceOperatorTag: string | undefined;
	readonly thresholdBlurt: number;
	readonly amountBlurt: number;
	readonly activityWindowDays: number;
	readonly refillCooldownDays: number;
	readonly intervalMs: number;
}

export interface AccountTopupBody {
	readonly account: string;
	readonly eligible: boolean;
	readonly threshold_blurt: number;
	readonly amount_blurt: number;
	readonly cooldown_until: string | null;
	readonly scan_every_minutes: number;
}

export function accountTopupRoute(db: Pick<Database, 'query'>, cfg: AccountTopupConfig): Hono {
	const app = new Hono();

	app.get('/:account/topup', async (c) => {
		const account = c.req.param('account');
		if (!isAccountName(account)) {
			return c.json(errorBody('bad_request', 'invalid account name'), 400);
		}
		let result;
		try {
			result = await topUpEligibility(db, cfg, account);
		} catch {
			return c.json(errorBody('internal', 'could not read the top-up state'), 500);
		}
		const body: AccountTopupBody = {
			account,
			eligible: result.eligible,
			threshold_blurt: cfg.thresholdBlurt,
			amount_blurt: cfg.amountBlurt,
			cooldown_until: result.cooldown_until,
			scan_every_minutes: Math.max(1, Math.round(cfg.intervalMs / 60_000))
		};
		return c.json(body);
	});

	return app;
}
