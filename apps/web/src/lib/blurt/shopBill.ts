/**
 * Morphit — a shop's bill that reaches the wallet without the camera: from the
 * sticker (NFC) at the till, from a shop's page, from the phone's share menu,
 * or pasted. It is the same `blurt:…` text as in the shop's code (paymentQr.ts).
 *
 * All of it is UNTRUSTED. A bill only fills the Approve screen, like a scanned
 * code; nothing here sends, and nothing here talks to a server.
 */
import { safeSession } from '$lib/utils/safeStorage';
import { readPaymentQr, type PaymentQrResult, type PaymentRequest } from './paymentQr';

const KEY = 'morphit.bill';
/** A till's price holds for minutes; this leaves time to log in on the way. */
const KEEP_MS = 10 * 60_000;

/** The `blurt:…` part of a pasted or shared text, which may have words around it. */
export function findBill(text: string): string {
	const all = text.slice(0, 2000).trim();
	const bill = /blurt:[^\s"'<>]+/i.exec(all)?.[0] ?? '';
	// "…&expires=1798422000." at the end of a sentence: the mark is not the bill's.
	return bill === all ? bill : bill.replace(/[.,;:!?)\]]+$/, '');
}

export function readBill(text: string): PaymentQrResult {
	return readPaymentQr(findBill(text));
}

/** Keep the bill after the # of /pay for the wallet, in this tab only. */
export function keepBillFromHash(hash: string): void {
	let text = hash.replace(/^#/, '');
	if (readBill(text).kind !== 'payment') {
		try {
			text = decodeURIComponent(text);
		} catch {
			return;
		}
	}
	if (readBill(text).kind !== 'payment') return;
	safeSession.set(KEY, JSON.stringify({ bill: findBill(text), at: Date.now() }));
}

/** The bill that waits in this tab, once. */
export function takeBill(): PaymentRequest | null {
	const text = waitingBill();
	safeSession.remove(KEY);
	const read = readPaymentQr(text ?? '');
	return read.kind === 'payment' ? read.request : null;
}

/** Its text, left where it is: for the login page, to be copied into the app
 *  the customer is logged in to (an iPhone opens a shop's page in Safari, which
 *  knows nothing of Morphit on the home screen). */
export function waitingBill(): string | null {
	const raw = safeSession.get(KEY);
	if (raw === null) return null;
	try {
		const kept = JSON.parse(raw) as { bill?: unknown; at?: unknown } | null;
		if (typeof kept?.bill !== 'string' || typeof kept.at !== 'number') return null;
		if (Math.abs(Date.now() - kept.at) >= KEEP_MS) return null;
		return readPaymentQr(kept.bill).kind === 'payment' ? kept.bill : null;
	} catch {
		return null;
	}
}

export interface ShopPage {
	/** Shown before it opens: the customer sees whose page it is. */
	readonly site: string;
	readonly url: string;
}

/**
 * The page of a PalmPay sticker, told to hand the bill back to `home` (this
 * site's own origin). Null for anything else. Only the site and the till's key
 * are taken over, so a sticker can't choose where the bill goes.
 */
export function shopPage(link: string, home: string): ShopPage | null {
	let url: URL;
	try {
		url = new URL(link);
	} catch {
		return null;
	}
	const hidden = /\.(onion|i2p|loki)$/.test(url.hostname);
	if (url.protocol !== 'https:' && !(hidden && url.protocol === 'http:')) return null;
	const key = /^#([\w-]{43})(?:&|$)/.exec(url.hash)?.[1];
	if (url.pathname !== '/tap' || key === undefined) return null;
	return {
		site: url.host,
		url: `${url.origin}/tap#${key}&back=${encodeURIComponent(home)}`
	};
}
