/**
 * v1.24.10 — what the chat shows about finishing a trade (tradeDone.ts).
 * The first case is the one two members hit on 2026-12-20.
 */
import { describe, expect, it } from 'vitest';

import { peerRatingOf, starGlyphs, tradeDoneView, type TradeDoneInput } from './tradeDone';

const base: TradeDoneInput = {
	hasOrder: true,
	orderIsMine: false,
	orderStatus: 'live',
	completedCounterparty: null,
	me: 'buyer',
	peer: 'khrom',
	peerRating: null,
	iRated: false,
	receiptFromPeer: false,
	receiptFromMe: false
};

describe('tradeDoneView', () => {
	it('the seller finished and rated the buyer: the buyer is offered to rate back', () => {
		expect(
			tradeDoneView({
				...base,
				orderStatus: 'completed',
				completedCounterparty: 'buyer',
				peerRating: 5,
				receiptFromMe: true
			})
		).toEqual({ kind: 'peer_finished', completed: true, rating: 5 });
	});

	it('your own Payment Receipt opens nothing by itself', () => {
		expect(tradeDoneView({ ...base, receiptFromMe: true })).toEqual({ kind: 'none' });
	});

	it('the peer paid you: the card opens by itself', () => {
		expect(tradeDoneView({ ...base, receiptFromPeer: true })).toEqual({ kind: 'auto_card' });
	});

	it('the peer only completed (no rating yet)', () => {
		expect(
			tradeDoneView({ ...base, orderStatus: 'completed', completedCounterparty: 'buyer' })
		).toEqual({ kind: 'peer_finished', completed: true, rating: null });
	});

	it('an order completed naming someone else says nothing to us', () => {
		expect(
			tradeDoneView({ ...base, orderStatus: 'completed', completedCounterparty: 'other' })
		).toEqual({ kind: 'none' });
	});

	it('order owner: the peer rated but the order is open → "Do you agree?"', () => {
		expect(tradeDoneView({ ...base, orderIsMine: true, peerRating: 4 })).toEqual({
			kind: 'owner_confirm',
			rating: 4
		});
	});

	it('order owner: already completed naming the peer, the peer rated → rate back', () => {
		expect(
			tradeDoneView({
				...base,
				orderIsMine: true,
				orderStatus: 'completed',
				completedCounterparty: 'khrom',
				peerRating: 5
			})
		).toEqual({ kind: 'peer_finished', completed: false, rating: 5 });
	});

	it('order owner: the buyer paid → the card opens', () => {
		expect(tradeDoneView({ ...base, orderIsMine: true, receiptFromPeer: true })).toEqual({
			kind: 'auto_card'
		});
	});

	it('already rated, or no order: nothing', () => {
		expect(tradeDoneView({ ...base, peerRating: 5, iRated: true })).toEqual({ kind: 'none' });
		expect(tradeDoneView({ ...base, hasOrder: false, peerRating: 5 })).toEqual({ kind: 'none' });
	});
});

describe('peerRatingOf', () => {
	const f = (
		reviewer: string,
		subject: string,
		order: string | null,
		rating: number,
		at: string
	) => ({
		reviewer,
		subject,
		order_permlink: order,
		rating,
		created_at: at
	});
	it('the latest review by the peer of me, for this order only', () => {
		const items = [
			f('khrom', 'buyer', 'o1', 3, '2026-12-01T00:00:00Z'),
			f('khrom', 'buyer', 'o1', 5, '2026-12-20T00:00:00Z'),
			f('khrom', 'buyer', 'o2', 1, '2026-12-21T00:00:00Z'),
			f('other', 'buyer', 'o1', 1, '2026-12-22T00:00:00Z'),
			f('khrom', 'someone', 'o1', 1, '2026-12-22T00:00:00Z')
		];
		expect(peerRatingOf(items, 'khrom', 'buyer', 'o1')).toBe(5);
		expect(peerRatingOf(items, 'khrom', 'buyer', 'o3')).toBeNull();
	});
	it('stars', () => {
		expect(starGlyphs(4)).toBe('★★★★☆');
	});
});
