/**
 * v1.24.11 — "My orders" also lists trades made on other people's orders
 * (2026-12-21: a BLURT-for-XMR trade on another trader's order showed nowhere).
 */
import { describe, expect, it } from 'vitest';
import type { OrderRecord } from '@morphit/indexer-client';
import type { TradeState } from '$lib/trades/tradeStatusPure';

import { takenTradeHref, takenTradesOf } from './takenTrades';

const ME = 'alice';
const order = (account: string, permlink: string, status: string, counterparty: string | null) =>
	({ account, permlink, status, completed_counterparty: counterparty }) as unknown as OrderRecord;
const state = (owner: string, permlink: string, extra: Partial<TradeState>) =>
	({
		orderOwner: owner,
		orderPermlink: permlink,
		peer: owner,
		method: 'xmr',
		phase: 'paid',
		updatedAt: new Date(),
		...extra
	}) as TradeState;
const map = (...s: TradeState[]) =>
	new Map(s.map((x) => [`${x.orderOwner}\u0000${x.orderPermlink}`, x]));

describe('takenTradesOf', () => {
	it('a trade on someone else’s order with receipts, not marked complete yet: in progress', () => {
		const t = takenTradesOf(
			[],
			map(state('frank-relay', 'order-q1w', { receiptFromMe: true, receiptFromPeer: true })),
			ME
		);
		expect(t).toEqual([
			{ owner: 'frank-relay', permlink: 'order-q1w', order: null, state: 'paid' }
		]);
	});
	it('completed naming me: completed; my own orders and others’ trades are not listed', () => {
		const t = takenTradesOf(
			[
				order('frank-relay', 'a', 'completed', ME),
				order(ME, 'mine', 'completed', 'bob'),
				order('carol', 'b', 'completed', 'dave')
			],
			map(),
			ME
		);
		expect(t.map((x) => [x.owner, x.permlink, x.state])).toEqual([
			['frank-relay', 'a', 'completed']
		]);
	});
	it('once completed, the in-progress entry is not listed twice; in-progress ones come first', () => {
		const t = takenTradesOf(
			[order('frank-relay', 'a', 'completed', ME)],
			map(
				state('frank-relay', 'a', { receiptFromMe: true }),
				state('erin', 'c', { receiptFromPeer: true })
			),
			ME
		);
		expect(t.map((x) => [x.owner, x.state])).toEqual([
			['erin', 'paid'],
			['frank-relay', 'completed']
		]);
	});
	it('no receipt yet (only an address shared), or my own order: not listed', () => {
		expect(
			takenTradesOf(
				[],
				map(
					state('erin', 'c', { phase: 'address_shared' }),
					state(ME, 'd', { receiptFromMe: true })
				),
				ME
			)
		).toEqual([]);
	});
});

describe('takenTradeHref', () => {
	const lp = (p: string) => `/en${p}`;
	it('the chat about the order, the permlink encoded', () => {
		expect(takenTradeHref({ owner: 'frank-relay', permlink: 'order-q1w2e3r4t5y6' }, lp)).toBe(
			'/en/chat/frank-relay?order=order-q1w2e3r4t5y6'
		);
		expect(takenTradeHref({ owner: 'carol', permlink: 'a&b=c' }, lp)).toBe(
			'/en/chat/carol?order=a%26b%3Dc'
		);
	});
	it('an owner that is not an account name, or a non-local result: the chat list', () => {
		expect(takenTradeHref({ owner: 'javascript:alert(1)', permlink: 'x' }, lp)).toBe('/en/chat');
		expect(takenTradeHref({ owner: '/evil.example', permlink: 'x' }, lp)).toBe('/en/chat');
		expect(
			takenTradeHref({ owner: 'carol', permlink: 'x' }, (p) =>
				p === '/chat' ? '/chat' : `//evil${p}`
			)
		).toBe('/chat');
	});
});
