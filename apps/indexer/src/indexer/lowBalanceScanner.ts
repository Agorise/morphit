/**
 * Morphit indexer — low-balance auto-refill scanner (ADR-0010 §3).
 *
 * Periodic job that detects active Morphit users whose on-chain
 * BLURT balance has dropped below the configured threshold, and
 * queues a top-up (refillAmountBlurt, 2 BLURT by default) via
 * relay_pending_transfers. The relay's existing drainer broadcasts
 * these asynchronously.
 *
 * "Active" here means, within activityWindowDays: the account posted a
 * fee-paid order on this instance, or (v1.24.10) this instance's relay
 * created it and it sent a chat message. Users who haven't touched
 * Morphit in a while don't need our dust.
 *
 * Cooldown: we won't queue a second refill for the same account
 * within refillCooldownDays. Cooldown is tracked by looking at
 * recent relay_pending_transfers rows with reason='dust_refill'
 * — no new table, no migration.
 *
 * Why it sits in the indexer rather than the relay: the indexer
 * has the Morphit op history needed to define "active user" and
 * already owns the relay_pending_transfers writer from the
 * welcome-bonus trigger. The relay just drains the queue.
 *
 * Failure model matches WitnessFeePoller: each scan is one
 * pass, errors are logged and counted, the loop keeps running.
 * A stuck scan doesn't block block processing (it's gated off
 * the Poller's tick loop via maybePoll).
 */

import type { BlurtClient } from '$blurt/client';
import type { Database } from '$db/pool';
import { parseBlurtAmount } from '$indexer/fee-transfer';
import { logger } from '$log';

const log = logger('low-balance');

export interface LowBalanceScanConfig {
	/** Minimum ms between scans. */
	readonly intervalMs: number;
	/** BLURT balance below which we consider refill. */
	readonly thresholdBlurt: number;
	/** Activity window for "active user" classification. */
	readonly activityWindowDays: number;
	/** Cooldown before re-refilling the same account. */
	readonly refillCooldownDays: number;
	/** Amount per refill in BLURT. */
	readonly refillAmountBlurt: number;
	/** Max accounts to process per scan. Bounds RPC load and
	 *  damage if a bug queues refills for everyone. */
	readonly maxBatch: number;
}

export interface ScanResult {
	/** Candidates considered this cycle (after activity + cooldown
	 *  filters, before balance check). */
	readonly candidatesChecked: number;
	/** How many were below threshold and got a refill queued. */
	readonly refillsQueued: number;
	/** RPC errors encountered this cycle. */
	readonly rpcErrors: number;
}

export class LowBalanceScanner {
	private lastScanAt = 0;

	constructor(
		private readonly db: Database,
		private readonly blurt: BlurtClient,
		private readonly relayAccount: string,
		private readonly config: LowBalanceScanConfig,
		/** THIS instance's operator tag.  When set, the
		 *  scanner's candidate query JOINs against `orders.operator_tag`
		 *  and refills only users whose recent orders were attributed
		 *  to THIS instance.  When undefined (operator unregistered),
		 *  the scanner refills nothing — conservative default,
		 *  matching the operator-payout gate in operatorEarnings.ts.
		 *  Pre-Part-111, the scanner refilled any user whose ops
		 *  appeared in this indexer's `ops` table — which is every
		 *  user in the federation, multiplying treasury spend by the
		 *  federation count. */
		private readonly instanceOperatorTag: string | undefined
	) {}

	/** Throttled runner for the Poller tick loop. No-op between
	 *  intervals. Safe to call on every tick. */
	async maybeScan(): Promise<void> {
		const now = Date.now();
		if (now - this.lastScanAt < this.config.intervalMs) return;
		this.lastScanAt = now;
		try {
			const result = await this.scanOnce();
			if (result.candidatesChecked > 0 || result.refillsQueued > 0) {
				log.info('scan_complete', {
					candidates_checked: result.candidatesChecked,
					refills_queued: result.refillsQueued,
					rpc_errors: result.rpcErrors
				});
			}
		} catch (err) {
			log.error('scan_failed', {}, err);
		}
	}

	/** Perform one scan. Exposed for tests and operator-triggered
	 *  scans. */
	async scanOnce(): Promise<ScanResult> {
		// Step 1: find candidate accounts. "Active Morphit users who
		// haven't received a dust refill within the cooldown window
		// AND aren't the relay itself."
		const candidates = await this.selectCandidates();
		if (candidates.length === 0) {
			return { candidatesChecked: 0, refillsQueued: 0, rpcErrors: 0 };
		}

		// Step 2: batch-fetch on-chain balances. One RPC for up to
		// maxBatch accounts.
		let balances: ReadonlyMap<string, string | undefined>;
		let rpcErrors = 0;
		try {
			const accounts = await this.blurt.getAccounts(candidates, { userFacing: false });
			balances = new Map(
				Array.from(accounts.entries()).map(
					([name, acc]) => [name, acc.balance] as [string, string | undefined]
				)
			);
		} catch (err) {
			log.error('rpc_get_accounts_failed', {}, err);
			rpcErrors++;
			return {
				candidatesChecked: candidates.length,
				refillsQueued: 0,
				rpcErrors
			};
		}

		// Step 3: filter to those below threshold + queue refills.
		let refillsQueued = 0;
		for (const name of candidates) {
			const balanceStr = balances.get(name);
			if (balanceStr === undefined) {
				// Account missing from chain response — probably a
				// deleted or renamed account. Skip silently; the
				// cooldown filter won't pick this one up again until
				// an op from it lands.
				continue;
			}
			const balance = parseBlurtAmount(balanceStr);
			if (balance === null) {
				// Unparseable balance string — log for operator
				// visibility but don't explode.
				log.warn('unparseable_balance', {
					account: name,
					raw: balanceStr
				});
				continue;
			}
			if (balance < this.config.thresholdBlurt) {
				try {
					if (await this.queueRefill(name)) refillsQueued++;
				} catch (err) {
					// Queueing failure is worth logging but shouldn't
					// stop the scan — other accounts may still qualify.
					log.error('queue_refill_failed', { account: name }, err);
				}
			}
		}

		return {
			candidatesChecked: candidates.length,
			refillsQueued,
			rpcErrors
		};
	}

	// ─── Internals ────────────────────────────────────────────────

	/** Candidate query: accounts row exists, had a Morphit op in
	 *  the last activityWindow days, and no dust_refill queued
	 *  within the cooldown window. Excludes the relay itself.
	 *
	 *  additionally requires that the account had an
	 *  order in the activity window attributed to THIS instance's
	 *  operator_tag.  Closes the federation-cost gap: older,
	 *  every operator's scanner queued refills for every user
	 *  active across the federation, multiplying treasury spend
	 *  by the federation count.  Now each operator refills only
	 *  users who interacted with their own instance.
	 *
	 *  Users active across multiple instances may be refilled by
	 *  each independently (per-instance cooldown applies); this
	 *  is acceptable — they ARE active users of each.
	 *
	 *  Only orders whose listing fee verified count as activity: an
	 *  account that posts orders without paying ('missing', 'underpaid')
	 *  would otherwise collect a dust refill from this instance per
	 *  cooldown for nothing.
	 *
	 *  v1.24.10: OR the account was created by THIS instance's relay (the
	 *  site already paid ~104 BLURT to make it) and sent a chat message in
	 *  the activity window. A new member who only answers other people's
	 *  orders posts no order of their own, so before this they spent their
	 *  signup BLURT on chat and were never topped up. Only this relay's own
	 *  signups qualify this way, so the federation-cost rule above still
	 *  holds: each site tops up only people it signed up or who pay it fees.
	 *
	 *  Candidates are sampled at random: an active account with a healthy
	 *  balance never enters the cooldown, so a fixed order let the same
	 *  `maxBatch` accounts fill every scan and starved everyone after them.
	 *
	 *  When `instanceOperatorTag === undefined`, the JOIN's WHERE
	 *  clause matches no rows and the scanner refills nothing.
	 *  Conservative default — an unregistered operator pays
	 *  nothing.
	 */
	private async selectCandidates(): Promise<string[]> {
		// fast-path: nothing to query if the operator
		// hasn't set MORPHIT_INSTANCE_OPERATOR_TAG.
		// hardening: log once per tick so the operator sees an
		// explicit "I'm running but doing nothing" trail.
		if (this.instanceOperatorTag === undefined) {
			log.debug('low_balance_scan_skipped_unset_operator_tag', {
				reason: 'MORPHIT_INSTANCE_OPERATOR_TAG_unset'
			});
			return [];
		}

		const activityCutoff = this.intervalAgo(this.config.activityWindowDays * 24 * 60 * 60 * 1000);
		const cooldownCutoff = this.intervalAgo(this.config.refillCooldownDays * 24 * 60 * 60 * 1000);

		const result = await this.db.query<{ name: string }>(
			`SELECT a.name
			   FROM accounts a
			  WHERE a.name <> $1
			    AND (
			          EXISTS (
			            SELECT 1 FROM orders ord
			             WHERE ord.account = a.name
			               AND ord.created_at >= $2
			               AND ord.operator_tag = $5
			               AND ord.fee_status IN ('verified', 'verified_by_attestation')
			          )
			       OR (
			            a.creator = $1
			            AND EXISTS (
			              SELECT 1 FROM chat_messages cm
			               WHERE cm.sender = a.name
			                 AND cm.created_at >= $2
			            )
			          )
			        )
			    AND NOT EXISTS (
			          SELECT 1 FROM relay_pending_transfers r
			           WHERE r.recipient = a.name
			             AND r.reason = 'dust_refill'
			             AND r.created_at >= $3
			        )
			  ORDER BY random()
			  LIMIT $4`,
			[
				this.relayAccount,
				activityCutoff,
				cooldownCutoff,
				this.config.maxBatch,
				this.instanceOperatorTag
			]
		);
		return result.rows.map((r) => r.name);
	}

	/** Queue one refill row; true when a row was queued. Matches the
	 *  pattern used by the welcome-bonus trigger in the feedback handler.
	 *
	 *  The WHERE NOT EXISTS applies the cooldown (a refill already queued
	 *  OR sent within it). It is NOT atomic under READ COMMITTED: two
	 *  scanners (two indexer processes on one database) could both see no
	 *  row and both insert. The partial unique index
	 *  relay_pending_transfers_dust_refill_queued_uidx (migration v66:
	 *  one QUEUED dust_refill per recipient) makes the second insert a
	 *  no-op through ON CONFLICT … DO NOTHING. */
	private async queueRefill(recipient: string): Promise<boolean> {
		const cooldownCutoff = this.intervalAgo(this.config.refillCooldownDays * 24 * 60 * 60 * 1000);
		const r = await this.db.query(
			`INSERT INTO relay_pending_transfers
			   (recipient, kind, amount_blurt, reason, created_at)
			 SELECT $1, 'liquid', $2, 'dust_refill', NOW()
			 WHERE NOT EXISTS (
			     SELECT 1 FROM relay_pending_transfers
			      WHERE recipient = $1
			        AND reason = 'dust_refill'
			        AND created_at >= $3
			 )
			 ON CONFLICT (recipient) WHERE reason = 'dust_refill' AND broadcast_at IS NULL
			 DO NOTHING`,
			[recipient, this.config.refillAmountBlurt, cooldownCutoff]
		);
		return (r.rowCount ?? 0) > 0;
	}

	/** Utility: timestamp N ms ago as a Date. Extracted so tests
	 *  can mock Date.now() consistently. */
	private intervalAgo(ms: number): Date {
		return new Date(Date.now() - ms);
	}
}

/** What a member's top-up chances look like (GET /v1/account/:account/topup).
 *
 *  The same rule as the scanner's candidate query, for one account, without
 *  the balance read: the chat shows "a free top-up is on its way" only when
 *  this is true, so the promise is never made to someone the scanner would
 *  skip (another site's signup who never posted a fee-paid order here, an
 *  account in its cooldown, or an instance with no operator tag). */
export interface TopUpEligibility {
	/** The scanner would refill this account once its balance is below the
	 *  threshold. */
	readonly eligible: boolean;
	/** When the cooldown after the last refill ends (ISO), or null. */
	readonly cooldown_until: string | null;
}

export async function topUpEligibility(
	db: Pick<Database, 'query'>,
	opts: {
		readonly relayAccount: string;
		readonly instanceOperatorTag: string | undefined;
		readonly activityWindowDays: number;
		readonly refillCooldownDays: number;
		readonly nowMs?: number;
	},
	account: string
): Promise<TopUpEligibility> {
	const now = opts.nowMs ?? Date.now();
	const day = 24 * 60 * 60 * 1000;
	const cooldownMs = opts.refillCooldownDays * day;
	const last = await db.query<{ at: Date }>(
		`SELECT MAX(created_at) AS at FROM relay_pending_transfers
		  WHERE recipient = $1 AND reason = 'dust_refill'`,
		[account]
	);
	const lastAt = last.rows[0]?.at ?? null;
	const cooldownUntil =
		lastAt !== null && new Date(lastAt).getTime() + cooldownMs > now
			? new Date(new Date(lastAt).getTime() + cooldownMs).toISOString()
			: null;
	if (opts.instanceOperatorTag === undefined || account === opts.relayAccount) {
		return { eligible: false, cooldown_until: cooldownUntil };
	}
	const active = await db.query<{ ok: boolean }>(
		`SELECT (
		          EXISTS (
		            SELECT 1 FROM orders ord
		             WHERE ord.account = $1
		               AND ord.created_at >= $2
		               AND ord.operator_tag = $3
		               AND ord.fee_status IN ('verified', 'verified_by_attestation')
		          )
		       OR EXISTS (
		            SELECT 1 FROM accounts a
		             WHERE a.name = $1
		               AND a.creator = $4
		               AND EXISTS (
		                 SELECT 1 FROM chat_messages cm
		                  WHERE cm.sender = a.name
		                    AND cm.created_at >= $2
		               )
		          )
		        ) AS ok`,
		[
			account,
			new Date(now - opts.activityWindowDays * day),
			opts.instanceOperatorTag,
			opts.relayAccount
		]
	);
	return {
		eligible: active.rows[0]?.ok === true && cooldownUntil === null,
		cooldown_until: cooldownUntil
	};
}
