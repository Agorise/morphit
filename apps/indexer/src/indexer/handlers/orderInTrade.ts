/**
 * Handler: morphit_order_in_trade_v1 (v1.24.18)
 *
 * Payload shape:
 *   {
 *     "permlink": string,
 *     "in_trade": boolean
 *   }
 *
 * Effect: the owner's own order leaves the public orderbook while he trades
 * on it (true), or comes back (false). The order stays 'live': completing,
 * cancelling, editing, reviews and the chat rules all go on as before. Only
 * what the public lists show changes.
 *
 * Why: on 2026-12-29 both sides of a trade had paid, and the order stood in
 * the orderbook until its owner's app was open to complete it. Anyone could
 * write to him about an order that was gone. The owner's app now signs this
 * as he posts his own receipt.
 *
 * Only the owner can (`account = signer`): the other side of a chat cannot
 * take an order off the book. The payload names nobody.
 *
 * updated_at is left alone on purpose: the orderbook sorts by it, and taking
 * an order off and putting it back would otherwise move it to the top.
 */

import type pg from 'pg';
import type { Handler, HandlerResult, OpContext } from '$indexer/handler-contract';
import { validateOrderPermlink } from '$indexer/permlink';

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const handle: Handler = async (ctx: OpContext, client: pg.PoolClient): Promise<HandlerResult> => {
	if (!isPlainObject(ctx.payload)) return { ok: false, reason: 'payload_not_object' };

	const permlinkFail = validateOrderPermlink(ctx.payload.permlink);
	if (permlinkFail) return { ok: false, reason: permlinkFail };
	const permlink = ctx.payload.permlink as string;
	const inTrade = ctx.payload.in_trade;
	if (typeof inTrade !== 'boolean') return { ok: false, reason: 'in_trade_invalid' };

	const res = await client.query(
		`UPDATE orders SET in_trade = $3, in_trade_at = $4
		 WHERE account = $1 AND permlink = $2 AND status = 'live'`,
		[ctx.signer, permlink, inTrade, ctx.blockTime]
	);

	if (res.rowCount === 0) {
		const probe = await client.query<{ status: string }>(
			`SELECT status FROM orders WHERE account = $1 AND permlink = $2`,
			[ctx.signer, permlink]
		);
		if (probe.rowCount === 0) return { ok: false, reason: 'target_not_found' };
		return { ok: false, reason: 'target_already_' + (probe.rows[0]?.status ?? 'unknown') };
	}

	ctx.recordOrderbookChange(`${ctx.signer}/${permlink}`);
	return { ok: true };
};

export default handle;
