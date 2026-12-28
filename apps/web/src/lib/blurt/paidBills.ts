/**
 * Morphit — shop bills this browser has paid.
 *
 * A bill's link can be opened a second time (the page is reloaded, "back" is
 * pressed, another tab still shows it). The Send window then says that it was
 * sent, with the receipt, instead of offering to send it once more.
 *
 * Only a bill with a memo: that names one sale. A printed code without one is
 * there to be paid again and again. Swept at sign-out like the rest.
 */
import { safeLocal } from '$lib/utils/safeStorage';
import type { TransferLeg } from './paymentQr';
import { billKey } from './unclearPayments';

export interface PaidBill {
	readonly from: string;
	readonly legs: readonly TransferLeg[];
	readonly trxId: string;
	readonly block?: number;
}

const KEY = 'morphit.paidBills.v1';
const KEEP = 50;

function isPaidBill(v: unknown): v is PaidBill {
	const b = v as Partial<PaidBill> | null;
	return (
		typeof b?.from === 'string' &&
		typeof b.trxId === 'string' &&
		/^[0-9a-f]{40}$/.test(b.trxId) &&
		(b.block === undefined || Number.isSafeInteger(b.block)) &&
		Array.isArray(b.legs) &&
		b.legs.length > 0 &&
		(b.legs as unknown[]).every((l) => {
			const leg = l as Partial<TransferLeg> | null;
			return [leg?.to, leg?.amount, leg?.memo].every((s) => typeof s === 'string');
		})
	);
}

function all(): PaidBill[] {
	try {
		const kept: unknown = JSON.parse(safeLocal.get(KEY) ?? '[]');
		return Array.isArray(kept) ? kept.filter(isPaidBill) : [];
	} catch {
		return [];
	}
}

export function keepPaidBill(bill: PaidBill): void {
	if (!bill.legs[0]?.memo) return;
	safeLocal.set(KEY, JSON.stringify([...all(), bill].slice(-KEEP)));
}

/** The newest payment of this bill from this account, if there was one. */
export function paidBillOf(from: string, legs: readonly TransferLeg[]): PaidBill | null {
	const key = billKey(from, legs);
	return (
		all()
			.reverse()
			.find((b) => billKey(b.from, b.legs) === key) ?? null
	);
}
