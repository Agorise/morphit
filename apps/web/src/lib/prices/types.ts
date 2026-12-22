import type { AssetTicker } from '@morphit/asset-registry';
/**
 * Morphit — price feeds.
 *
 * USD prices for the priced assets (BTC, XMR, BLURT, USDT, USDC, DAI, BCH,
 * LTC, DASH, DOGE, ZEC, ARRR, DCR, SOL, ETH, XRP, ECX, HIVE, STEEM, BTS). Live prices come from
 * this instance's indexer (providers/indexer.ts): BLURT, BTC and XMR from
 * their guarded fee-price sources, and since v1.23.2 the others (display only)
 * from its coin quotes; ECX, and any coin without a fresh price, is
 * "unknown".
 *
 * Consumers call `getPrice(symbol)` and get back a `PriceQuote` carrying the
 * price and the time it was read, or null when there is no live price.
 *
 * See `docs/adr/0004-price-feeds.md` for the full architectural
 * rationale.
 */

/**
 * The set of assets that HAVE a USD price. Goods assets (BARTER)
 * are excluded — a barter listing is valued directly in the seller's fiat
 * (no crypto-per-fiat rate), so it has no price-store slot. This is the type-level counterpart of the
 * registry's `isGoodsAsset()` predicate; every price map keyed by
 * `PricedSymbol` therefore correctly omits BARTER.
 */
export type PricedSymbol = Exclude<AssetTicker, 'BARTER'>;

export interface PriceQuote {
	readonly symbol: PricedSymbol;
	/** USD per 1 unit of `symbol`. */
	readonly usd: number;
	/** Unix ms at which this quote was produced. */
	readonly fetchedAt: number;
	/** Identifier of the source that produced this quote ("indexer"). */
	readonly source: string;
	/** (v1.24.11) Where the indexer's price came from, when it says
	 *  (/v1/listing-fee `blurt_price_source`: 'cexius', 'blurt_price_feed',
	 *  'federated', 'morphit_native', …). BLURT only. */
	readonly origin?: string;
}
