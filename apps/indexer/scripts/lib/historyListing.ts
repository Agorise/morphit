/**
 * After a release broadcast: wait until the nodes LIST the transaction in the
 * signer's account history, which is where every server's upgrade looks for
 * the release record.
 *
 * WHY. Block 4 confirmed the transaction was in a block, and the ceremony moved
 * on to Block 5. But a block is not yet the account history: a node lists an op
 * there a little later, and a node behind the chain lists it later still. The
 * upgrade on morphit.io read one node's history moments after the v1.21.3
 * broadcast, did not find the record, and refused; the same command a minute
 * later went through (2026-10-08). Upgrades from v1.21.4 on ask every node and
 * wait for it; this wait is what keeps the upgraders already installed (which
 * believe the first answer) from refusing.
 *
 * v1.24.12: the v1.24.11 wait never said "Block 5 can start". 14 of 18 nodes
 * listed the record, every clearnet node among them; one .b32.i2p node was at
 * block 1 (not synced: it can never list it), and three slow or silent hidden
 * nodes had not. Waiting for every node let one stale node hold the go-ahead
 * for good. Now the nodes far behind the chain are left out and named
 * (`stale`), and the go-ahead needs every clearnet node that answers and a
 * majority of all that answer (`mustList`); the hidden ones still behind are
 * named. Upgrades since v1.21.4 ask every node themselves and wait.
 *
 * Every dependency is injectable (test/scripts/historyListing.test.ts).
 */

/** One condenser read against one node. */
export type NodeCall = (
	url: string,
	method: string,
	params: readonly unknown[]
) => Promise<unknown>;

export interface ListingResult {
	/** Nodes whose history lists the transaction. */
	readonly listed: string[];
	/** Nodes that answered but do not list it (yet). */
	readonly notListed: string[];
	/** Nodes that never answered. */
	readonly silent: string[];
	/** Nodes left out of the wait: far behind the chain (see `stale`). */
	readonly stale: string[];
	/** True when at least one node lists it, every node that must list it and
	 *  answered does, and (with `mustList`) a majority of those that answered. */
	readonly complete: boolean;
}

/** A node more than this many blocks behind the highest head (about five
 *  minutes of blocks, the whole wait) cannot be expected to list the record. */
export const STALE_BEHIND_BLOCKS = 100;

/** The nodes whose head block is more than STALE_BEHIND_BLOCKS behind the
 *  highest head; a node with no head (no answer) is not stale, just silent. */
export function staleNodes(
	heads: ReadonlyArray<{ readonly url: string; readonly headBlock: number | null }>
): Set<string> {
	const known = heads.filter((h) => typeof h.headBlock === 'number') as Array<{
		url: string;
		headBlock: number;
	}>;
	if (known.length === 0) return new Set();
	const top = Math.max(...known.map((h) => h.headBlock));
	return new Set(known.filter((h) => top - h.headBlock > STALE_BEHIND_BLOCKS).map((h) => h.url));
}

/** Does this history answer hold transaction `trxId`? */
export function historyLists(history: unknown, trxId: string): boolean {
	if (!Array.isArray(history)) return false;
	return history.some(
		(e) =>
			Array.isArray(e) &&
			e[1] !== null &&
			typeof e[1] === 'object' &&
			(e[1] as { trx_id?: unknown }).trx_id === trxId
	);
}

/** JSON-RPC over fetch, with its own timeout. */
export async function fetchNodeCall(
	url: string,
	method: string,
	params: readonly unknown[]
): Promise<unknown> {
	const r = await fetch(url, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: `condenser_api.${method}`, params }),
		signal: AbortSignal.timeout(10_000)
	});
	if (!r.ok) throw new Error(`HTTP ${r.status}`);
	const j = (await r.json()) as { result?: unknown; error?: unknown };
	if (j.error !== undefined && j.error !== null) throw new Error(JSON.stringify(j.error));
	return j.result;
}

/**
 * Ask every node for `account`'s newest history until each node that answers
 * lists `trxId`, or `waitMs` has passed. Never throws.
 */
export async function waitForHistoryListing(opts: {
	readonly nodes: readonly string[];
	readonly account: string;
	readonly trxId: string;
	readonly call?: NodeCall;
	readonly waitMs?: number;
	readonly intervalMs?: number;
	readonly sleep?: (ms: number) => Promise<void>;
	readonly now?: () => number;
	readonly log?: (line: string) => void;
	/** Nodes not waited for (far behind the chain); see staleNodes(). */
	readonly stale?: ReadonlySet<string>;
	/** The nodes that must list it when they answer; the rest need only a
	 *  majority of all that answered with them. Unset: every node must. */
	readonly mustList?: (url: string) => boolean;
}): Promise<ListingResult> {
	const call = opts.call ?? fetchNodeCall;
	const now = opts.now ?? Date.now;
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const log = opts.log ?? ((l: string) => process.stderr.write(`${l}\n`));
	const interval = opts.intervalMs ?? 5_000;
	const until = now() + (opts.waitMs ?? 300_000);
	const everAnswered = new Set<string>();
	// A node's history never un-lists an op: one that listed it once has it,
	// even if it stops answering afterwards.
	const everListed = new Set<string>();
	const staleSet = opts.stale ?? new Set<string>();
	const stale = opts.nodes.filter((u) => staleSet.has(u));
	const waited = opts.nodes.filter((u) => !staleSet.has(u));
	let last: ListingResult = {
		listed: [],
		notListed: [],
		silent: [...waited],
		stale,
		complete: false
	};
	for (let round = 1; ; round++) {
		const answers = await Promise.all(
			waited.map(async (url) => {
				try {
					return {
						url,
						lists: historyLists(
							await call(url, 'get_account_history', [opts.account, -1, 100]),
							opts.trxId
						)
					};
				} catch {
					return { url, lists: null };
				}
			})
		);
		for (const a of answers) {
			if (a.lists !== null) everAnswered.add(a.url);
			if (a.lists === true) everListed.add(a.url);
		}
		const listed = waited.filter((u) => everListed.has(u));
		// A node that answered without it, and has not listed it since, is still
		// waited for even when it is quiet this round: it may be the one a
		// server's indexer reads from.
		const notListed = waited.filter((u) => everAnswered.has(u) && !everListed.has(u));
		const silent = waited.filter((u) => !everAnswered.has(u));
		const must = opts.mustList;
		const complete =
			listed.length > 0 &&
			(must === undefined
				? notListed.length === 0
				: !notListed.some(must) && listed.length * 2 > listed.length + notListed.length);
		last = { listed, notListed, silent, stale, complete };
		if (last.complete) return last;
		log(
			`  round ${round}: ${listed.length} of ${listed.length + notListed.length} node(s) list it in @${opts.account}'s history …`
		);
		if (now() + interval > until) return last;
		await sleep(interval);
	}
}
