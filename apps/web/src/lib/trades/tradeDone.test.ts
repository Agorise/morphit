/**
 * v1.24.10 — what the chat shows about finishing a trade (tradeDone.ts).
 * The first case is the one two members hit on 2026-12-20.
 */
import { describe, expect, it } from 'vitest';

import {
	opensCard,
	peerRatingOf,
	offersTradeComplete,
	sendsBlurt,
	starGlyphs,
	tradeDoneView,
	type TradeDoneInput
} from './tradeDone';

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

	describe('BLURT for another coin (v1.24.14)', () => {
		const two = { ...base, blurtTrade: true, twoLeg: true } as const;
		it('the BLURT buyer: asked when it has arrived and he sent his coin, not before', () => {
			expect(tradeDoneView({ ...two, blurtIn: 20000, receiptFromMe: true })).toEqual({
				kind: 'blurt_arrived',
				amount: 20000
			});
			expect(tradeDoneView({ ...two, blurtIn: 20000 })).toEqual({ kind: 'none' });
			expect(tradeDoneView({ ...two, blurtIn: 0, receiptFromPeer: true })).toEqual({
				kind: 'none'
			});
		});
		it('the BLURT seller: not on the buyer’s receipt alone; as soon as his BLURT has left', () => {
			const seller = { ...two, iSendBlurt: true, receiptFromPeer: true } as const;
			expect(tradeDoneView({ ...seller, blurtOut: 0 })).toEqual({ kind: 'none' });
			const v = tradeDoneView({ ...seller, blurtOut: 20000, receiptFromMe: true });
			expect(v).toEqual({ kind: 'blurt_sent', amount: 20000, autoCard: true });
			expect(opensCard(v)).toBe(true);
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

describe('v1.24.11: the chain finishes a BLURT trade', () => {
	const blurt: TradeDoneInput = { ...base, blurtTrade: true };

	it('the BLURT arrived (sent from an outside wallet, no receipt): the receiver is told, and the card opens', () => {
		const v = tradeDoneView({ ...blurt, iSendBlurt: false, blurtIn: 2000, blurtOut: 0 });
		expect(v).toEqual({ kind: 'blurt_arrived', amount: 2000 });
		expect(opensCard(v)).toBe(true);
	});
	it('the sender, once his BLURT has left: a line; the card only with the other side’s receipt', () => {
		const a = tradeDoneView({ ...blurt, iSendBlurt: true, blurtIn: 0, blurtOut: 2000 });
		expect(a).toEqual({ kind: 'blurt_sent', amount: 2000, autoCard: false });
		expect(opensCard(a)).toBe(false);
		const b = tradeDoneView({
			...blurt,
			iSendBlurt: true,
			blurtIn: 0,
			blurtOut: 2000,
			receiptFromPeer: true
		});
		expect(opensCard(b)).toBe(true);
	});
	it('the seller’s card waits for his own BLURT, even when the buyer posted a receipt', () => {
		expect(
			tradeDoneView({ ...blurt, iSendBlurt: true, blurtIn: 0, blurtOut: 0, receiptFromPeer: true })
		).toEqual({ kind: 'none' });
	});
	it('the chain could not be read: the v1.24.10 rule', () => {
		expect(
			tradeDoneView({
				...blurt,
				iSendBlurt: true,
				blurtIn: null,
				blurtOut: null,
				receiptFromPeer: true
			})
		).toEqual({ kind: 'auto_card' });
		expect(tradeDoneView({ ...blurt, iSendBlurt: false, blurtIn: null, blurtOut: null })).toEqual({
			kind: 'none'
		});
	});
	it('not a BLURT order: the chain is not consulted', () => {
		expect(tradeDoneView({ ...base, iSendBlurt: false, blurtIn: 2000 })).toEqual({ kind: 'none' });
	});
	it('the peer finished (completed / rated) still comes first; rating them ends it', () => {
		expect(
			tradeDoneView({
				...blurt,
				iSendBlurt: false,
				blurtIn: 2000,
				orderStatus: 'completed',
				completedCounterparty: 'buyer'
			})
		).toEqual({ kind: 'peer_finished', completed: true, rating: null });
		expect(tradeDoneView({ ...blurt, iSendBlurt: false, blurtIn: 2000, iRated: true })).toEqual({
			kind: 'none'
		});
	});
	it('who sends the BLURT: the owner of a sell order, the taker of a buy order', () => {
		expect(sendsBlurt(true, 'sell')).toBe(true);
		expect(sendsBlurt(true, 'buy')).toBe(false);
		expect(sendsBlurt(false, 'buy')).toBe(true);
		expect(sendsBlurt(false, 'sell')).toBe(false);
	});
});

describe('"Trade complete" in the menu (v1.24.17)', () => {
	const quiet = {
		view: { kind: 'none' },
		orderStatus: 'live',
		receipt: false,
		blurtMoved: false,
		iRated: false,
		mine: 0,
		theirs: 0,
		historyUnread: false
	} as const;
	it('not before both have written twice', () => {
		expect(offersTradeComplete(quiet)).toBe(false);
		expect(offersTradeComplete({ ...quiet, mine: 1, theirs: 9 })).toBe(false);
		expect(offersTradeComplete({ ...quiet, mine: 9, theirs: 1 })).toBe(false);
		expect(offersTradeComplete({ ...quiet, mine: 2, theirs: 2 })).toBe(true);
	});
	it.each([
		{ view: { kind: 'auto_card' } },
		{ orderStatus: 'completed' },
		{ receipt: true },
		{ blurtMoved: true },
		{ historyUnread: true }
	] as const)('at once with %j', (sign) => {
		expect(offersTradeComplete({ ...quiet, ...sign })).toBe(true);
		// Rated: nothing is left to do, whatever else says a trade took place.
		expect(offersTradeComplete({ ...quiet, ...sign, iRated: true })).toBe(false);
	});
	it('not once I have rated, however much was said', () => {
		expect(offersTradeComplete({ ...quiet, mine: 9, theirs: 9, iRated: true })).toBe(false);
	});
});
