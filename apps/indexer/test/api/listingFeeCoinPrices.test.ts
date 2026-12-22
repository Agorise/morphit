/**
 * /v1/listing-fee carries the other coins' USD prices (v1.23.2, display
 * only) as `asset_prices_usd`: { ETH: 3005, LTC: 89.5, … }, so the browser
 * can show "(≈11 BRL)" beside an amount of any coin and fill the amount in.
 *
 * Always USD (each coin's price is converted to the order's currency with the
 * instance's FX table in the browser), whatever the operator's fee
 * denomination; present only when at least one coin has a fresh price.
 */
import { describe, expect, it } from 'vitest';

import { buildListingFeeBody } from '$api/listingFeeBody';
import { fakeConfig } from '../testutils/context';

const quotes = (m: Record<string, number>) => ({ currentUsd: () => ({ ...m }) });

describe('listing-fee: asset_prices_usd (v1.23.2)', () => {
	it('the fresh coin prices, with the not-an-oracle warning', () => {
		const body = buildListingFeeBody(
			fakeConfig({ priceFeedEnabled: true }),
			null,
			null,
			null,
			new Date(),
			quotes({ ETH: 3005, LTC: 89.5 })
		);
		expect(body.asset_prices_usd).toEqual({ ETH: 3005, LTC: 89.5 });
		expect(String(body.price_warning)).toMatch(/^NOT-AN-ORACLE/);
	});

	it('on an instance quoting fees in EUR it is still USD', () => {
		const body = buildListingFeeBody(
			fakeConfig({ priceFeedEnabled: true, priceFeedDenominationFiat: 'EUR' }),
			null,
			null,
			null,
			new Date(),
			quotes({ ETH: 3005 })
		);
		expect(body.asset_prices_usd).toEqual({ ETH: 3005 });
	});

	it('absent with no source, or no fresh price', () => {
		const cfg = fakeConfig({ priceFeedEnabled: true });
		expect(buildListingFeeBody(cfg, null, null, null, new Date())).not.toHaveProperty(
			'asset_prices_usd'
		);
		expect(buildListingFeeBody(cfg, null, null, null, new Date(), quotes({}))).not.toHaveProperty(
			'asset_prices_usd'
		);
	});
});

describe('listing-fee: where the BLURT price came from (v1.24.11)', () => {
	const fresh = (source: string, readings?: unknown) => ({
		current: () => 0.0006,
		currentDetailed: () => ({ price: 0.0006, source, updated_at: new Date(), stale: false }),
		start: () => undefined,
		stop: () => undefined,
		...(readings === undefined ? {} : { priceReadings: () => readings })
	});

	it('says the source and each primary source’s last reading', () => {
		const readings = [
			{ source: 'cexius', price: 0.0006, status: 'used' },
			{ source: 'blurt_price_feed', price: 0.00049487, status: 'frozen' }
		];
		const body = buildListingFeeBody(
			fakeConfig({ priceFeedEnabled: true }),
			fresh('cexius', readings) as never
		);
		expect(body.blurt_price_fiat).toBe(0.0006);
		expect(body.blurt_price_source).toBe('cexius');
		expect(body.blurt_price_readings).toEqual(readings);
	});

	it('neither field without a fresh price; no readings from a source that keeps none', () => {
		const stale = {
			...fresh('cexius', []),
			currentDetailed: () => ({
				price: 0.0006,
				source: 'cexius',
				updated_at: new Date(0),
				stale: true
			})
		};
		const body = buildListingFeeBody(fakeConfig({ priceFeedEnabled: true }), stale as never);
		expect(body).not.toHaveProperty('blurt_price_source');
		expect(body).not.toHaveProperty('blurt_price_readings');
		const plain = buildListingFeeBody(
			fakeConfig({ priceFeedEnabled: true }),
			fresh('federated') as never
		);
		expect(plain.blurt_price_source).toBe('federated');
		expect(plain).not.toHaveProperty('blurt_price_readings');
	});
});
