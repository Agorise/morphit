/**
 * apps/indexer/src/db/snapshotLocalState.ts — (rv2-5, rv2-1c)
 *
 * What a published indexer snapshot may carry, and what a restore must scrub.
 *
 * A snapshot is pinned on public IPFS and re-served by every instance, so it
 * must hold only state DERIVED FROM THE CHAIN — things any node could rebuild
 * by replaying blocks. The export used to dump the whole database, and the
 * relay shares that database: every push subscription (device endpoint token,
 * keys, user agent, locale) and the push queue went out with it, tying
 * pseudonymous accounts to push-provider device identities. The relay's
 * pending-transfer queue went out too — and a node restoring it would have had
 * its own relay pay out the PUBLISHER's queued welcome bonuses and refills from
 * its own wallet.
 *
 * `LOCAL_ONLY_TABLES` is the list whose rows are exported as EMPTY and wiped
 * on restore (an older snapshot still carries them). `CHAIN_DERIVED_TABLES` is
 * everything else. Every table in schema.sql must be in exactly one of the two
 * lists — the snapshot-local-state test fails on an unclassified table, so a
 * new table cannot leak by default.
 */
import type { Database } from './pool.js';

/** Tables whose rows never leave this box in a snapshot. */
export const LOCAL_ONLY_TABLES: readonly string[] = [
	// Relay push: device endpoints + keys + user agents, and the delivery queue.
	'push_subscriptions',
	'push_pending',
	// Offline notices: the addresses users gave this instance (sealed), their
	// code counters, the notices waiting their delay, the links sent, and
	// which key sealed them.
	'offline_notify_channels',
	'offline_notify_code_log',
	'offline_notify_address_log',
	'offline_notify_pending',
	'offline_notify_links',
	'offline_notify_key',
	'offline_notify_leave',
	'offline_notify_matrix_rooms',
	// v80: who was reminded to review which trade, and those notes' queue.
	'review_reminders',
	'offline_notify_review_pending',
	// Relay payout queue: THIS operator's wallet's pending transfers.
	'relay_pending_transfers',
	// Local view counters served by this instance's API.
	'order_views',
	// This instance's own price observations (its peers, its feeds).
	'price_drift_baseline',
	'price_peer_observations',
	// v77: the frozen-source watch's memory (each price source's last reading).
	'price_source_state',
	// This instance's own record of the witnesses' missed blocks (v72).
	'witness_missed_samples',
	// This operator's moderation decisions.
	'moderation_flag_clearances',
	// The RPC directory row is chain-derived, but the RELAY merges it into its
	// pool at boot, before the indexer has re-verified it against the signed
	// op. A restored row is the publisher's word, so it never travels:
	// the node picks the directory up again from the next signed directory op.
	'rpc_directory',
	// Which fee ops THIS node already re-judged with a chain re-fetch (G1,
	// v1.20.0). Bookkeeping about this node's own RPC work, not chain state;
	// the verdicts themselves travel in orders / stranger_fees / ops.
	'fee_reverify_done',
	// MK-H2 (v1.20.0): the BTC fee-address numbering is a CACHE of a pure
	// function of `ops` + `releases`. It is never taken on a snapshot's word:
	// the restoring node rebuilds it from its own (op-log-checked) event log
	// on the next BTC-fee order (fee/btcFeeAddressIndex.ts).
	'btc_fee_address_log',
	// This node's own hourly observations of the chain's account-creation
	// fee, stamped with ITS wall clock: an install timeline, not chain state.
	'witness_fee_history',
	// v1.21.8: every operator's orders and earnings, recomputed in the
	// background from chain-derived tables (indexer/operatorStats.ts) — a
	// cache, rebuilt after a restore, never taken on a snapshot's word.
	'operator_stats'
];

/** known_instances columns that come from the chain (the register op). The
 *  rest are this node's probe opinions — raw error text, proxy addresses,
 *  each peer's self-description as cached — and never leave it: the export
 *  writes only these columns, and a restore resets the rest. */
export const KNOWN_INSTANCES_CHAIN_COLUMNS: readonly string[] = [
	'origin',
	'operator_account',
	'registered_at_block',
	'registered_at_time'
];

/** Tables rebuilt from the chain (ops, derived views, detector output over
 *  chain data). `operator_blocks` is mixed: its `origin = 'local'` rows are
 *  this operator's own blocks and are handled row by row. `known_instances`
 *  is mixed by column (KNOWN_INSTANCES_CHAIN_COLUMNS). */
export const CHAIN_DERIVED_TABLES: readonly string[] = [
	'account_loyalty',
	'account_loyalty_milestones',
	'accounts',
	'blocks',
	'chat_folders',
	'chat_identities',
	'chat_messages',
	'chat_read_state',
	'featured_slot_bids',
	'fee_attestations',
	// v1.21.8: every fee op with the BLURT transfers that paid it (the
	// Operators page's earnings). Recorded live or re-fetched from the chain.
	'fee_payment_legs',
	'fee_payments',
	'fee_transfers',
	'feedback',
	'feedback_responses',
	'indexer_state',
	'instance_payment_methods',
	'known_instances',
	'one_way_pile_on',
	'operator_attribution_events',
	'operator_blocks',
	'operator_earnings',
	// G1 (v1.20.0): the on-chain fee_recipient history, rebuilt identically by
	// replay or by the boot back-fill from `ops`. A fast-synced node needs it to
	// judge fees exactly as the publisher did.
	'operator_fee_recipients',
	'operator_registration_events',
	'operators',
	'ops',
	'orders',
	'profiles',
	'related_accounts',
	'releases',
	'review_concentration',
	'schema_migrations',
	'stranger_fees',
	'suspicious_reciprocity',
	'trade_concentration',
	// v76 (ADR-0055 M1): each trader's partner counts, worked out from
	// feedback and orders every 10 minutes. Rebuilt by the first pass after a
	// restore either way; carried so the line shows straight away.
	// v78: the BLURT transfers that prove a trade from the v1.24.12 activation
	// time. Chain-derived like the waiver evidence; spot-checked against the
	// chain after a restore (snapshotChainCheck.ts).
	'trade_transfers',
	'trader_partners',
	'user_settings',
	// v70: the BLURT legs that prove a first-buy waiver trade (a review may
	// cite one from the consensus activation time). Chain-derived like the
	// reviews they admit; spot-checked against the chain after a restore
	// (snapshotChainCheck.ts).
	'waiver_trade_transfers'
];

/** `pg_dump` arguments that keep local-only rows out of the dump. */
export function exportExclusionArgs(): string[] {
	return [
		...LOCAL_ONLY_TABLES.map((t) => `--exclude-table-data=public.${t}`),
		// Mixed tables: their chain rows / chain columns are appended
		// separately (snapshot-export).
		'--exclude-table-data=public.operator_blocks',
		'--exclude-table-data=public.known_instances'
	];
}

/**
 * Wipe local-only state a restored snapshot brought with it (an older
 * snapshot, or one from a publisher on an older build, still carries it).
 * Returns the number of rows removed (or, for known_instances, reset to
 * unprobed). Tables absent from an older schema are
 * skipped.
 */
export async function scrubRestoredLocalState(db: Database): Promise<number> {
	const present = await db.query<{ table_name: string }>(
		`SELECT table_name FROM information_schema.tables
		  WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`
	);
	const have = new Set(present.rows.map((r) => r.table_name));
	let removed = 0;
	for (const t of LOCAL_ONLY_TABLES) {
		if (!have.has(t)) continue;
		const r = await db.query(`DELETE FROM ${t}`);
		removed += r.rowCount ?? 0;
	}
	// known_instances is chain-derived (the register op writes its rows), but
	// its PROBE columns are the publisher's own network observations — status
	// ('mismatch' is an accusation), failure counts toward the 7-day prune, the
	// error text, and each peer's self-description as the publisher cached it.
	// This node forms its own (v1.20.0, E12): every row starts unprobed, and the
	// probe re-classifies them within a few scans.
	if (have.has('known_instances')) {
		const r = await db.query(
			`UPDATE known_instances SET
			    last_probe_status = 'never', last_probed_at = NULL, last_probe_error = NULL,
			    consecutive_failures = 0, cached_name = NULL, cached_tagline = NULL,
			    cached_contact_url = NULL, cached_alt_networks = NULL,
			    cached_indexed_block = NULL, cached_chain_lag_sec = NULL,
			    cached_clearnet_eliminated = FALSE
			  WHERE last_probe_status IS DISTINCT FROM 'never' OR last_probed_at IS NOT NULL`
		);
		removed += r.rowCount ?? 0;
	}
	if (have.has('operator_blocks')) {
		const col = await db.query(
			`SELECT 1 FROM information_schema.columns
			  WHERE table_schema = current_schema() AND table_name = 'operator_blocks' AND column_name = 'origin'`
		);
		if ((col.rowCount ?? 0) > 0) {
			const r = await db.query(`DELETE FROM operator_blocks WHERE origin = 'local'`);
			removed += r.rowCount ?? 0;
		}
	}
	return removed;
}

/** Function and trigger names schema.sql itself creates (kept on restore). */
export function schemaRoutineNames(schemaSql: string): {
	functions: Set<string>;
	triggers: Set<string>;
} {
	const functions = new Set<string>();
	const triggers = new Set<string>();
	const noComments = schemaSql.replace(/--[^\n]*/g, '');
	for (const m of noComments.matchAll(
		/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s*\(/gi
	)) {
		functions.add(m[1]!.toLowerCase());
	}
	for (const m of noComments.matchAll(
		/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+"?([a-z_][a-z0-9_]*)"?/gi
	)) {
		triggers.add(m[1]!.toLowerCase());
	}
	return { functions, triggers };
}

/**
 * Drop every routine, trigger, rule and event trigger a restored dump created
 * that schema.sql does not (rv2-1c). A snapshot is DATA; any code it carries
 * would otherwise run on this node — a trigger fires on the indexer's own
 * writes, an event trigger on its next migration. Returns what was dropped,
 * as human-readable names.
 *
 * `currentSchemaOnly` limits it to the connection's own schema (the boot-time
 * check on a running node, whose database may hold other schemas); event
 * triggers are database-wide and always checked.
 */
export async function dropRoutinesNotInSchema(
	db: Pick<Database, 'query'>,
	schemaSql: string,
	opts: { readonly currentSchemaOnly?: boolean } = {}
): Promise<string[]> {
	const keep = schemaRoutineNames(schemaSql);
	const dropped: string[] = [];
	const scope = opts.currentSchemaOnly === true ? 'AND n.nspname = current_schema()' : '';

	// Event triggers first: they fire on the DDL below. Superuser-only to
	// create, so only a superuser restore can have any.
	const evt = await db
		.query<{ evtname: string }>(`SELECT evtname FROM pg_event_trigger`)
		.catch(() => ({
			rows: [] as Array<{ evtname: string }>
		}));
	for (const e of evt.rows) {
		await db.query(`DROP EVENT TRIGGER IF EXISTS ${quoteIdent(e.evtname)} CASCADE`);
		dropped.push(`event trigger ${e.evtname}`);
	}

	const trg = await db.query<{ tgname: string; rel: string }>(
		`SELECT t.tgname, format('%I.%I', n.nspname, c.relname) AS rel
		   FROM pg_trigger t
		   JOIN pg_class c ON c.oid = t.tgrelid
		   JOIN pg_namespace n ON n.oid = c.relnamespace
		  WHERE NOT t.tgisinternal
		    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
		    AND n.nspname NOT LIKE 'pg\\_%' ${scope}`
	);
	for (const t of trg.rows) {
		if (keep.triggers.has(t.tgname.toLowerCase())) continue;
		await db.query(`DROP TRIGGER IF EXISTS ${quoteIdent(t.tgname)} ON ${t.rel} CASCADE`);
		dropped.push(`trigger ${t.tgname} on ${t.rel}`);
	}

	const rules = await db.query<{ rulename: string; rel: string }>(
		`SELECT r.rulename, format('%I.%I', n.nspname, c.relname) AS rel
		   FROM pg_rewrite r
		   JOIN pg_class c ON c.oid = r.ev_class
		   JOIN pg_namespace n ON n.oid = c.relnamespace
		  WHERE r.rulename <> '_RETURN'
		    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
		    AND n.nspname NOT LIKE 'pg\\_%' ${scope}`
	);
	for (const r of rules.rows) {
		await db.query(`DROP RULE IF EXISTS ${quoteIdent(r.rulename)} ON ${r.rel} CASCADE`);
		dropped.push(`rule ${r.rulename} on ${r.rel}`);
	}

	const fns = await db.query<{ name: string; sig: string; kind: string }>(
		`SELECT p.proname AS name, p.oid::regprocedure::text AS sig, p.prokind AS kind
		   FROM pg_proc p
		   JOIN pg_namespace n ON n.oid = p.pronamespace
		  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
		    AND n.nspname NOT LIKE 'pg\\_%' ${scope}
		    AND NOT EXISTS (
		          SELECT 1 FROM pg_depend d
		           WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`
	);
	for (const f of fns.rows) {
		if (keep.functions.has(f.name.toLowerCase())) continue;
		const what = f.kind === 'p' ? 'PROCEDURE' : f.kind === 'a' ? 'AGGREGATE' : 'FUNCTION';
		await db.query(`DROP ${what} IF EXISTS ${f.sig} CASCADE`);
		dropped.push(`${what.toLowerCase()} ${f.sig}`);
	}
	return dropped;
}

function quoteIdent(s: string): string {
	return `"${s.replace(/"/g, '""')}"`;
}
