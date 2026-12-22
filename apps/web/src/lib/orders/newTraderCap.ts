/**
 * New accounts start small (v1.24.11, ADR-0055 M6). Pure.
 *
 * A scammer's account is new; a scam is worth it only when the order is big.
 * Until an account has completed NEW_TRADER_FREE_AT trades, its orders are
 * capped — generously, so an honest first trade is never in the way:
 *
 *   no trades yet     $100
 *   1 or 2 trades     $250
 *   3 or 4 trades     $500
 *   5 or more         no cap
 *
 * The posting and editing forms refuse a larger order (with this reason);
 * an order that got through anyway (an older app, another site's form) is
 * marked on the orderbook card: "New account, large order: trade a small
 * part first". The size is the order's maximum (its minimum when it has no
 * maximum), in USD through the instance's FX table.
 */
import type { FxResponse } from '@morphit/indexer-client';
import { fiatToUsd } from '$lib/orders/fx';

/** Completed trades from which there is no cap. */
export const NEW_TRADER_FREE_AT = 5;

/** The cap in USD for an account with `trades` completed trades, or null. */
export function newTraderCapUsd(trades: number): number | null {
	const n = Number.isFinite(trades) && trades > 0 ? Math.floor(trades) : 0;
	if (n === 0) return 100;
	if (n <= 2) return 250;
	if (n < NEW_TRADER_FREE_AT) return 500;
	return null;
}

/** The order's size in USD (its maximum, else its minimum), or null. */
export function orderSizeUsd(
	order: {
		readonly amount_min: number | null;
		readonly amount_max: number | null;
		readonly fiat_currency: string;
	},
	fx: FxResponse | null
): number | null {
	const amount = order.amount_max ?? order.amount_min;
	if (amount === null || !Number.isFinite(amount)) return null;
	if (order.fiat_currency.toUpperCase() === 'USD') return amount;
	return fiatToUsd(fx, amount, order.fiat_currency);
}

/** The cap the order is over, or null (within it, no cap, or not known). */
export function overNewTraderCap(
	order: {
		readonly amount_min: number | null;
		readonly amount_max: number | null;
		readonly fiat_currency: string;
	},
	trades: number | null,
	fx: FxResponse | null
): { readonly capUsd: number; readonly trades: number } | null {
	if (trades === null) return null;
	const cap = newTraderCapUsd(trades);
	if (cap === null) return null;
	const usd = orderSizeUsd(order, fx);
	if (usd === null || usd <= cap) return null;
	return { capUsd: cap, trades };
}
