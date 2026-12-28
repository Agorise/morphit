/**
 * Morphit — what one coin of an order is worth in USD at the ORDER's price.
 *
 * Two people who agreed on 10 USD of XMR at the seller's price must read
 * "≈ 10.00 USD" beside that amount, not the market's 9.60. Only for the coin
 * the order trades, and only in that order's own messages.
 */
export interface OrderFiat {
	readonly permlink: string;
	/** The order's currency, when it is not USD. */
	readonly currency: string;
	readonly perUsd: number;
}

/** The currency an order is in, for amounts in that order's own messages. */
export function fiatFor(
	fiat: OrderFiat | null | undefined,
	permlink: string | null | undefined
): OrderFiat | null {
	return fiat && fiat.permlink === permlink ? fiat : null;
}

export interface OrderRate {
	readonly permlink: string;
	/** The chat's name of the coin ('xmr'). */
	readonly coin: string;
	readonly usd: number;
	/** A fixed price does not move with the market. */
	readonly fixed: boolean;
}

export function rateFor(
	rate: OrderRate | null | undefined,
	coin: string,
	permlink: string | null | undefined
): OrderRate | null {
	return rate && rate.coin === coin.toLowerCase() && rate.permlink === permlink ? rate : null;
}
