/**
 * Morphit — pay a fee ONCE (a paid listing, a Featured spot, a first message).
 *
 * These ops carry their fee in the same transaction. When the answer got lost,
 * the page said "couldn't reach the network, try again", and the second try
 * paid the fee again although the first had landed. Now:
 *
 *   - an unclear answer is looked up on chain first (sendOnce.ts);
 *   - if even that stays unclear, the signed payment is kept, and the next try
 *     for the SAME thing asks about it before anything new is signed. If it
 *     landed after all, that is the answer, and nothing more is paid.
 *
 * Kept in memory only: closing the tab forgets it (the error says to try again
 * here). What is "the same thing" is the caller's `purpose`.
 */
import { writable, type Readable } from 'svelte/store';
import type { SignedTransaction } from '@beblurt/dblurt';
import { PaymentNotSentError, PaymentUnclearError } from './broadcastTransport';
import { sendOnce, settle, type SendOutcome } from './sendOnce';

export interface Landed {
	/** 0 when the look that found it did not say. */
	readonly block_num: number;
	readonly trx_id: string;
}

const checking = writable(false);
/** True while a payment without a clear answer is being looked up: the pages
 *  say so instead of a bare "Broadcasting…". */
export const paymentChecking: Readable<boolean> = { subscribe: checking.subscribe };

const unsettled = new Map<string, { signed: SignedTransaction; result: unknown }>();

/** Signs with `make` and hands the transaction in, once per `purpose`. Throws
 *  ChainRejectedError (refused, nothing paid), PaymentNotSentError (nothing
 *  paid) or PaymentUnclearError (try again: the first payment is asked about). */
export async function payOnce<T extends object>(
	purpose: string,
	make: () => Promise<{ signed: SignedTransaction; result: T }>
): Promise<T & Landed> {
	try {
		const earlier = unsettled.get(purpose) as { signed: SignedTransaction; result: T } | undefined;
		if (earlier !== undefined) {
			checking.set(true);
			const outcome = await settle(earlier.signed);
			if (outcome.kind === 'unclear') throw new PaymentUnclearError();
			unsettled.delete(purpose);
			checking.set(false);
			if (outcome.kind === 'sent') return landed(outcome, earlier.result);
			// Refused or run out: it can never land now, so pay afresh.
		}
		const { signed, result } = await make();
		const outcome = await sendOnce(signed, () => checking.set(true));
		if (outcome.kind === 'sent') return landed(outcome, result);
		if (outcome.kind === 'rejected') throw outcome.error;
		if (outcome.kind === 'not_sent') throw new PaymentNotSentError();
		unsettled.set(purpose, { signed, result });
		throw new PaymentUnclearError();
	} finally {
		checking.set(false);
	}
}

function landed<T extends object>(o: SendOutcome & { kind: 'sent' }, result: T): T & Landed {
	return { ...result, block_num: o.block ?? 0, trx_id: o.trxId };
}
