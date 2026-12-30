import { describe, expect, it } from 'vitest';
import { paidAddressCards, type CardFact } from './paidCards';

const card = (seq: number, o: Partial<CardFact> = {}): CardFact => ({
	seq,
	kind: 'address',
	mine: false,
	method: 'btc',
	orderPermlink: 'order-1',
	failed: false,
	...o
});
const receipt = (seq: number, o: Partial<CardFact> = {}): CardFact =>
	card(seq, { kind: 'funds_sent', mine: true, ...o });
const paid = (...f: CardFact[]): number[] => [...paidAddressCards(f)].sort((a, b) => a - b);

describe('paidAddressCards', () => {
	it('my receipt after the card: paid', () => {
		expect(paid(card(1))).toEqual([]);
		expect(paid(card(1), receipt(2))).toEqual([1]);
	});
	it('an address shared after my receipt asks for another payment', () => {
		expect(paid(card(1), receipt(2), card(3))).toEqual([1]);
		expect(paid(card(1), receipt(2), card(3), receipt(4))).toEqual([1, 3]);
	});
	it('another coin, another order, or their receipt says nothing about it', () => {
		expect(paid(card(1), receipt(2, { method: 'xmr' }))).toEqual([]);
		expect(paid(card(1), receipt(2, { orderPermlink: 'order-2' }))).toEqual([]);
		expect(paid(card(1), receipt(2, { mine: false }))).toEqual([]);
	});
	it('one that names no order counts for the chat it is in', () => {
		expect(paid(card(1, { orderPermlink: null }), receipt(2))).toEqual([1]);
		expect(paid(card(1), receipt(2, { orderPermlink: null }))).toEqual([1]);
	});
	it('a receipt that did not post told them nothing', () => {
		expect(paid(card(1), receipt(2, { failed: true }))).toEqual([]);
	});
	it('my own address card is never "sent"', () => {
		expect(paid(card(1, { mine: true }), receipt(2))).toEqual([]);
	});
});
