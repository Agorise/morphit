/**
 * Morphit explorer — search-input parser (Batch K).
 *
 * Takes a raw user-typed string from the search bar and classifies
 * it as one of:
 *
 *   • account   — a Blurt account name like "alice" or "@alice".
 *   • txid      — a Blurt transaction id (40 hex chars).
 *   • block     — a positive integer block number.
 *   • unknown   — couldn't classify; the UI shows "no idea what
 *                 this is" rather than guessing.
 *
 * Pure: no I/O, no DOM.  The actual lookup happens after
 * classification.
 *
 * Edge cases handled:
 *
 *   - Leading/trailing whitespace stripped.
 *   - "@alice" is the same as "alice".
 *   - All-digit input that's also a valid account-name ("123abc"
 *     is NOT a valid account because account names must start
 *     with a letter, but "1234" alone classifies as block).
 *   - Hex strings of length 40 → txid; other hex lengths → unknown
 *     (we don't try to be clever about block-id lookups).
 *
 * The parser is deliberately strict.  Better to return 'unknown'
 * and prompt the user than to silently route to the wrong target.
 */

const ACCOUNT_NAME_RE = /^[a-z][a-z0-9.-]{1,14}[a-z0-9]$/;
const HEX_TXID_RE = /^[0-9a-fA-F]{40}$/;
const POSITIVE_INT_RE = /^[0-9]+$/;

export type ParsedSearchTarget =
	| { kind: 'account'; account: string }
	| { kind: 'txid'; txid: string }
	| { kind: 'block'; blockNumber: number }
	/** v1.24.12: a date and time, UTC — seconds since the epoch. The explorer
	 *  asks the indexer for the first block produced at or after it. */
	| { kind: 'time'; seconds: number }
	| { kind: 'unknown'; raw: string };

/** "2026-12-01", "2026-12-01 11:10", "2026-12-01 11:10:09", with "T" or a space
 *  between, and an optional "Z" or "UTC" — always read as UTC (block times are
 *  UTC). */
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?\s*(?:Z|UTC)?$/i;

/** The seconds of a UTC date and time, or null when it is not a real one. */
export function parseUtcDateTime(raw: string): number | null {
	const m = DATE_TIME_RE.exec(raw.trim());
	if (!m) return null;
	const num = (i: number): number => Number(m[i] ?? '0');
	const [Y, M, D, H, MI, S] = [num(1), num(2), num(3), num(4), num(5), num(6)];
	if (M < 1 || M > 12 || D < 1 || D > 31 || H > 23 || MI > 59 || S > 59) return null;
	const ms = Date.UTC(Y, M - 1, D, H, MI, S);
	const back = new Date(ms);
	// 2026-02-30 is not a date (Date.UTC would roll it into March).
	if (back.getUTCFullYear() !== Y || back.getUTCMonth() !== M - 1 || back.getUTCDate() !== D) {
		return null;
	}
	return ms / 1000;
}

export function parseSearchInput(raw: string): ParsedSearchTarget {
	if (typeof raw !== 'string') return { kind: 'unknown', raw: String(raw) };
	const trimmed = raw.trim();
	if (trimmed.length === 0) return { kind: 'unknown', raw: trimmed };

	// Strip a leading @ — accommodates "@alice" the same as "alice".
	const stripped = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;

	// Block number: pure digits, parse to int, must be positive.
	if (POSITIVE_INT_RE.test(stripped)) {
		const n = Number(stripped);
		// Cap at JS-safe-integer / chain-realistic upper bound.
		// 2^53 is way beyond any conceivable block number; this
		// guards against pathological "100000000000000000" inputs.
		if (Number.isInteger(n) && n > 0 && n < Number.MAX_SAFE_INTEGER) {
			return { kind: 'block', blockNumber: n };
		}
		return { kind: 'unknown', raw: trimmed };
	}

	// v1.24.12: a date and time (UTC).
	const seconds = parseUtcDateTime(trimmed);
	if (seconds !== null) return { kind: 'time', seconds };

	// Transaction id: 40 hex chars.
	if (HEX_TXID_RE.test(stripped)) {
		return { kind: 'txid', txid: stripped.toLowerCase() };
	}

	// Account name: lowercase, starts with letter, 3-16 chars.
	if (ACCOUNT_NAME_RE.test(stripped)) {
		return { kind: 'account', account: stripped };
	}

	return { kind: 'unknown', raw: trimmed };
}
