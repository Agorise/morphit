/**
 * Morphit — send a signed transfer ONCE, and know what became of it.
 *
 * A phone at a shop's till loses its connection at the wrong moment. The
 * payment may then be on its way although no answer came back, and "that
 * failed, try again" makes the customer pay twice. So an unclear answer is not
 * an error here: the same signed bytes are asked for on chain, and handed in
 * again while they are still valid. That is safe: the chain takes one signed
 * transaction at most once. "Not sent" is said only after reading every block
 * that could hold it: a node's own index is no proof, some nodes keep none and
 * answer "unknown transaction" for one that landed. It ends in one of four ways:
 *
 *   sent      it is in a block
 *   rejected  the chain refused it (with the reason); nothing was paid
 *   not_sent  it ran out before the chain had it, and it never can land now:
 *             paying again is safe
 *   unclear   the instance stayed out of reach; ask again with `settle`
 */
import type { SignedTransaction } from '@beblurt/dblurt';
import { resolveOrigin, MORPHIT_INDEXER_ORIGIN } from '$net/config';
import {
	ChainRejectedError,
	fetchChainHead,
	submitSignedTransaction,
	type ChainHead
} from './broadcastTransport';
import { classifyChainReason } from './broadcastErrorClass';
import { fetchBlockIds, fetchChainTx, type BlockIds } from './chainExplorer';
import { signedTransactionId } from './sign';

export type SendOutcome =
	/** `block` is missing when the look that found it did not say. */
	| { readonly kind: 'sent'; readonly trxId: string; readonly block?: number }
	| { readonly kind: 'rejected'; readonly error: ChainRejectedError }
	| { readonly kind: 'not_sent' }
	| { readonly kind: 'unclear' };

/** One look every block. */
export const SETTLE_STEP_MS = 3_000;
/** A block this far below the head no longer changes places with another. */
export const SETTLED_BLOCKS = 6;
/** Blocks read at the same time. */
const READ_TOGETHER = 4;
/** Give up (`unclear`) after this long; the customer can ask again. */
export const SETTLE_LIMIT_MS = 150_000;

export interface SendDeps {
	readonly submit: (tx: SignedTransaction) => Promise<{ block_num: number; trx_id: string }>;
	readonly lookup: (trxId: string) => Promise<{ block?: number } | 'not_found' | 'unknown'>;
	/** The chain's newest block, or null when it cannot be read. */
	readonly head: () => Promise<ChainHead | null>;
	/** What a block holds, or null when it cannot be read. */
	readonly block: (num: number) => Promise<BlockIds | null>;
	readonly idOf: (tx: SignedTransaction) => string;
	readonly now: () => number;
	readonly sleep: (ms: number) => Promise<void>;
}

export const liveDeps: SendDeps = {
	submit: submitSignedTransaction,
	lookup: async (trxId) => {
		const r = await fetchChainTx(resolveOrigin(MORPHIT_INDEXER_ORIGIN), trxId);
		if (r.kind !== 'ok') return r.kind === 'not_found' ? 'not_found' : 'unknown';
		const block = (r.tx as { block_num?: unknown }).block_num;
		return typeof block === 'number' && block > 0 ? { block } : {};
	},
	head: fetchChainHead,
	block: (num) => fetchBlockIds(resolveOrigin(MORPHIT_INDEXER_ORIGIN), num),
	idOf: signedTransactionId,
	now: () => performance.now(),
	sleep: (ms) => new Promise((r) => setTimeout(r, ms))
};

/** A refusal that says nothing about whether the chain already has it: a
 *  duplicate means it does, and an expired one may have landed before. */
function saysNothing(e: ChainRejectedError): boolean {
	const why = classifyChainReason(e.message);
	return (
		why === 'duplicate' || why === 'tx_expired' || /already on the blurt network/i.test(e.message)
	);
}

/** Submit; the outcome, or null when it is not clear. A block number below 1
 *  is a node saying it gave up waiting for a block, not a block. */
async function trySubmit(tx: SignedTransaction, deps: SendDeps): Promise<SendOutcome | null> {
	try {
		const r = await deps.submit(tx);
		return r.block_num > 0 ? { kind: 'sent', trxId: r.trx_id, block: r.block_num } : null;
	} catch (e) {
		if (e instanceof ChainRejectedError && !saysNothing(e)) return { kind: 'rejected', error: e };
		return null;
	}
}

export async function sendOnce(
	tx: SignedTransaction,
	/** Called once when the first answer was not clear and the checking starts. */
	onChecking: () => void = () => {},
	deps: SendDeps = liveDeps
): Promise<SendOutcome> {
	const first = await trySubmit(tx, deps);
	if (first !== null) return first;
	onChecking();
	return settle(tx, deps);
}

/**
 * Reads the blocks that can hold `tx`, a few more each time it is called: from
 * the one it was built on to the first at or after its expiration. The block it
 * is in, 'none' once all of them were read without it, 'unknown' until then.
 */
function blockSearch(
	tx: SignedTransaction,
	trxId: string,
	expiresAt: number,
	deps: SendDeps
): (head: number) => Promise<{ block: number } | 'none' | 'unknown'> {
	let next: number | null = null;
	return async (head) => {
		const last = head - SETTLED_BLOCKS;
		if (next === null) {
			// The transaction names the last 16 bits of the block's number. A
			// window left open for days has that number again, so step back.
			let start = head - ((head - tx.ref_block_num) & 0xffff);
			if (start > last) return 'unknown';
			for (;;) {
				if (start < 1) return 'unknown';
				const b = await deps.block(start);
				if (b === null) return 'unknown';
				if (b.time < expiresAt) break;
				start -= 0x10000;
			}
			next = start + 1;
		}
		for (let from: number = next; from <= last; from = next) {
			const nums = Array.from(
				{ length: Math.min(READ_TOGETHER, last - from + 1) },
				(_, i) => from + i
			);
			const blocks = await Promise.all(nums.map((n) => deps.block(n)));
			for (const [i, b] of blocks.entries()) {
				if (b === null) return 'unknown';
				if (b.ids.includes(trxId)) return { block: nums[i]! };
				// The chain compares with the block BEFORE, so the first one at or
				// after the expiration can still hold it.
				if (b.time >= expiresAt) return 'none';
				next = nums[i]! + 1;
			}
		}
		return 'unknown';
	};
}

/** Find out what became of a transaction that was handed in without a clear
 *  answer. */
export async function settle(
	tx: SignedTransaction,
	deps: SendDeps = liveDeps
): Promise<SendOutcome> {
	const trxId = deps.idOf(tx);
	const expiresAt = Date.parse(`${tx.expiration}Z`);
	const search = blockSearch(tx, trxId, expiresAt, deps);
	const startedAt = deps.now();
	let refusal: SendOutcome | null = null;
	for (;;) {
		const head = await deps.head();
		const seen = await deps.lookup(trxId);
		if (typeof seen === 'object') return { kind: 'sent', trxId, ...seen };
		const inBlocks = head === null ? 'unknown' : await search(head.number);
		if (typeof inBlocks === 'object') return { kind: 'sent', trxId, ...inBlocks };
		if (inBlocks === 'none') return refusal ?? { kind: 'not_sent' };
		if (head === null || head.time < expiresAt) {
			// Still valid: hand in the same bytes again. A refusal now is no proof
			// (the first copy may have spent the balance), so it only names the
			// reason once the chain is known not to have it.
			const again = await trySubmit(tx, deps);
			if (again?.kind === 'sent') return again;
			if (again?.kind === 'rejected') refusal = again;
		}
		if (deps.now() - startedAt >= SETTLE_LIMIT_MS) return { kind: 'unclear' };
		await deps.sleep(SETTLE_STEP_MS);
	}
}
