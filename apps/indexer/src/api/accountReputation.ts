/**
 * v1.24.12 — the reputation line of a batch of accounts, exactly as an order
 * card shows it: the composite score, the reviews behind it and the completed
 * trades.
 *
 * The profile's review lists used to carry only a review count and the RAW
 * time-decayed average, while order cards and the chat header show the
 * composite score and the trade count. The same trader then read "4.75" on a
 * review row and "3.97" on their order card. The owner asked for the
 * reputation line to look the same everywhere, so the review lists now get
 * their numbers from the very joins and the very score function the order
 * cards use (feedbackAggregateJoin, tradeCountJoin, reputationFieldsFromRow).
 * One query for the whole page, scoped to its accounts.
 */
import type { Database } from '$db/pool';
import {
	accountsJoin,
	feedbackAggregateJoin,
	reputationFieldsFromRow,
	reputationSelectColumns,
	tradeCountJoin,
	type ReputationRow
} from '$api/reputationJoin';

export interface AccountReputation {
	/** Reviews counted for the score (after the anti-ring exclusions). */
	readonly count: number;
	/** The raw time-decayed average; null without counted reviews. */
	readonly weighted_rating: number | null;
	/** The composite score every order card shows; null without one. */
	readonly reputation_score: number | null;
	/** Completed trades (both sides credited), sock-puppet filtered. */
	readonly trade_count: number;
	/** Fewer than 4 completed trades (the 🌱 chip). */
	readonly is_new_trader: boolean;
}

/** An account with no reviews and no trades. */
export const NO_REPUTATION: AccountReputation = {
	count: 0,
	weighted_rating: null,
	reputation_score: null,
	trade_count: 0,
	is_new_trader: true
};

/** The reputation line of each account in `accounts` (duplicates are fine). */
export async function accountReputations(
	db: Database,
	accounts: readonly string[]
): Promise<Map<string, AccountReputation>> {
	const out = new Map<string, AccountReputation>();
	const unique = [...new Set(accounts)];
	if (unique.length === 0) return out;
	const scope = 'SELECT unnest($1::text[])';
	const res = await db.query<ReputationRow & { account: string }>(
		`SELECT o.account,
		       ${reputationSelectColumns('o', 'a')}
		  FROM (SELECT DISTINCT unnest($1::text[]) AS account) o
${feedbackAggregateJoin('o', scope)}
${tradeCountJoin('o', 'tc', scope)}
		 ${accountsJoin('o', 'a')}`,
		[unique]
	);
	for (const row of res.rows) {
		const f = reputationFieldsFromRow(row);
		out.set(row.account, {
			count: f.feedback_count,
			weighted_rating: f.weighted_rating,
			reputation_score: f.reputation_score,
			trade_count: f.trade_count,
			is_new_trader: f.is_new_trader
		});
	}
	return out;
}
