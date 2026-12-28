/**
 * Morphit — payments nobody could confirm yet (sendOnce.ts: `unclear`).
 *
 * The window says "check again before you pay a second time". Someone who closes
 * it and scans the same bill, or presses "Pay now" again, is doing just that, so
 * the first payment has to be known there too: it is asked about before
 * anything new is signed. Kept in memory only, until its fate is known.
 */
import type { SignedTransaction } from '@beblurt/dblurt';
import type { TransferLeg } from './paymentQr';

export interface UnclearPayment {
	readonly signed: SignedTransaction;
	readonly legs: readonly TransferLeg[];
}

export const unclearPayments = new Map<string, UnclearPayment>();

/** The same bill has the same key, whether its tip goes separately or not. */
export function billKey(from: string, legs: readonly TransferLeg[]): string {
	const milli = legs.reduce((n, l) => n + Math.round(Number.parseFloat(l.amount) * 1000), 0);
	return JSON.stringify([from, legs[0]?.to, milli, legs[0]?.memo]);
}

/** One chat's payment for one order; its amount may be another one by now. */
export function chatPaymentKey(from: string, to: string, orderPermlink = ''): string {
	return JSON.stringify(['chat', from, to, orderPermlink]);
}
