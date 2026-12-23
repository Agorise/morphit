/**
 * v1.24.12 — find the first block produced at or after a time, in a handful of
 * block-header reads instead of a scan.
 *
 * From @khrom's "Finding a Block Among 65 Million – Using Time to Optimize
 * Blockchain Data Retrieval" (blurt.blog, 2026-12-08), as refined in
 * @drakernoise's reply: start from the head, not from two distant blocks.
 *
 * A Blurt block is produced in a 3-second slot. A missed slot does not use up
 * a block number, so block n+1 is at least 3 s after block n. That gives two
 * bounds on the answer A (the first block stamped >= T), from any block b
 * whose time t_b is known:
 *
 *   - if t_b >= T:  A >= b - floor((t_b - T) / 3)   (fewer blocks fit between)
 *   - if t_b <  T:  A <= b + ceil((T - t_b) / 3)    (A is at most that far on)
 *
 * The search reads the LOWEST block the answer can be. If that block is
 * stamped >= T, it is the answer (nothing lower can be). If not, it becomes the
 * new lower edge, and the highest block the answer can be is read to tighten
 * the upper edge. Without missed slots this ends in one or two reads; each
 * missed slot between T and the head costs at most a little. Bisection takes
 * over if the bounds stop closing quickly (a long run of missed slots), so the
 * worst case stays logarithmic.
 *
 * Only block headers are read (condenser_api.get_block_header): a few hundred
 * bytes each, never the block's transactions.
 */

/** Blurt's block interval: one slot every 3 seconds. */
export const BLOCK_INTERVAL_SECONDS = 3;

/** Reads a block's timestamp in whole seconds since the epoch, or null when
 *  the block does not exist. */
export type ReadBlockTime = (blockNum: number) => Promise<number | null>;

export interface BlockAtTimeResult {
	/** The first block stamped at or after the time asked; the head when the
	 *  time is after the head's (no block has been produced then yet). */
	readonly block: number;
	/** Its timestamp, seconds since the epoch. */
	readonly blockTime: number;
	/** How many header reads the search took (not counting the head's). */
	readonly reads: number;
	/** The time asked is after the head block: the answer is the head. */
	readonly afterHead: boolean;
}

/** Interpolation rounds before bisection takes over. */
const INTERPOLATION_ROUNDS = 8;
/** A hard ceiling on header reads (bisection over 2^40 blocks fits). */
export const MAX_READS = 48;

export class BlockAtTimeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BlockAtTimeError';
	}
}

/**
 * The first block whose timestamp is >= `target` (seconds since the epoch).
 * `head` / `headTime`: the chain head, from get_dynamic_global_properties.
 */
export async function findBlockAtTime(
	target: number,
	head: number,
	headTime: number,
	readTime: ReadBlockTime
): Promise<BlockAtTimeResult> {
	if (!Number.isSafeInteger(head) || head < 1) throw new BlockAtTimeError('bad head block');
	if (target > headTime) return { block: head, blockTime: headTime, reads: 0, afterHead: true };

	let reads = 0;
	const read = async (n: number): Promise<number> => {
		if (reads >= MAX_READS) throw new BlockAtTimeError('too many reads');
		reads++;
		const t = await readTime(n);
		if (t === null) throw new BlockAtTimeError(`block ${n} not found`);
		return t;
	};

	// The answer lies in (lo, hi]: every block <= lo is stamped < target, and
	// hi is stamped >= target. lo = 0 stands for "before block 1".
	let lo = 0;
	let loTime = Number.NEGATIVE_INFINITY;
	let hi = head;
	let hiTime = headTime;

	for (let round = 0; hi - lo > 1; round++) {
		if (round >= INTERPOLATION_ROUNDS) {
			// Bisection: the bounds were not closing fast (many missed slots).
			const mid = lo + Math.floor((hi - lo) / 2);
			const t = await read(mid);
			if (t >= target) {
				hi = mid;
				hiTime = t;
			} else {
				lo = mid;
				loTime = t;
			}
			continue;
		}
		// The lowest block the answer can be.
		const lowest = Math.max(lo + 1, hi - Math.floor((hiTime - target) / BLOCK_INTERVAL_SECONDS));
		if (lowest >= hi) break; // hi itself is the lowest possible: it is the answer
		const t = await read(lowest);
		if (t >= target) {
			// Nothing below `lowest` can be stamped >= target: found.
			return { block: lowest, blockTime: t, reads, afterHead: false };
		}
		lo = lowest;
		loTime = t;
		// The highest block the answer can be; it is stamped >= target.
		const highest = Math.min(hi, lo + Math.ceil((target - loTime) / BLOCK_INTERVAL_SECONDS));
		if (highest < hi && highest > lo) {
			const th = await read(highest);
			if (th >= target) {
				hi = highest;
				hiTime = th;
			} else {
				// Cannot happen with 3-second slots (a clock step on the chain?):
				// keep it correct by moving the lower edge instead.
				lo = highest;
				loTime = th;
			}
		}
	}
	return { block: hi, blockTime: hiTime, reads, afterHead: false };
}

/** Parses a chain timestamp ("2026-12-01T11:10:09", UTC, no zone) to seconds. */
export function chainTimeToSeconds(raw: unknown): number | null {
	if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(raw)) return null;
	const ms = Date.parse(`${raw}Z`);
	return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
