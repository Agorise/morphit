/**
 * v1.24.12 — PayJoin v2 (BIP 77) in the share form and in the payment link.
 */
import { describe, expect, it } from 'vitest';

import { buildPaymentUri, isPayjoinV2Url, parsePayjoinInput } from './payload';

const ADDR = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
// The shape of a BIP 77 mailbox URL: uppercase, session parameters in the
// fragment joined by "-".
const V2 =
	'HTTPS://PAYJO.IN/TXJCGKTKXLUUZ#EX1WKV8CEC-OH1QYPM59NK2LXXS4890SUAXXYT25Z2VAPHP0X7YEYCJXGWAG6UG9ZU6NQ-RK1Q0DJS3VVDXWQQTLQ8022QGXSX7ML9PHZ6EDSF6AKEWQG758JPS2EVS';
const V1 = 'https://btcpay.example.org/BTC/pj';

describe('isPayjoinV2Url', () => {
	it('a mailbox URL with RK1 and OH1 in its fragment is v2; anything else is not', () => {
		expect(isPayjoinV2Url(V2)).toBe(true);
		expect(isPayjoinV2Url(V2.replace(/-/g, '+'))).toBe(true); // older drafts
		expect(isPayjoinV2Url(V1)).toBe(false);
		expect(isPayjoinV2Url('https://x.example/#RK1ABC')).toBe(false);
	});
});

describe('parsePayjoinInput', () => {
	it('a bare v1 or v2 URL', () => {
		expect(parsePayjoinInput(V1, ADDR)).toEqual({ ok: true, pj: V1, v2: false, address: null });
		expect(parsePayjoinInput(V2, ADDR)).toMatchObject({ ok: true, pj: V2, v2: true });
	});

	it("the wallet's whole bitcoin: link: pj taken out, # decoded", () => {
		const link = `bitcoin:${ADDR}?amount=0.001&pjos=0&pj=${V2.replace('#', '%23')}`;
		expect(parsePayjoinInput(link, ADDR)).toEqual({ ok: true, pj: V2, v2: true, address: ADDR });
	});

	it('an uppercase QR link matches the lowercase address being shared', () => {
		const link = `BITCOIN:${ADDR.toUpperCase()}?PJ=${V2.replace('#', '%23')}`;
		expect(parsePayjoinInput(link, ADDR)).toMatchObject({ ok: true, v2: true });
	});

	it('a link made for another address is refused', () => {
		const link = `bitcoin:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh?pj=${encodeURIComponent(V1)}`;
		expect(parsePayjoinInput(link, ADDR)).toEqual({ ok: false, reason: 'address_mismatch' });
	});

	it('not a PayJoin URL: refused (a wallet would refuse it too)', () => {
		for (const bad of [
			'payjoin please',
			'http://payjoin.example.org/pj', // plain http off Tor
			`bitcoin:${ADDR}?amount=1`, // a link with no pj
			'ftp://x.example/pj'
		]) {
			expect(parsePayjoinInput(bad, ADDR)).toEqual({ ok: false, reason: 'invalid' });
		}
		expect(parsePayjoinInput('http://abcdefghijklmnop.onion/pj', ADDR)).toMatchObject({ ok: true });
	});
});

describe('buildPaymentUri with PayJoin v2', () => {
	const uri = buildPaymentUri({
		v: 1,
		kind: 'morphit_addr',
		method: 'btc',
		address: ADDR,
		amount: '0.00123',
		payjoinEndpoint: V2
	});

	it('pjos=0, and pj last with # as %23, the URL otherwise as the wallet wrote it', () => {
		expect(uri).toBe(`bitcoin:${ADDR}?amount=0.00123&pjos=0&pj=${V2.replace('#', '%23')}`);
	});

	it('reads back to the same PayJoin URL', () => {
		expect(parsePayjoinInput(uri, ADDR)).toEqual({ ok: true, pj: V2, v2: true, address: ADDR });
	});

	it('a v1 endpoint is unchanged: no pjos', () => {
		const v1 = buildPaymentUri({
			v: 1,
			kind: 'morphit_addr',
			method: 'btc',
			address: ADDR,
			payjoinEndpoint: V1
		});
		expect(v1).toBe(`bitcoin:${ADDR}?pj=${encodeURIComponent(V1)}`);
	});
});
