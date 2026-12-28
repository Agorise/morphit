/**
 * Morphit frontend — block-explorer block/tx fetchers.
 *
 * Fetches a block or a confirmed transaction FROM THE INDEXER,
 * same-origin, instead of calling Blurt `get_block` / `get_transaction`
 * straight from a public RPC node in the browser.
 *
 * Privacy (priority #1): reading blocks/txs straight from public RPC
 * nodes leaks the user's IP and exactly which block/tx they inspected to
 * third-party operators Morphit doesn't control. Routing through the
 * operator's own indexer means those third parties only ever see the
 * indexer's server-side request, and it sidesteps browser CORS entirely.
 * Bonus: the tx lookup is more reliable — not every node exposes
 * `get_transaction`, and the indexer's pool finds one that does.
 *
 * Thin — mirrors $lib/blurt/accountBalance.ts / accountHistory.ts. The
 * proxy relays the chain result verbatim; this helper narrows it to the
 * existing `BlurtBlock` / `BlurtTransaction` types so the explorer pages
 * render unchanged. `indexerOrigin`/`fetchImpl` are arguments for testing.
 */

import type { BlurtBlock, BlurtTransaction } from '$blurt/client';
import { isBlockNumber } from '$lib/explorer/blockNumber';
import type { ChainBlockResponse, ChainTxResponse } from '@morphit/indexer-client';
import { chainCallTimeoutMs } from '$net/transportBudget';
import { fetchWithTimeout } from '$net/fetchWithTimeout';

export type ChainBlockFetchResult =
	| { kind: 'ok'; block: BlurtBlock }
	| { kind: 'not_found' }
	| { kind: 'error'; message: string };

export type ChainTxFetchResult =
	| { kind: 'ok'; tx: BlurtTransaction }
	| { kind: 'not_found' }
	| { kind: 'error'; message: string };

/** Fetch `GET /v1/chain/block/:num` from the indexer. */
export async function fetchChainBlock(
	indexerOrigin: string,
	blockNumber: number,
	fetchImpl: typeof fetch = fetch
): Promise<ChainBlockFetchResult> {
	let res: Response;
	try {
		res = await fetchImpl(
			`${indexerOrigin}/v1/chain/block/${encodeURIComponent(String(blockNumber))}`,
			{
				method: 'GET',
				headers: { accept: 'application/json' }
			}
		);
	} catch (err) {
		return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
	}
	if (res.status === 404) return { kind: 'not_found' };
	if (!res.ok) return { kind: 'error', message: `indexer /v1/chain/block returned ${res.status}` };

	let body: unknown;
	try {
		body = await res.json();
	} catch {
		return { kind: 'error', message: 'indexer returned non-JSON' };
	}
	const b = body as Partial<ChainBlockResponse>;
	if (b.block === null || b.block === undefined || typeof b.block !== 'object') {
		return { kind: 'error', message: 'indexer returned unexpected shape' };
	}
	return { kind: 'ok', block: b.block as BlurtBlock };
}

/** Clearnet budget for one tx lookup; hidden transports get the chain floor
 *  from chainCallTimeoutMs (the indexer answers it with a real chain RPC). */
export const CHAIN_TX_TIMEOUT_MS = 20_000;

/** The transactions of one block, by id, and its time (ms). */
export interface BlockIds {
	readonly ids: readonly string[];
	readonly time: number;
}

/** What a block holds; null when it cannot be read or says neither. */
export async function fetchBlockIds(
	indexerOrigin: string,
	blockNumber: number,
	fetchImpl: typeof fetch = (url, init) =>
		fetchWithTimeout(url, init ?? {}, chainCallTimeoutMs(CHAIN_TX_TIMEOUT_MS, indexerOrigin))
): Promise<BlockIds | null> {
	const r = await fetchChainBlock(indexerOrigin, blockNumber, fetchImpl);
	if (r.kind !== 'ok') return null;
	const { transaction_ids: ids, timestamp } = r.block as {
		transaction_ids?: unknown;
		timestamp?: unknown;
	};
	const time = typeof timestamp === 'string' ? Date.parse(`${timestamp}Z`) : NaN;
	if (!Array.isArray(ids) || !Number.isFinite(time)) return null;
	return { ids: ids.map((id) => String(id).toLowerCase()), time };
}

/** Fetch `GET /v1/chain/tx/:id` from the indexer.
 *
 *  Bounded: this had no timeout, so a stalled request —
 *  an ordinary thing on a Tor circuit — never settled. The chat sweep asks this
 *  before calling a send failed, and a question that never returns left the
 *  message showing "confirmed" for as long as the request hung. The budget
 *  covers the body read too, and holds even for a fetchImpl that ignores the
 *  abort signal. */
export async function fetchChainTx(
	indexerOrigin: string,
	trxId: string,
	fetchImpl: typeof fetch = fetch,
	timeoutMs: number = chainCallTimeoutMs(CHAIN_TX_TIMEOUT_MS, indexerOrigin),
	/** v1.23.4: the block it is in, when known — read from there when a node's
	 *  index does not hold it (yet). */
	block?: number
): Promise<ChainTxFetchResult> {
	const ac = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<ChainTxFetchResult>((resolve) => {
		timer = setTimeout(() => {
			ac.abort();
			resolve({ kind: 'error', message: 'timed out' });
		}, timeoutMs);
	});
	try {
		return await Promise.race([
			fetchChainTxOnce(indexerOrigin, trxId, fetchImpl, ac.signal, block),
			timedOut
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function fetchChainTxOnce(
	indexerOrigin: string,
	trxId: string,
	fetchImpl: typeof fetch,
	signal: AbortSignal,
	block?: number
): Promise<ChainTxFetchResult> {
	let res: Response;
	const inBlock = isBlockNumber(block) ? `?block=${block}` : '';
	try {
		res = await fetchImpl(`${indexerOrigin}/v1/chain/tx/${encodeURIComponent(trxId)}${inBlock}`, {
			method: 'GET',
			headers: { accept: 'application/json' },
			signal
		});
	} catch (err) {
		return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
	}
	if (res.status === 404) return { kind: 'not_found' };
	if (!res.ok) return { kind: 'error', message: `indexer /v1/chain/tx returned ${res.status}` };

	let body: unknown;
	try {
		body = await res.json();
	} catch {
		return { kind: 'error', message: 'indexer returned non-JSON' };
	}
	const b = body as Partial<ChainTxResponse>;
	if (b.tx === null || b.tx === undefined || typeof b.tx !== 'object') {
		return { kind: 'error', message: 'indexer returned unexpected shape' };
	}
	return { kind: 'ok', tx: b.tx as BlurtTransaction };
}
