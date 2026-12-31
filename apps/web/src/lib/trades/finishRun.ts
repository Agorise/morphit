/**
 * Runs the rules of finishOrders.ts (v1.24.14): reads the order and its price,
 * and posts the completion with the owner's own key. Loaded only when there is
 * an order to look at (tradeFollowUp.ts): it brings the signing code, the
 * prices and the coin registry, which no page should wait for.
 */
import { get } from 'svelte/store';
import type { OrderRecord, ReviewDue } from '@morphit/indexer-client';
import type { LiveIdentity } from '$crypto/keygen';
import { findOrder } from '$indexer/client';
import { broadcastOrderComplete } from '$blurt/ops/order';
import { resolveOrigin, MORPHIT_INDEXER_ORIGIN } from '$net/config';
import { fetchFxRates } from '$lib/orders/fx';
import { computeOrderPayAmount } from '$lib/orders/payAmount';
import { recentlyCompletedPermlinks, recordComplete } from '$lib/orders/recentCompletes';
import { getPrice, liveUsd, priceStore, type PricedSymbol } from '$lib/prices';
import { finishByDue, finishByOwnCheck } from './finishOrders';
import { moneyIsOpen } from './moneyOpen';
import { getTradeState } from './tradeStatus';

/** The order's minimum in its coin, at its own price; null when unknown. */
async function orderMinimum(order: OrderRecord): Promise<number | null> {
	if ((order.price_model as { kind?: unknown } | null)?.kind !== 'spread')
		return computeOrderPayAmount(order, null, null)?.amount ?? null;
	const [, fx] = await Promise.all([
		getPrice(order.asset as PricedSymbol).catch(() => null),
		order.fiat_currency.toUpperCase() === 'USD'
			? null
			: fetchFxRates(resolveOrigin(MORPHIT_INDEXER_ORIGIN), fetch).catch(() => null)
	]);
	return (
		computeOrderPayAmount(
			order,
			fx !== null && fx.kind === 'ok' ? fx.table : null,
			liveUsd(get(priceStore)[order.asset as PricedSymbol])
		)?.amount ?? null
	);
}

/** One order: complete it when the chain says it is done. The partner it was
 *  completed with, or null. Throws when a read or the broadcast failed. */
export async function finishOrder(
	owner: string,
	permlink: string,
	due: ReviewDue | null,
	live: () => LiveIdentity | null
): Promise<string | null> {
	const order = await findOrder(owner, permlink);
	if (order === undefined) throw new Error('order not read');
	if (order === null) return null;
	const st = getTradeState(owner, permlink);
	const peer =
		due !== null &&
		finishByDue(
			due,
			order,
			st,
			due.reviewed || due.blurt_in === null ? null : await orderMinimum(order)
		)
			? due.peer
			: st !== null
				? finishByOwnCheck(order, st)
				: null;
	if (peer === null) return null;
	// The coin came first and he has not paid yet (v1.24.19).
	if (due?.reviewed !== true && moneyIsOpen(owner, peer, permlink)) return null;
	// Completed on another page of this tab a moment ago.
	if (recentlyCompletedPermlinks().has(permlink)) return null;
	const keys = live();
	if (keys === null) return null;
	await broadcastOrderComplete(keys, permlink, peer);
	recordComplete(permlink);
	return peer;
}
