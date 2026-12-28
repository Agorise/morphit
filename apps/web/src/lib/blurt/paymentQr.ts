/**
 * Morphit — read a shop's payment code (scan to pay).
 *
 * A till (PalmPay is the first) shows a QR code like
 *
 *   blurt:green-fork?amount=12100.007&memo=482915037&tip=sally-purse:2000&expires=1798422000
 *
 * `amount` is everything the customer pays, the tip INCLUDED; `tip` is the
 * part of it that goes straight to another account; `memo` tells the shop
 * which sale it is and is sent exactly as it is; `expires` is when the shop
 * stops holding the price (whole seconds since 1970, UTC), by the chain's clock
 * (sign.ts). A code without it, or with one that cannot be read, has no limit:
 * a phone order, the rest of a part payment. Parts this does not know are
 * ignored. A code with only an account is no payment: qrRecipient.ts reads it.
 *
 * The code is UNTRUSTED: anybody can print one. Reading it sends nothing — the
 * Send screen shows every transfer it makes, checks the accounts on chain, and
 * the customer confirms with the password. A code that names an amount but is
 * not sound (two amounts, a tip as large as the bill, a memo that hides
 * characters) is `broken`, never half-read: a payment without its memo or with
 * another amount is one the shop cannot match.
 *
 * Amounts are whole thousandths of a BLURT (bigint), so nothing is rounded.
 */
import { isValidBlurtAccount } from '$lib/chat/payload';

export interface PaymentRequest {
	readonly to: string;
	/** Everything the customer pays, INCLUDING the tip, in thousandths. */
	readonly amount: bigint;
	readonly memo: string;
	/** The part of `amount` that goes straight to another account. */
	readonly tip?: { readonly to: string; readonly amount: bigint };
	/** The price ends then, in ms since 1970 (UTC). */
	readonly endsAt?: number;
}

export interface TransferLeg {
	readonly to: string;
	/** "N.NNN BLURT" */
	readonly amount: string;
	readonly memo: string;
}

export type PaymentQrResult =
	| { readonly kind: 'payment'; readonly request: PaymentRequest }
	/** It names an amount or a tip, but cannot be paid as written. */
	| { readonly kind: 'broken' }
	/** Not a payment code (an account name, another coin, anything else). */
	| { readonly kind: 'none' };

/** A till's code is under 120 characters. */
export const MAX_PAYMENT_QR_LENGTH = 600;
/** The chain's own limit is 2048 bytes; the Send screen's field takes this. */
const MAX_MEMO_LENGTH = 256;

const BROKEN: PaymentQrResult = { kind: 'broken' };
const NONE: PaymentQrResult = { kind: 'none' };

/** Up to 3 decimals, a dot, no grouping marks, more than zero. */
function milli(text: string): bigint | null {
	const m = /^([0-9]{1,12})(?:\.([0-9]{1,3}))?$/.exec(text);
	if (!m) return null;
	const n = BigInt(m[1]! + (m[2] ?? '').padEnd(3, '0'));
	return n > 0n ? n : null;
}

export function readPaymentQr(raw: string): PaymentQrResult {
	const m = /^blurt:(?:\/\/)?([^?#]*?)\/?\?([^#]*)(?:#.*)?$/i.exec((raw ?? '').trim());
	if (!m) return NONE;
	const q = new URLSearchParams(m[2]!);
	if (!q.has('amount') && !q.has('tip')) return NONE;
	if (raw.length > MAX_PAYMENT_QR_LENGTH) return BROKEN;
	if (['amount', 'memo', 'tip', 'expires'].some((k) => q.getAll(k).length > 1)) return BROKEN;

	const to = m[1]!.toLowerCase();
	const amount = milli(q.get('amount') ?? '');
	const memo = q.get('memo') ?? '';
	if (!isValidBlurtAccount(to) || amount === null) return BROKEN;
	// `#` starts an encrypted memo; \p{C} is every invisible character (one
	// could make the memo on the screen read differently from the one sent).
	if (memo.length > MAX_MEMO_LENGTH || memo.startsWith('#') || /\p{C}/u.test(memo)) return BROKEN;

	const expires = q.get('expires') ?? '';
	const limit = /^[0-9]{10}$/.test(expires) ? { endsAt: Number(expires) * 1000 } : {};

	const tipText = q.get('tip');
	if (tipText === null) return { kind: 'payment', request: { to, amount, memo, ...limit } };
	const [tipTo = '', tipAmount = '', more] = tipText.toLowerCase().split(':');
	const part = milli(tipAmount);
	if (more !== undefined || !isValidBlurtAccount(tipTo) || part === null || part >= amount) {
		return BROKEN;
	}
	return {
		kind: 'payment',
		request: { to, amount, memo, tip: { to: tipTo, amount: part }, ...limit }
	};
}

/** "12100.007 BLURT", the chain's own form. */
export function milliToAsset(n: bigint): string {
	return `${n / 1000n}.${String(n % 1000n).padStart(3, '0')} BLURT`;
}

/** The transfers of ONE transaction: the bill first, then the tip, both with
 *  the same memo (that is how the till sees they belong together). `tipUsable`
 *  false: the whole amount goes to the shop, which passes the tip on. */
export function paymentLegs(p: PaymentRequest, tipUsable: boolean): TransferLeg[] {
	const leg = (to: string, n: bigint): TransferLeg => ({
		to,
		amount: milliToAsset(n),
		memo: p.memo
	});
	return p.tip && tipUsable
		? [leg(p.to, p.amount - p.tip.amount), leg(p.tip.to, p.tip.amount)]
		: [leg(p.to, p.amount)];
}
