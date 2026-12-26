/**
 * Morphit indexer — poller loop.
 *
 * Every `blockIntervalMs` ms, ask the chain where we are and apply
 * any irreversible blocks we haven't yet. Crash-safe: resumes from
 * `indexer_state.last_applied_block` on restart.
 *
 * The loop is a small state machine:
 *
 *   running        → normal polling (default)
 *   cooling_down   → transient error; sleep errorBackoffMs then try again
 *   stopping       → shutdown requested; finish current block then exit
 *
 * Per ADR-0008, we only apply blocks where
 *   block_num <= last_irreversible_block_num
 * so the DB never contains any op that could still be rolled back
 * by a fork. This makes reorg handling a non-concern.
 */

import type pg from 'pg';

import type { Config } from '$config';
import type { BlurtClient } from '$blurt/client';
import type { Database } from '$db/pool';
import { computeClearnetEliminated, clearnetLegsFromConfig } from './clearnetGate.ts';
import { relayReportsHiddenOnly } from './relayPosture.ts';
import { applyBlock } from '$indexer/dispatcher';
import { BlockVerifyMonitor, type BlockLike, type BlockVerifyStats } from '$blurt/blockVerify';
import { reconcileOperatorRegistrations } from '$indexer/reconcileRegistrations';
import { consumeInOrderWithPrefetch } from '$indexer/prefetch';
import { flowBackfill, makeGovernor } from '$indexer/flowBackfill';
import { memoryBudgetBytes, processRssBytes } from '$indexer/memoryBudget';
import { orderbookEventBus } from '$indexer/orderbookEventBus';
import { chatEventBus } from '$indexer/chatEventBus';
import { detectRelatedAccounts } from '$indexer/signals';
import { WitnessFeePoller } from '$indexer/witnessFeePoller';
import { LowBalanceScanner } from '$indexer/lowBalanceScanner';
import { OperatorAccountBalanceScanner } from '$indexer/operatorAccountBalanceScanner';
import { FederationProbeScheduler } from '$indexer/federationProbe';
import { buildSignupAnomalyProbe } from '$indexer/signupAnomalyProbe';
import type { FeeVerifier } from '$indexer/fee/verifier';
import { buildBtcFeeVerifier, buildXmrFeeVerifier } from '$indexer/fee/externalFeeVerifiers';
import type { TieredFeeVerifier } from '$indexer/fee/tieredFeeVerifier';
import { FeeSourceHealth } from '$indexer/fee/feeSourceHealth';
import { makeSourceFetch, sourceClearnetAllowed, isClearnetSource } from '$indexer/sourceFetch';
import {
	hiddenServiceProxyConfigFromEnv,
	type HiddenServiceProxyConfig
} from '@morphit/hidden-transport';
import {
	BlockNotConfirmedError,
	prefetchBlockConfirmations
} from '$indexer/fee/btcFeeBlockConfirm';
import { reconcileAfterUpgrade } from '$indexer/reconcileUpgrade';
import { ExternalFeeRechecker } from '$indexer/fee/externalFeeRecheck';
import { healForeignDatabaseCode } from '$indexer/foreignCodeHeal';
import {
	externalFeeAvailability,
	type ExternalFeeAvailability
} from '$indexer/fee/externalFeeAvailability';
import { BlurtFeeReverifier } from '$indexer/blurtFeeReverify';
import { FeeLegsBackfill } from '$indexer/feeLegsBackfill';
import { OperatorStatsRefresher } from '$indexer/operatorStats';
import { OfficialOpReverifier } from '$indexer/officialOpReverify';
import type { EndpointState } from '@morphit/rpc-pool';
import { TreasurySource } from '$indexer/treasurySource';
import type { BlurtPriceSource } from '$indexer/price/source';
import type { FxRateSource } from '$indexer/fx/source';
import { logger } from '$log';
import { checkWaiverEvidence, WaiverEvidenceGapError } from '$indexer/waiverEvidenceGuard';
import { checkTradeEvidence, TradeEvidenceGapError } from '$indexer/tradeEvidenceGuard';
import { checkFirstPartnerRule, FirstPartnerGapError } from '$indexer/firstPartnerGuard';
import { checkRepeatTradesRule, RepeatTradesGapError } from '$indexer/repeatTradesGuard';
import {
	healNamingTimes,
	healOrderAccounts,
	rewalkAllPairs
} from '$indexer/reputation/repeatTrades';
import { redoReviewSignals } from '$indexer/reviewSignalsRedo';
import { recomputeReviewTrust, TRUST_PASS_INTERVAL_MS } from '$indexer/reputation/reviewTrust';
import { blockTimeOf } from '$indexer/blockTime';

const log = logger('poller');

const INDEXER_STATE_ID = 1;

/** Describes how the poller was last initialized — exposed for the
 *  /v1/health endpoint via the PollerStatus accessor. */
export interface PollerStatus {
	readonly running: boolean;
	readonly chainHeadBlock: number;
	readonly indexedBlock: number;
	/** The indexedBlock captured when the poller started, so /v1/health can
	 *  derive a catch-up rate ((indexedBlock − bootIndexedBlock) / uptime) and
	 *  from it an ETA to caught-up while a fresh node replays the chain. */
	readonly bootIndexedBlock: number;
	readonly startedAt: Date;
	readonly lastError: string | null;
	readonly lastErrorAt: Date | null;
	/** wall time the chain head was last read, or
	 *  null before the first read. Lets the fast path tell a lag it has
	 *  measured from a head it has not seen for a long time. */
	readonly chainHeadSeenAt?: Date | null;
	/** block time of the last committed block, or
	 *  null before one is committed this run. */
	readonly indexedBlockTime?: Date | null;
}

/** Read or initialise the persistent state row. On first boot the
 *  row is created with `startBlock - 1` as last-applied, so the next
 *  block to process is exactly `startBlock`. */
async function ensureStateRow(
	db: Database,
	config: Config
): Promise<{ lastApplied: number; chainId: string }> {
	const existing = await db.query<{
		last_applied_block: string;
		chain_id: string;
	}>(
		`SELECT last_applied_block::text, chain_id
		 FROM indexer_state WHERE id = $1`,
		[INDEXER_STATE_ID]
	);
	if (existing.rowCount === 1) {
		const row = existing.rows[0]!;
		return {
			lastApplied: parseInt(row.last_applied_block, 10),
			chainId: row.chain_id
		};
	}
	// First boot — initialise.
	await db.query(
		`INSERT INTO indexer_state (id, last_applied_block, chain_id, waiver_evidence_through_block,
		                            repeat_trades_through_block, trade_evidence_through_block,
		                            first_partner_through_block)
		 VALUES ($1, $2, $3, $2, $2, $2, $2)
		 ON CONFLICT (id) DO NOTHING`,
		[INDEXER_STATE_ID, Math.max(0, config.startBlock - 1), config.chainId]
	);
	return {
		lastApplied: Math.max(0, config.startBlock - 1),
		chainId: config.chainId
	};
}

/** Update last_applied_block in the same transaction where the
 *  block's ops were written. Never call this outside a tx. */
export async function markApplied(client: pg.PoolClient, blockNum: number): Promise<void> {
	await client.query(
		`UPDATE indexer_state SET
			last_applied_block = $1,
			last_applied_at = NOW(),
			-- In step only while it was: a gap left by an older version stays
			-- visible (waiverEvidenceGuard.ts).
			waiver_evidence_through_block = CASE
				WHEN waiver_evidence_through_block = last_applied_block THEN $1
				ELSE waiver_evidence_through_block
			END,
			-- The same for the v1.23.5 repeat-trade rule (repeatTradesGuard.ts).
			repeat_trades_through_block = CASE
				WHEN repeat_trades_through_block = last_applied_block THEN $1
				ELSE repeat_trades_through_block
			END,
			-- The same for the v1.24.12 trade-transfer evidence (tradeEvidenceGuard.ts).
			trade_evidence_through_block = CASE
				WHEN trade_evidence_through_block = last_applied_block THEN $1
				ELSE trade_evidence_through_block
			END,
			-- The same for the v1.24.15 first-partner rule (firstPartnerGuard.ts).
			first_partner_through_block = CASE
				WHEN first_partner_through_block = last_applied_block THEN $1
				ELSE first_partner_through_block
			END
		 WHERE id = $2`,
		[blockNum, INDEXER_STATE_ID]
	);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			'abort',
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true }
		);
	});
}

/** The Poller is a long-lived object — constructed once, `run()` is
 *  called to drive the loop, `stop()` triggers graceful shutdown. */
/** v1.7.5 — blocks per JSON-RPC batch during catch-up.
 *
 *  20 is a deliberate middle: it cuts catch-up request count by 20x (a 5,000
 *  block backlog goes from 5,000 requests to 250), while keeping any single
 *  response small enough that a node isn't asked to marshal megabytes at once
 *  and a timeout doesn't discard much work. It also stays well under the pool's
 *  per-endpoint budget, so one batch is one paced request, not a burst.
 *
 *  Not operator-tunable on purpose: the number that matters here belongs to the
 *  node operators we are asking to carry us, not to whoever runs this instance.
 */
const BLOCK_FETCH_BATCH = 20;

export class Poller {
	private readonly startedAt = new Date();
	/** (v1.20.2, E1) Full block verification, REPORT-ONLY: every applied
	 *  block's merkle root, id and link are recomputed and counted, never
	 *  acted on (blurt/blockVerify.ts). Read by /v1/health for operators. */
	private readonly blockVerify = new BlockVerifyMonitor();
	private status: PollerStatus;
	private readonly abort = new AbortController();
	/** Last time the signal-detection pass ran (or 0 if never). */
	private lastSignalsAt = 0;
	/** Throttle for the RPC-trust chain-consistency cross-check. */
	private lastConsistencyCheckAt = 0;
	/** Witness-fee poller — hourly cadence baked in. Separate
	 *  tracker so it can evolve independently of the signal
	 *  cadence. */
	private readonly witnessFeePoller: WitnessFeePoller;
	private readonly lowBalanceScanner: LowBalanceScanner;
	private readonly operatorBalanceScanner: OperatorAccountBalanceScanner;
	private readonly federationProbe: FederationProbeScheduler;
	/** Verifies BTC/XMR txid listing fees (the order handler stores them
	 *  `pending_external`) and re-checks pending / attested / recently-missing
	 *  ones, outside any block transaction. */
	private readonly externalFeeRechecker: ExternalFeeRechecker;
	/** v1.20.0 (G1) — one-shot re-judging of BLURT fee ops indexed before the
	 *  tagged operator's fee account was known here. */
	private readonly blurtFeeReverifier: BlurtFeeReverifier;
	/** v1.21.8 — records what the fee ops indexed by an older version paid
	 *  (the Operators page's earnings), from re-fetched transactions. */
	private readonly feeLegsBackfill: FeeLegsBackfill;
	/** v1.21.8 — every operator's orders and earnings for /v1/operators,
	 *  recomputed in the background into operator_stats. */
	private readonly operatorStatsRefresher: OperatorStatsRefresher;
	/** Re-judges stored release / rpc-directory ops by their signature, from
	 *  agreed blocks (officialOpReverify.ts). */
	private readonly officialOpReverifier: OfficialOpReverifier;
	/** F4 — origins already alerted for sharing our relay account, so we
	 *  don't re-log every probe cycle. Per-process (a restart re-alerts,
	 *  which is fine — the operator wants to know on every boot). */
	private readonly alertedSharedRelayOrigins = new Set<string>();
	/** Fee verifiers for BTC/XMR orders. Built initially from
	 *  env-var fallbacks in the constructor; subsequently
	 *  rebuilt by `refreshFeeVerifiersFromTreasury()` whenever
	 *  the chain-pinned treasury (`releases.treasury`)
	 *  resolves to an address different from what the active
	 *  verifier was constructed with.  Mutable on purpose: the
	 *  fork-attack defense requires verifiers to follow the
	 *  chain-pinned canonical without an indexer restart.
	 *  Undefined entries mean the corresponding fee method has
	 *  no address available (chain or env) — the order handler
	 *  rejects orders claiming an unconfigured method with a
	 *  clear reason code. */
	private feeVerifiers: {
		btc?: TieredFeeVerifier;
		xmr?: TieredFeeVerifier;
	};
	/** How every explorer is reached: onion over a fresh Tor circuit per
	 *  request, clearnet only where allowed (indexer/sourceFetch.ts). */
	private readonly sourceFetch: typeof fetch;
	/** (zero-clearnet nodes) Background probe of the onion explorers: a
	 *  method is advertised only while one of its onion explorers answers.
	 *  Null on a node that may use clearnet. */
	readonly feeSourceHealth: FeeSourceHealth | null;
	/** Tracks the address each active verifier was constructed
	 *  with, so refreshFeeVerifiersFromTreasury() can detect
	 *  when a rebuild is needed.  Undefined when no verifier
	 *  is currently active for that chain. */
	private feeVerifierAddresses: {
		btc?: string;
		xmr?: string;
	} = {};
	/** canonical fee amounts in the asset's smallest
	 *  unit, resolved from the same TreasurySource as the
	 *  verifiers above.  Threaded through to the order handler
	 *  via OpContext.feeAmounts so a hostile fork can't
	 *  underprice their env satoshis/piconero independently of
	 *  the chain-pinned address. */
	/** Whether this node takes BTC / XMR fees at all, and which explorers
	 *  it may ask — fixed by its config (externalFeeAvailability.ts). */
	private readonly feeAvailability: {
		btc: ExternalFeeAvailability;
		xmr: ExternalFeeAvailability;
	};
	private feeAmounts: {
		btcSatoshis?: number;
		xmrPiconero?: bigint;
		/** chain-pinned BLURT fee base (tier-1, pre-multiplier),
		 *  resolved chain-pin > env by the same TreasurySource.  Threaded
		 *  to the order handler so the BLURT floor is deterministic across
		 *  the federation rather than each node's own env value. */
		blurtBase?: number;
	} = {};
	/** Source of truth for "what address should the verifiers
	 *  be checking right now?" — chain-pinned takes precedence
	 *  over env, with env as bootstrap fallback.  See
	 *  treasurySource.ts for the resolution policy. */
	private readonly treasurySource: TreasurySource;

	/** Snapshot of every configured explorer's health (EWMA latency,
	 *  consecutive failures, cooldown deadline) merged across the
	 *  BTC and XMR verifiers.  `/v1/health?verbose=1` calls this to
	 *  render the per-explorer health table for the operator.
	 *
	 *  replaces the old shared `explorerBreaker` field
	 *  (CircuitBreaker).  Each verifier now owns its own EndpointPool
	 *  with latency-aware ordering; this accessor merges their
	 *  snapshots into one list keyed by URL.  Strict superset of
	 *  what the breaker exposed — adds EWMA latency. */
	get explorerHealthSnapshot(): readonly EndpointState[] {
		const out: EndpointState[] = [];
		const btc = this.feeVerifiers.btc;
		if (btc !== undefined) {
			out.push(...btc.endpointSnapshot());
		}
		const xmr = this.feeVerifiers.xmr;
		if (xmr !== undefined) {
			out.push(...xmr.endpointSnapshot());
		}
		return out;
	}

	/** Health of the Blurt RPC endpoint pool that polls blocks — the
	 *  pool whose endpoints all going dead froze sync in the beta5
	 *  firefight.  Distinct from `explorerHealthSnapshot` (external
	 *  BTC/XMR fee-verification explorers); this is the chain feed the
	 *  indexer itself depends on.  Exposed on /v1/health so an operator
	 *  triaging a stalled sync can see at a glance whether their RPC
	 *  endpoints are reachable. */
	get rpcEndpointSnapshot(): readonly EndpointState[] {
		return this.blurt.endpointSnapshot();
	}

	constructor(
		private readonly config: Config,
		private readonly db: Database,
		private readonly blurt: BlurtClient,
		private readonly priceSource: BlurtPriceSource | null,
		/** USD→fiat FX source for the FX-aware first-order floor.
		 *  null when the operator has disabled the FX feed — the
		 *  floor then falls back to USD-only treatment (see
		 *  fiatToUsd below). */
		private readonly fxSource: FxRateSource | null = null,
		/** The Tor / I2P proxies the fee explorers are reached through
		 *  (default: config.hiddenProxies, else the environment). */
		proxies?: HiddenServiceProxyConfig
	) {
		this.witnessFeePoller = new WitnessFeePoller(db, blurt);
		this.lowBalanceScanner = new LowBalanceScanner(
			db,
			blurt,
			config.relayAccount,
			{
				intervalMs: config.lowBalanceRefillIntervalMs,
				thresholdBlurt: config.lowBalanceThresholdBlurt,
				activityWindowDays: config.lowBalanceActivityWindowDays,
				refillCooldownDays: config.lowBalanceRefillCooldownDays,
				refillAmountBlurt: config.lowBalanceRefillAmountBlurt,
				maxBatch: config.lowBalanceMaxBatch
			},
			config.instanceOperatorTag
		);
		this.operatorBalanceScanner = new OperatorAccountBalanceScanner(blurt, {
			intervalMs: config.operatorBalanceIntervalMs,
			accounts: [
				{
					name: config.relayAccount,
					thresholdBlurt: config.operatorBalanceRelayThresholdBlurt,
					role: 'relay'
				},
				{
					name: config.feeRecipient,
					thresholdBlurt: config.operatorBalanceFeesThresholdBlurt,
					role: 'fees'
				}
			],
			failureAlertThreshold: config.operatorBalanceFailureAlertThreshold,
			// Wire the anomaly probe iff the operator set
			// MORPHIT_INDEXER_RELAY_HEALTH_URL. Empty string → no
			// probe → scanner attaches no anomaly field, which is
			// the same pre-feature behavior. When configured, the
			// probe fetches the relay's /v1/health?verbose=1 to
			// judge whether a LOW_BALANCE alert should carry a
			// kill-switch recommendation.
			signupAnomalyProbe:
				config.relayHealthUrl.length > 0
					? buildSignupAnomalyProbe(config.relayHealthUrl)
					: undefined
		});

		// Phase D.5 — federation probe scheduler.  Walks the
		// known_instances table picking instances due for probing,
		// fans out HTTP requests to /v1/instance + /v1/health +
		// /v1/orderbook, classifies status, persists.  Self-
		// throttling: scanOnce ticks once per intervalMs from the
		// poller loop.  No opt-out — federation discovery is
		// always-on so users on this instance can find others.
		//
		// 15-second tick keeps newly-registered peers visible
		// quickly: a register op landing on chain → another
		// indexer's chain replay (≤3s for the next block) →
		// known_instances row inserted with status='never' → next
		// scheduler tick (≤15s) sees it as probe-due and fires the
		// HTTP probe.  Median time from broadcast to peer-shows-up:
		// ~30 seconds.
		this.federationProbe = new FederationProbeScheduler(db, {
			intervalMs: 15_000,
			// Don't network-probe our own public URL (hairpin-NAT fragile).
			// Prefer the explicit instanceOrigin; otherwise derive the
			// instance origin from the indexer's public origin by stripping
			// a leading "indexer." subdomain (same transform the RSS
			// self-URL builder uses), so this matches the directory row for
			// both same-origin and indexer-subdomain deploys.
			selfOrigin: config.instanceOrigin ?? config.publicOrigin.replace(/\/\/indexer\./, '//'),
			// F4 — flag any OTHER instance advertising our relay account: both
			// indexers would credit the same signup's welcome bonus from their
			// separate DBs (OPERATIONS.md §29). Alert once per offending origin.
			selfRelayAccount: config.relayAccount,
			onSharedRelayAccount: (peerOrigin: string): void => {
				if (this.alertedSharedRelayOrigins.has(peerOrigin)) return;
				this.alertedSharedRelayOrigins.add(peerOrigin);
				log.error('shared_relay_account_detected', {
					relay_account: config.relayAccount,
					peer_origin: peerOrigin,
					impact: 'welcome_bonus_double_spend_risk',
					remedy: 'each Morphit instance MUST use its own relay/fees accounts (OPERATIONS.md §29)'
				});
			},
			// Our own chain lag, read straight from the poller state (no HTTP),
			// so the self-reachable row can show 'syncing' while catching up.
			localLagBlocks: () => {
				const st = this.getStatus();
				if (!st.running || st.chainHeadBlock <= 0) return null;
				return Math.max(0, st.chainHeadBlock - st.indexedBlock);
			},
			// v1.23.2 — our own indexed block, for the self row (never probed).
			localIndexedBlock: () => {
				const st = this.getStatus();
				return st.running && st.indexedBlock > 0 ? st.indexedBlock : null;
			},
			// v1.15.3 — the current chain head, so the probe can tell a
			// clearnet-blocked-but-alive operator (recent on-chain action) from a
			// dead one, and label it 'clearnet_blocked' instead of 'unreachable'.
			currentBlock: () => {
				const st = this.getStatus();
				return st.running && st.chainHeadBlock > 0 ? st.chainHeadBlock : null;
			},
			// our own branding, straight from config (same values
			// /v1/instance serves).  The self row is never network-probed,
			// so this is the ONLY way its cached_name/tagline/contact/alt
			// columns get populated — without it the operator's own
			// directory card is stuck on the operator-account fallback.
			// v1.17.4: our own clearnet gate, so the operator's OWN card can show the
			// 🏅 badge. Peers saw it (their probe reads our /v1/instance); we never
			// wrote it for ourselves, so morphitlat — a zero-clearnet node — was the
			// only instance that could not see its own badge.
			localClearnetEliminated: () =>
				computeClearnetEliminated(clearnetLegsFromConfig(config, relayReportsHiddenOnly())),
			selfBranding: () => ({
				name: config.instanceName ?? null,
				tagline: config.instanceTagline ?? null,
				contactUrl: config.instanceContactUrl ?? null,
				altNetworks: {
					tor: config.instanceTorAddress ?? null,
					lokinet: config.instanceLokinetAddress ?? null,
					i2p_b32: config.instanceI2pB32Address ?? null,
					i2p_name: config.instanceI2pNameAddress ?? null,
					ens: config.instanceEnsName ?? null,
					nostr: config.instanceNostrPubkey ?? null
				}
			}),
			// the resolved (chain-pin > env > canonical default)
			// treasury addresses THIS indexer verifies against.  The
			// probe compares each peer's advertised /v1/instance treasury
			// against this; a non-null divergence → 'mismatch' (a peer
			// trying to redirect fee payments to a non-canonical address).
			canonicalTreasury: () => this.verifierTreasuryAddresses()
		});

		// ADR-0011 sub-phase 4b: fee verifiers. Build each only if
		// an address is available — initially from env-var
		// each verifier now owns its own EndpointPool with
		// per-explorer latency tracking + cooldown ladder.  The
		// poller no longer instantiates a shared CircuitBreaker;
		// the `explorerHealthSnapshot` accessor above merges both
		// verifiers' pool snapshots into the unified per-URL view
		// `/v1/health?verbose=1` exposes.

		// TreasurySource is the resolution layer between "what
		// address should the verifier check?" and the two
		// possible answers (chain-pinned via release op,
		// env-var fallback otherwise).  See treasurySource.ts.
		// We pass env-var fallbacks here; refreshFeeVerifiers...()
		// queries the DB for chain-pinned values and prefers
		// those when present.
		this.treasurySource = new TreasurySource(db, {
			btcAddress: config.btcFeeAddress,
			btcSatoshis: config.btcFeeSatoshis,
			xmrAddress: config.xmrFeeAddress,
			xmrPiconero: config.xmrFeePiconero.toString(),
			blurtBase: config.feeBaseBlurt
		});

		// Initial verifiers — built from env-only at construction
		// time because we can't await in a constructor.  The first
		// poller-loop tick calls refreshFeeVerifiersFromTreasury()
		// which DOES await the DB and rebuilds with chain-pinned
		// addresses if a treasury-bearing release op is already
		// in the table.  Worst case: one block applied with the
		// env-var address before the chain-pin takes over.
		this.feeVerifiers = {};
		this.feeAvailability = {
			btc: externalFeeAvailability(config, 'btc'),
			xmr: externalFeeAvailability(config, 'xmr')
		};
		this.sourceFetch = makeSourceFetch({
			proxies: proxies ?? config.hiddenProxies ?? hiddenServiceProxyConfigFromEnv(process.env),
			clearnetAllowed: sourceClearnetAllowed(config)
		});
		this.feeSourceHealth =
			config.blurtRpcEndpoints.length === 0
				? new FeeSourceHealth(
						(['btc', 'xmr'] as const).flatMap((method) =>
							this.feeAvailability[method].off === null
								? this.feeAvailability[method].explorerUrls
										.filter((spec) => !isClearnetSource(spec.replace(/^(raw-tx|node)\+/, '')))
										.map((spec) => ({ method, spec }))
								: []
						),
						this.sourceFetch
					)
				: null;
		this.buildVerifiersFromBootstrap();
		// reads the CURRENT verifiers/amounts on every
		// pass, so a chain re-pin of the treasury is followed automatically.
		this.externalFeeRechecker = new ExternalFeeRechecker(
			db,
			() => ({ verifiers: this.feeVerifiers, amounts: this.feeAmounts }),
			(orderId) => orderbookEventBus.emit(orderId)
		);
		this.blurtFeeReverifier = new BlurtFeeReverifier({
			db,
			blurt: this.blurt,
			config,
			onOrderVerified: (orderId) => orderbookEventBus.emit(orderId)
		});
		this.officialOpReverifier = new OfficialOpReverifier({ db, blurt: this.blurt, config });
		this.feeLegsBackfill = new FeeLegsBackfill({ db, blurt: this.blurt });
		this.operatorStatsRefresher = new OperatorStatsRefresher({ db });

		this.status = {
			running: false,
			chainHeadBlock: 0,
			indexedBlock: 0,
			bootIndexedBlock: 0,
			startedAt: this.startedAt,
			lastError: null,
			lastErrorAt: null,
			chainHeadSeenAt: null,
			indexedBlockTime: null
		};
	}

	/** Bootstrap-time verifier construction.  Called once from
	 *  the constructor with env-only values — no DB access, since
	 *  the constructor is sync.  The first poller-loop tick then
	 *  calls refreshFeeVerifiersFromTreasury() which does query
	 *  the DB and rebuilds with chain-pinned values when present.
	 *
	 *  Worst case: one block applied with the env-var address
	 *  before the chain-pin takes over.  In practice the loop
	 *  refresh happens before any block is processed in run(),
	 *  so even that one-block window is unlikely. */
	private buildVerifiersFromBootstrap(): void {
		if (this.feeAvailability.btc.off === null) {
			this.feeVerifiers.btc = this.btcVerifierFor(this.config.btcFeeAddress);
			this.feeVerifierAddresses.btc = this.config.btcFeeAddress;
			this.feeAmounts.btcSatoshis = this.config.btcFeeSatoshis;
		}
		if (this.feeAvailability.xmr.off === null) {
			// later+ — no view key required.  Per-payment proof
			// verification is the new design; the indexer holds NO
			// xmr secrets.
			this.feeVerifiers.xmr = this.xmrVerifierFor(this.config.xmrFeeAddress);
			this.feeVerifierAddresses.xmr = this.config.xmrFeeAddress;
			this.feeAmounts.xmrPiconero = this.config.xmrFeePiconero;
		}
		// Say once, at boot, why a method is off — an empty address line left
		// over from the old "leave it empty to inherit the pinned address"
		// advice now turns the method off, and the operator must see that.
		for (const m of ['btc', 'xmr'] as const) {
			const off = this.feeAvailability[m].off;
			if (off === 'disabled_by_operator') {
				log.warn(`${m}_fee_off`, {
					reason: off,
					hint: `MORPHIT_INDEXER_${m.toUpperCase()}_FEE_ADDRESS is set empty, which turns ${m.toUpperCase()} fees off on this node; delete the line to take the address pinned on chain`
				});
			} else if (off !== null) {
				log.info(`${m}_fee_off`, { reason: off });
			}
		}
		// BLURT is always an accepted fee method; seed the
		// base from env at bootstrap.  The first treasury refresh
		// replaces it with the chain-pinned value when one exists.
		this.feeAmounts.blurtBase = this.config.feeBaseBlurt;
	}

	/** The BTC / XMR verifiers for `address` (fee/externalFeeVerifiers.ts). */
	private btcVerifierFor(address: string): TieredFeeVerifier {
		return buildBtcFeeVerifier(
			address,
			this.feeAvailability.btc,
			this.config.btcMinSuccessfulResponses,
			this.sourceFetch
		);
	}

	private xmrVerifierFor(address: string): TieredFeeVerifier {
		return buildXmrFeeVerifier(
			address,
			this.feeAvailability.xmr,
			this.config.xmrMinSuccessfulResponses,
			this.sourceFetch
		);
	}

	/** Per-cycle verifier refresh.
	 *
	 *  Called from the poller loop on each iteration.  Asks the
	 *  TreasurySource for the currently-canonical addresses
	 *  (chain-pinned takes precedence over env-var), and rebuilds
	 *  whichever verifiers reference an address that no longer
	 *  matches.  No-op for the steady-state case where the chain
	 *  pin hasn't changed.
	 *
	 *  Why per-cycle and not per-block: release ops are signed
	 *  and rare (a few per year at most).  TreasurySource's
	 *  internal 30s cache absorbs the per-cycle hit so the DB
	 *  cost is bounded.  Even a 1Hz poll loop only generates one
	 *  DB query every 30 seconds.
	 *
	 *  Errors are caught and logged — a transient DB hiccup
	 *  shouldn't bring down the whole indexer.  If the source
	 *  fails to resolve, we keep using the existing verifier
	 *  (last-known-good).  The TreasurySource itself falls back
	 *  to env-only on DB errors, so this is double-belt safety.
	 */
	private async refreshFeeVerifiersFromTreasury(): Promise<void> {
		let snapshot;
		try {
			snapshot = await this.treasurySource.current();
		} catch (err) {
			log.warn('treasury_refresh_failed', {
				message: err instanceof Error ? err.message : String(err)
			});
			return;
		}

		// BTC. A method this node does not take (externalFeeAvailability:
		// an empty env address — even with an address pinned on chain — no
		// usable explorer, or a hidden-only node with no hidden explorer)
		// gets no verifier, whatever the pin says.
		const btcOn = this.feeAvailability.btc.off === null;
		const btcWanted = btcOn ? snapshot.btc?.address : undefined;
		const btcCurrent = this.feeVerifierAddresses.btc;
		if (btcWanted !== btcCurrent) {
			if (btcWanted === undefined) {
				// Address withdrawn — disable BTC verification.
				this.feeVerifiers.btc = undefined;
				this.feeVerifierAddresses.btc = undefined;
				this.feeAmounts.btcSatoshis = undefined;
				log.info('btc_verifier_disabled', { reason: 'no_address_available' });
			} else {
				this.feeVerifiers.btc = this.btcVerifierFor(btcWanted);
				this.feeVerifierAddresses.btc = btcWanted;
				log.info('btc_verifier_rebuilt', {
					source: snapshot.btc?.source ?? 'unknown'
				});
			}
		}
		// Always sync amount even if address unchanged — operator
		// might rotate the amount on the same address (e.g. price
		// move).  Cheap to update; the order handler reads it.
		if (btcOn && snapshot.btc !== null) {
			this.feeAmounts.btcSatoshis = snapshot.btc.satoshis;
		} else {
			this.feeAmounts.btcSatoshis = undefined;
		}

		// XMR — later+.
		//
		// The verifier no longer needs (or accepts) a view key.  Per-
		// payment tx_proof verification means the indexer holds NO
		// xmr secrets at all.  The poller rebuilds the verifier
		// only when the chain-pinned (or env-fallback) ADDRESS
		// changes; viewkey rotation is no longer a concept that
		// affects the verifier.
		//
		// When this node does not take XMR fees, or no address is
		// available (neither chain-pin nor env), the verifier is left
		// undefined and the order handler rejects xmr orders with
		// `fee_method_not_configured_xmr`.
		const xmrOn = this.feeAvailability.xmr.off === null;
		const xmrWanted = xmrOn ? snapshot.xmr?.address : undefined;
		const xmrCurrent = this.feeVerifierAddresses.xmr;
		if (xmrWanted !== xmrCurrent) {
			if (xmrWanted === undefined) {
				this.feeVerifiers.xmr = undefined;
				this.feeVerifierAddresses.xmr = undefined;
				log.info('xmr_verifier_disabled', {
					reason: 'no_address_available'
				});
			} else {
				this.feeVerifiers.xmr = this.xmrVerifierFor(xmrWanted);
				this.feeVerifierAddresses.xmr = xmrWanted;
				log.info('xmr_verifier_rebuilt', {
					addressSource: snapshot.xmr?.addressSource ?? 'unknown'
				});
			}
		}
		// Always sync the piconero amount — handles rotation case
		// where address stays but amount changes (e.g. price
		// move).  Catch the case where a hand-crafted DB row has a
		// malformed value (validateTreasury rejected it at write
		// time, so this is defense-in-depth only).
		if (xmrOn && snapshot.xmr !== null) {
			try {
				this.feeAmounts.xmrPiconero = BigInt(snapshot.xmr.piconero);
			} catch (err) {
				log.warn('xmr_piconero_coercion_failed', {
					value: String(snapshot.xmr.piconero).slice(0, 32),
					message: err instanceof Error ? err.message : String(err)
				});
				this.feeAmounts.xmrPiconero = undefined;
			}
		} else {
			this.feeAmounts.xmrPiconero = undefined;
		}

		// sync the BLURT base (chain-pin > env).  BLURT is
		// always an accepted method, so resolveBlurt yields a value
		// whenever the env fallback is positive; only an operator who
		// zeroed MORPHIT_INDEXER_FEE_BASE_BLURT (with no chain-pin)
		// produces null, in which case the order handler falls back to
		// its own config read.  Always synced so a chain re-pin (the
		// auto-re-pin daemon's whole purpose) propagates within one
		// poll cycle.
		if (snapshot.blurt !== null) {
			this.feeAmounts.blurtBase = snapshot.blurt.base;
		}
	}

	/** Start the loop. Resolves only when `stop()` is called (or on
	 *  a fatal, non-recoverable error). */
	/** One block's chain time (the start's first-trade evidence check reads
	 *  the last applied block's). Throws when the block is not served. */
	private async blockTimeAt(height: number): Promise<Date> {
		const b = await this.blurt.getBlock(height);
		if (b === null) throw new Error(`block ${height} not served`);
		return blockTimeOf(b.timestamp);
	}

	async run(): Promise<void> {
		// Before this node writes anything (even the state row below): drop
		// database code Morphit never creates (a hostile snapshot's trigger,
		// say) and hold the payouts it may have queued for the operator. Never
		// throws. foreignCodeHeal.ts.
		await healForeignDatabaseCode(this.db);

		// Chain-id pinning — first-boot initialises, subsequent boots
		// defend against accidentally-switched networks.
		const { lastApplied, chainId } = await ensureStateRow(this.db, this.config);
		if (chainId !== this.config.chainId) {
			throw new Error(
				`chain_id mismatch: DB recorded ${chainId}, config says ${this.config.chainId}. ` +
					`Refusing to boot — resetting the DB is the correct fix if the chain really changed.`
			);
		}

		// v1.21.17 — no silent gap in the first-trade evidence: blocks applied
		// by an older version past the activation time stop the node here,
		// before anything is applied (waiverEvidenceGuard.ts). The chain is
		// asked for one block's time; while it cannot answer, ask again.
		for (;;) {
			try {
				const r = await checkWaiverEvidence(this.db, (height) => this.blockTimeAt(height));
				if (r === 'set')
					log.info('waiver_evidence_marker_set', { last_applied_block: lastApplied });
				break;
			} catch (err) {
				if (err instanceof WaiverEvidenceGapError) {
					log.error('waiver_evidence_gap', {}, err);
					throw err;
				}
				log.warn('waiver_evidence_check_retry', {}, err instanceof Error ? err : undefined);
				if (this.abort.signal.aborted) return;
				await sleep(this.config.errorBackoffMs, this.abort.signal);
			}
		}

		// v1.24.12 — the same for the trade-transfer evidence (tradeEvidenceGuard.ts).
		for (;;) {
			try {
				const r = await checkTradeEvidence(this.db, (height) => this.blockTimeAt(height));
				if (r === 'set') log.info('trade_evidence_marker_set', { last_applied_block: lastApplied });
				break;
			} catch (err) {
				if (err instanceof TradeEvidenceGapError) {
					log.error('trade_evidence_gap', {}, err);
					throw err;
				}
				log.warn('trade_evidence_check_retry', {}, err instanceof Error ? err : undefined);
				if (this.abort.signal.aborted) return;
				await sleep(this.config.errorBackoffMs, this.abort.signal);
			}
		}

		// v1.24.15 — the same for the first-partner rule (firstPartnerGuard.ts).
		for (;;) {
			try {
				const r = await checkFirstPartnerRule(this.db, (height) => this.blockTimeAt(height));
				if (r === 'set') log.info('first_partner_marker_set', { last_applied_block: lastApplied });
				break;
			} catch (err) {
				if (err instanceof FirstPartnerGapError) {
					log.error('first_partner_gap', {}, err);
					throw err;
				}
				log.warn('first_partner_check_retry', {}, err instanceof Error ? err : undefined);
				if (this.abort.signal.aborted) return;
				await sleep(this.config.errorBackoffMs, this.abort.signal);
			}
		}

		// v1.23.5 — the same for the repeat-trade rule (repeatTradesGuard.ts).
		for (;;) {
			try {
				const r = await checkRepeatTradesRule(this.db, (height) => this.blockTimeAt(height));
				if (r === 'set') log.info('repeat_trades_marker_set', { last_applied_block: lastApplied });
				break;
			} catch (err) {
				if (err instanceof RepeatTradesGapError) {
					log.error('repeat_trades_gap', {}, err);
					throw err;
				}
				log.warn('repeat_trades_check_retry', {}, err instanceof Error ? err : undefined);
				if (this.abort.signal.aborted) return;
				await sleep(this.config.errorBackoffMs, this.abort.signal);
			}
		}
		// v1.23.5 — repeat trades (reputation/repeatTrades.ts), before any block
		// (the upgrade replay below included) is applied: when each partner was
		// named, for the orders completed without that recorded (before v1.23.5,
		// or by an older version after a rollback); the admitting order of every
		// review that has none recorded; the weight of every review; and, when
		// an older version may have raised them, Signals B and D again where a
		// proven trade may make a flag wrong (reviewSignalsRedo.ts). No live
		// verdict depends on these (a naming time not recorded counts as the
		// completion's; the review gate counts only reviews from the activation
		// time on), so a failure is logged and each is tried again at the next
		// start.
		try {
			const named = await healNamingTimes(this.db);
			if (named > 0) log.info('order_naming_times_set', { orders: named });
			const set = await healOrderAccounts(this.db);
			if (set > 0) log.info('review_order_accounts_set', { reviews: set });
			const changed = await rewalkAllPairs(this.db);
			if (changed > 0) log.info('review_weights_worked_out', { reviews: changed });
		} catch (err) {
			log.warn('review_weights_failed', {}, err instanceof Error ? err : undefined);
		}
		try {
			const redone = await redoReviewSignals(this.db);
			if (redone !== null) log.info('review_signals_redone', redone);
		} catch (err) {
			log.warn('review_signals_redo_failed', {}, err instanceof Error ? err : undefined);
		}

		// Capture bootIndexedBlock ONCE here (start): later status updates spread
		// ...this.status so it is preserved, giving /v1/health a stable rate baseline.
		this.status = {
			...this.status,
			indexedBlock: lastApplied,
			bootIndexedBlock: lastApplied,
			running: true
		};
		log.info('starting', {
			chain_id_prefix: chainId.slice(0, 8),
			last_applied_block: lastApplied
		});
		// Zero-clearnet nodes: start probing the onion fee explorers (a method
		// is advertised only while one answers). Background, never awaited.
		this.feeSourceHealth?.start();

		// one-shot reconciliation of operator registrations this
		// indexer previously recorded as REJECTED.  Self-heals the case
		// where a validator bug (e.g. regional-brand names
		// Persian ZWNJ) wrongly rejected a valid registration: once the
		// fixed indexer boots, the already-rejected op is replayed through
		// the register handler and materialised.  The handler is an UPSERT,
		// so superseded ops (a later registration by the same account was
		// applied) are never replayed and the handler refuses an older op
		// (v1.20.0, E5).  Safe no-op when there's nothing to heal; never
		// touches non-idempotent (order/fee) ops.
		// Best-effort: a failure here must not stop the poller from serving.
		try {
			await reconcileOperatorRegistrations({
				db: this.db,
				blurt: this.blurt,
				config: this.config,
				feeVerifiers: this.feeVerifiers,
				feeAmounts: this.feeAmounts,
				fiatToUsd: (amount: number, fiat: string): number | null => {
					if (this.fxSource) return this.fxSource.fiatToUsd(amount, fiat);
					if (fiat.trim().toUpperCase() === 'USD') return Number.isFinite(amount) ? amount : null;
					return null;
				},
				log: (msg, meta) => log.info(msg, meta ?? {})
			});
		} catch (err) {
			log.error('reconcile_registrations_failed', {}, err instanceof Error ? err : undefined);
		}

		// v1.20.0 (V3-1) — converge after an upgrade: re-validate stored release
		// rows from their raw payloads in `ops` (a v1.19 node stored the v1.20.0
		// release without treasury.btc.xpub / xmr.primary_address), then replay
		// order ops an older handler refused for reasons the current one no
		// longer gives (and the cancels/replaces that missed them). Idempotent,
		// local-only, before any block is applied. See reconcileUpgrade.ts.
		await reconcileAfterUpgrade({
			db: this.db,
			blurt: this.blurt,
			config: this.config,
			feeVerifiers: this.feeVerifiers,
			feeAmounts: this.feeAmounts,
			fiatToUsd: (amount: number, fiat: string): number | null => {
				if (this.fxSource) return this.fxSource.fiatToUsd(amount, fiat);
				if (fiat.trim().toUpperCase() === 'USD') return Number.isFinite(amount) ? amount : null;
				return null;
			},
			// the corrected pins may change the verifiers' addresses / amounts
			beforeReapply: () => this.refreshFeeVerifiersFromTreasury(),
			log: (msg, meta) => log.info(msg, meta ?? {})
		});

		while (!this.abort.signal.aborted) {
			try {
				// per-cycle treasury refresh.  Reads
				// the most recent valid release op's treasury
				// block and rebuilds the BTC/XMR verifiers if the
				// canonical address has changed.  TreasurySource
				// caches internally (30s default) so the DB cost
				// is amortized; this call is cheap.
				await this.refreshFeeVerifiersFromTreasury();
				await this.tick();
				await this.maybeRunSignals();
				await this.maybeRunReviewTrust();
				// Witness fee poll is self-throttling (hourly). Safe
				// to call every tick; it no-ops between intervals.
				// Errors are captured by the poller itself and
				// surfaced via alert sink, so a propagated throw
				// here would be an unexpected bug worth seeing.
				await this.witnessFeePoller.maybePoll();
				// Low-balance refill scanner — self-throttling every
				// few hours. Same rationale as witnessFeePoller: safe
				// to call every tick, errors captured internally.
				await this.lowBalanceScanner.maybeScan();
				// Operator-account balance monitoring — self-
				// throttling every 15 min by default. Fires alerts
				// via the AlertSink when relay/fees cross below
				// operator-configured thresholds. Opt-in: disabled
				// when both thresholds are 0 (the default).
				await this.operatorBalanceScanner.maybeScan();
				// Federation probe — self-throttling per-instance
				// (10min for healthy, 1h for failing); the scheduler
				// itself ticks every minute, then internally decides
				// which (if any) instances are due.  Errors caught
				// internally and logged.
				await this.federationProbe.maybeScan();
				// BTC/XMR fee verification, outside any block transaction —
				// self-throttling: new orders every 30 s (≤10 explorer lookups),
				// a full re-check every 10 min (≤25, each order ≤ once per 30
				// min). It only STARTS a pass here: the pass runs in the
				// background (explorers over Tor take seconds each) and the
				// loop goes on indexing. Errors are caught and logged inside.
				await this.externalFeeRechecker.maybeRun();
				// (v1.20.0, G1) BLURT fee re-verification — self-throttling (every
				// 10 min, ≤20 block fetches through the full RPC pool); each op is
				// re-judged once. Errors are caught and logged inside.
				await this.blurtFeeReverifier.maybeRun();
				// Release / rpc-directory ops stored before their signature was
				// checked are re-judged once each, from agreed blocks — first pass at
				// once, then while any wait for a quorum. Never throws.
				await this.officialOpReverifier.maybeRun();
				// (v1.21.8) What fee ops indexed by an older version paid, for the
				// Operators page — only STARTS a pass, in the background (≤25 block
				// fetches, then 10 s after it ends while any are left; never again
				// this process once none is). Never throws.
				await this.feeLegsBackfill.maybeRun();
				// (v1.21.8) The Operators page's figures — only STARTS a pass, in
				// the background: at once, then a minute after one when fee
				// payments or registrations changed, else every 10 minutes.
				// Never throws.
				await this.operatorStatsRefresher.maybeRun();
			} catch (err) {
				this.status = {
					...this.status,
					lastError: err instanceof Error ? err.message : String(err),
					lastErrorAt: new Date()
				};
				log.error('tick_failed', { backoff_ms: this.config.errorBackoffMs }, err);
				await sleep(this.config.errorBackoffMs, this.abort.signal);
			}
		}

		this.status = { ...this.status, running: false };
		log.info('stopped_gracefully');
	}

	/** One poll iteration. Fetches as many irreversible blocks as
	 *  are available and applies them. Exits when caught up, after
	 *  which the outer loop sleeps for one block interval. */
	private async tick(): Promise<void> {
		const dgp = await this.blurt.getDynamicGlobalProperties();
		this.status = {
			...this.status,
			chainHeadBlock: dgp.head_block_number,
			chainHeadSeenAt: new Date()
		};

		const irreversible = dgp.last_irreversible_block_num;
		// RPC trust layer — periodically cross-check that a quorum of endpoints
		// agree on an IRREVERSIBLE block (which, by definition of irreversibility,
		// every honest node MUST). Self-throttling; a no-op between intervals.
		// Cheap insurance that becomes essential once the pool includes nodes we
		// don't control (hidden-service / community RPC).
		await this.maybeCheckChainConsistency(irreversible);
		const from = this.status.indexedBlock + 1;
		if (from > irreversible) {
			// Caught up — sleep and come back.
			await sleep(this.config.blockIntervalMs, this.abort.signal);
			return;
		}

		// ─── Concurrent prefetch, strictly in-order apply ─────
		// The DB write and the volunteer-run RPC nodes want opposite things: the
		// DB wants bounded, in-order transactions; the nodes want few, spread-out
		// requests. We satisfy both. The FETCH is parallelised — up to
		// `concurrency` windows are in flight AT ONCE, each fired at a DIFFERENT
		// endpoint (pool startOffset rotation) so no single node is dogpiled and a
		// stalled node's window transparently falls back through the pool to
		// another. The APPLY is strictly ascending block order, ONE TRANSACTION
		// PER WINDOW (the ≤BLOCK_FETCH_BATCH blocks of a fetch window
		// share a single tx, amortising the per-commit fsync ~BLOCK_FETCH_BATCH×).
		// The tx is still SHORT — one window, never the whole catch-up — so a long
		// backfill never holds a tx open for minutes, holding locks + bloating
		// WAL. The FIFO/in-order guarantee lives in the `consumeInOrderWithPrefetch`
		// helper (covered by prefetch-in-order-smoke); this method supplies only
		// the window fetch + the window apply.
		type FetchedBlocks = Awaited<ReturnType<BlurtClient['getBlocks']>>;
		const endpointCount = Math.max(1, this.blurt.endpointCount());
		const concurrency =
			this.config.backfillConcurrency > 0 ? this.config.backfillConcurrency : endpointCount;

		let nextLo = from;
		let windowSeq = 0;

		// Start the next window's fetch, rotating its STARTING endpoint so
		// concurrent windows spread across nodes. Returns null when the backlog to
		// `irreversible` is exhausted. Tagged with `lo` so the consumer knows each
		// block's number without re-deriving it.
		const startNextWindow = (): Promise<{ lo: number; blocks: FetchedBlocks }> | null => {
			if (nextLo > irreversible) return null;
			const lo = nextLo;
			const hi = Math.min(lo + BLOCK_FETCH_BATCH - 1, irreversible);
			const window: number[] = [];
			for (let b = lo; b <= hi; b++) window.push(b);
			const offset = windowSeq % endpointCount;
			windowSeq++;
			nextLo = hi + 1;
			return this.blurt.getBlocks(window, offset).then((blocks) => ({ lo, blocks }));
		};

		// Apply one fetched window's blocks in strict ascending order, in a SINGLE
		// bounded transaction per window (the fetch batch is also the apply
		// batch). Wrapping the ≤BLOCK_FETCH_BATCH-block window in one withTx
		// amortises the per-commit fsync ~BLOCK_FETCH_BATCH× — the change that
		// turns a multi-hour backfill on a home-server disk into minutes. The tx
		// stays SHORT (one window, never the whole catch-up): a single tx spanning
		// the entire sync would hold locks for hours and keep bloating WAL, which
		// is exactly what we still refuse to do — so we cap the tx at one window.
		// Postgres makes this crash-safe for free: the window commits atomically or
		// not at all, so a crash mid-window rolls back cleanly and the outer loop
		// resumes from the persisted markApplied cursor — no partial or corrupt
		// state is possible. Returns false to STOP the pipeline (abort, or a node
		// returned a hole we must re-fetch next tick); the valid PREFIX applied
		// before the stop is COMMITTED, never discarded.
		const applyWindow = async ({
			lo,
			blocks
		}: {
			lo: number;
			blocks: FetchedBlocks;
		}): Promise<boolean> => {
			// Per-block side-effects (status advance + bus emissions + logs) are
			// COLLECTED here and flushed ONLY AFTER the window tx commits, so an SSE
			// subscriber never sees an event from a block that later rolled back and
			// indexedBlock never advances past a block that didn't commit.
			type Committed = {
				n: number;
				/** Block timestamp, for `indexedBlockTime`. */
				time: string;
				orderbookChanges: readonly string[];
				chatChanges: readonly { lo: string; hi: string; messageId: number; sender?: string }[];
				applied: number;
				rejected: number;
			};
			const committed: Committed[] = [];
			// The second operator's copy of each chat block, asked for ahead and
			// side by side (v1.21.14 review A, F2; btcFeeBlockConfirm.ts).
			prefetchBlockConfirmations(this.blurt, lo, blocks as never);
			let stop = false; // hole or abort → commit the prefix, then stop the pipeline
			let holeBackoff = false;
			let lastAppliedN = -1;

			await this.db.withTx(async (client) => {
				for (let i = 0; i < blocks.length; i++) {
					// Abort mid-window: break so the tx COMMITS the prefix applied so
					// far (progress is saved), then stop the pipeline below. A throw
					// here would roll the whole window back — also safe, just wasteful
					// — so we prefer the clean commit-prefix.
					if (this.abort.signal.aborted) {
						stop = true;
						break;
					}
					const n = lo + i;
					const block = blocks[i]!;
					if (!block) {
						// Chain said it was irreversible but the node hasn't served it
						// yet — endpoint inconsistency. Commit the prefix (lo..n-1), back
						// off, and stop; the outer loop re-fetches from indexedBlock next
						// tick. Nothing at/after `n` is applied.
						log.warn('block_not_returned', { block: n });
						stop = true;
						holeBackoff = true;
						break;
					}

					// (v1.20.2, E1) report-only: counts, never throws, never blocks.
					this.blockVerify.observe(n, block as unknown as BlockLike);

					let result: Awaited<ReturnType<typeof applyBlock>>;
					try {
						result = await applyBlock(
							client,
							n,
							block,
							this.blurt,
							this.config,
							this.feeVerifiers,
							this.feeAmounts,
							// FX-aware first-order floor converter.  When the FX
							// feed is live (default) this routes through the
							// composite FX source (which itself falls back to a
							// static rate table during an outage).  When the
							// operator has disabled the feed, it degrades to a
							// USD-only identity: USD converts 1:1, any other
							// currency returns null and the order handler rejects the waiver
							// (an amount it cannot value cannot clear the $1 floor — G5).
							(amount: number, fiat: string): number | null => {
								if (this.fxSource) return this.fxSource.fiatToUsd(amount, fiat);
								if (fiat.trim().toUpperCase() === 'USD') {
									return Number.isFinite(amount) ? amount : null;
								}
								return null;
							}
						);
					} catch (err) {
						// (v1.20.0, V3-6) A fee-relevant block two RPC operators do not
						// (yet) confirm: thrown before applyBlock wrote anything, so
						// treat it like a hole — commit the prefix, back off, re-fetch.
						if (err instanceof BlockNotConfirmedError) {
							log.warn('block_not_confirmed', { block: n });
							stop = true;
							holeBackoff = true;
							break;
						}
						throw err;
					}
					committed.push({
						n,
						orderbookChanges: result.orderbookChanges,
						chatChanges: result.chatChanges,
						time: block.timestamp,
						applied: result.applied,
						rejected: result.rejected
					});
					lastAppliedN = n;
				}
				// Advance the persisted cursor ONCE, inside the same tx, so the
				// committed block range and the cursor move atomically. (No block
				// applied — e.g. the first block was a hole — leaves the cursor
				// untouched and the tx a no-op.)
				if (lastAppliedN >= 0) {
					await markApplied(client, lastAppliedN);
				}
			});

			// ── Post-commit (the withTx above COMMITTED the prefix) ──
			// Flush the collected side-effects for every block that actually
			// committed, in order. If withTx had THROWN (e.g. an applyBlock error),
			// execution would have propagated out of applyWindow before reaching
			// here — so nothing below runs for a rolled-back window, and no phantom
			// event or cursor advance escapes.
			for (const c of committed) {
				const t = Date.parse(c.time.endsWith('Z') ? c.time : `${c.time}Z`);
				this.status = {
					...this.status,
					indexedBlock: c.n,
					indexedBlockTime: Number.isFinite(t) ? new Date(t) : null,
					lastError: null
				};
				// Phase E — orderbook-change events on the in-process bus.
				for (const orderId of c.orderbookChanges) {
					orderbookEventBus.emit(orderId);
				}
				// Phase E.5 — same pattern for chat-message events.
				for (const ev of c.chatChanges) {
					chatEventBus.emit(ev);
				}
				// Only log non-trivial blocks to avoid spam; most blocks
				// have zero morphit ops.
				if (c.applied + c.rejected > 0) {
					log.info('block_applied', { block: c.n, applied: c.applied, rejected: c.rejected });
				}
			}

			if (holeBackoff) {
				await sleep(this.config.errorBackoffMs, this.abort.signal);
			}
			return !stop;
		};

		try {
			if (this.config.backfillMode === 'flow') {
				// Out-of-order reorder buffer: keep every healthy endpoint busy and
				// apply the contiguous prefix as it fills, so a slow Tor/i2p RPC no
				// longer head-of-line-blocks the replay. `applyWindow` (the strict
				// in-order, one-tx-per-window apply above) is reused verbatim.
				let flowSeq = 0;
				const governor = makeGovernor({
					maxBufferBytes: this.config.backfillMaxBufferMb * 1024 * 1024,
					memFraction: this.config.backfillMemFraction,
					// Auto-cap so a huge-RAM box still can't be told to buffer >1 GB.
					autoCapBytes: 1024 * 1024 * 1024,
					maxInflight: this.config.backfillConcurrency, // 0 = auto
					autoInflight: Math.max(endpointCount, this.blurt.healthyEndpointCount() * 2),
					pressureFraction: 0.85,
					budget: () => memoryBudgetBytes(),
					rss: () => processRssBytes()
				});
				await flowBackfill<FetchedBlocks[number]>({
					from,
					target: irreversible,
					windowBlocks: BLOCK_FETCH_BATCH,
					fetchRange: (lo, hi, preferFastest) => {
						const nums: number[] = [];
						for (let b = lo; b <= hi; b++) nums.push(b);
						// Near-cursor / hedge → fastest-first (offset 0). Speculative
						// far-ahead → rotate so slow nodes pick up work off the cursor.
						const offset = preferFastest ? 0 : flowSeq++ % endpointCount;
						return this.blurt.getBlocks(nums, offset);
					},
					windowBytes: (blocks) => {
						try {
							return Buffer.byteLength(JSON.stringify(blocks));
						} catch {
							return blocks.length * 2048;
						}
					},
					applyWindow,
					governor,
					now: () => Date.now(),
					setTimer: (ms, cb) => {
						const t = setTimeout(cb, ms);
						if (typeof t.unref === 'function') t.unref();
						return () => clearTimeout(t);
					},
					hedgeFactor: this.config.backfillHedgeFactor,
					fastestLatencyMs: () => this.blurt.fastestLatencyMs(),
					fastBand: Math.max(2, this.blurt.healthyEndpointCount()),
					maxRetriesPerRange: 5,
					backpressurePollMs: 100,
					aborted: () => this.abort.signal.aborted
				});
			} else {
				await consumeInOrderWithPrefetch(concurrency, startNextWindow, applyWindow);
			}
		} catch (err) {
			// A window's fetch rejected — the pool exhausted every endpoint for it.
			// Blocks already applied this tick are committed; stop + back off and the
			// outer loop retries from indexedBlock next tick. No block is skipped.
			log.warn('backfill_window_unavailable', { error: String(err) });
			await sleep(this.config.errorBackoffMs, this.abort.signal);
			return;
		}
	}

	/** RPC trust layer — periodically confirm a quorum of RPC endpoints agree on
	 *  an irreversible block. Runs at most once per CONSISTENCY_INTERVAL_MS.
	 *  Advisory: a `disagreement` verdict means an endpoint served a DIFFERENT
	 *  chain for a block that consensus has already finalised — a node that is
	 *  lying, forked, or badly broken — so it's logged loudly (and surfaced to
	 *  the alert sink) but never halts indexing. `insufficient_responses` /
	 *  `no_endpoints` are unproven, not disproven, so they stay quiet at debug.
	 *  With a single-endpoint pool this simply never fires a false alarm. */
	private async maybeCheckChainConsistency(irreversible: number): Promise<void> {
		const CONSISTENCY_INTERVAL_MS = 5 * 60 * 1000; // 5 min
		const now = Date.now();
		if (now - this.lastConsistencyCheckAt < CONSISTENCY_INTERVAL_MS) return;
		this.lastConsistencyCheckAt = now;
		if (irreversible <= 0) return;
		try {
			// Check a block comfortably inside the irreversible zone.
			const target = Math.max(1, irreversible - 1);
			const verdict = await this.blurt.crossCheckChainConsistency(target, { minAgree: 2 });
			if (verdict.reason === 'disagreement') {
				log.error(
					'chain_consistency_disagreement',
					{
						height: target,
						agreeing: verdict.agreeing,
						contacted: verdict.contacted,
						required: verdict.required
					},
					new Error(
						`RPC endpoints disagree on irreversible block ${target}: ` +
							`only ${verdict.agreeing}/${verdict.contacted} agree — an endpoint may be ` +
							`serving a forged or forked chain`
					)
				);
			} else {
				log.debug('chain_consistency', {
					height: target,
					consistent: verdict.consistent,
					reason: verdict.reason,
					agreeing: verdict.agreeing,
					contacted: verdict.contacted
				});
			}
		} catch (err) {
			// Never let an advisory cross-check disrupt indexing.
			log.warn('chain_consistency_check_failed', {}, err);
		}
	}

	/** Periodic signal-detection pass (self-trade heuristics per
	 *  ADR-0009 §5). Runs at most once per SIGNALS_INTERVAL_MS.
	 *  Failures are logged but swallowed — signal detection is
	 *  advisory and must never halt block processing. */
	/** Starts the hourly Signal A pass in the BACKGROUND: the block loop does
	 *  not wait for it (one pass at a time; the statement is time-capped). */
	/** v1.24.10 (ADR-0055 M1 + M2): the review trust factors and partner
	 *  counts (reputation/reviewTrust.ts), worked out again every
	 *  TRUST_PASS_INTERVAL_MS in the BACKGROUND — display only, so the block
	 *  loop never waits for it. The first pass runs at the first tick. */
	private async maybeRunReviewTrust(): Promise<void> {
		const now = Date.now();
		if (this.reviewTrustInFlight || now - this.lastReviewTrustAt < TRUST_PASS_INTERVAL_MS) return;
		this.lastReviewTrustAt = now;
		this.reviewTrustInFlight = true;
		void recomputeReviewTrust(this.db)
			.then((r) => {
				if (r.reviews > 0)
					log.info('review_trust_worked_out', { reviews: r.reviews, traders: r.traders });
			})
			.catch((err) => log.warn('review_trust_failed', {}, err instanceof Error ? err : undefined))
			.finally(() => {
				this.reviewTrustInFlight = false;
			});
	}
	private lastReviewTrustAt = 0;
	private reviewTrustInFlight = false;

	private async maybeRunSignals(): Promise<void> {
		const SIGNALS_INTERVAL_MS = 60 * 60 * 1000; // 1h
		const now = Date.now();
		if (this.signalsInFlight || now - this.lastSignalsAt < SIGNALS_INTERVAL_MS) return;
		this.lastSignalsAt = now;
		this.signalsInFlight = true;
		void this.runSignalsPass().finally(() => {
			this.signalsInFlight = false;
		});
	}

	private signalsInFlight = false;

	private async runSignalsPass(): Promise<void> {
		try {
			const flaggedA = await detectRelatedAccounts(this.db, {
				// This instance's relay creates most of its users' accounts, so
				// a shared creator there is coincidence, not relation (Finding
				// N28). Every REGISTERED operator account is excluded inside the
				// detector too; this covers our relay before it registers.
				excludeCreators: [this.config.relayAccount]
			});
			if (flaggedA > 0) {
				log.info('signal_a_flagged', { new_pairs: flaggedA });
			}
		} catch (err) {
			log.error('signal_a_failed', {}, err);
		}
		// Signals B-E are evaluated per op, on the op's block time, by the
		// feedback and order-complete handlers (signals.ts) — not here on the
		// wall clock, which made the flags depend on when this ran.
	}

	/** Ask the loop to stop at the next safe boundary. */
	stop(): void {
		log.info('stop_requested');
		this.feeSourceHealth?.stop();
		this.abort.abort();
	}

	/** Current status snapshot — safe to call concurrently with
	 *  run(). Returned object is immutable. */
	/** (v1.20.2, E1) The report-only block verification counts. */
	blockVerifyStats(): BlockVerifyStats {
		return this.blockVerify.stats();
	}

	getStatus(): PollerStatus {
		return this.status;
	}

	/** Current chain account_creation_fee snapshot. Returns the
	 *  fallback value if no successful poll has completed yet
	 *  (indicated by fromChain=false on the returned snapshot).
	 *  Safe to call concurrently with run(); does no I/O. */
	getCurrentFeeSnapshot() {
		return this.witnessFeePoller.getCurrentFee();
	}

	/** Current operator-account balance scanner state — a
	 *  snapshot of (account → {below, lastObservedBlurt}). Used
	 *  by /v1/health to surface which monitored accounts are
	 *  currently below threshold without waiting for the next
	 *  alert. Safe to call concurrently with run(); does no I/O. */
	getOperatorBalanceState() {
		return this.operatorBalanceScanner.getCurrentState();
	}

	/** (v1.20.0, V3-3) The CURRENT fee verifiers and amounts, for the
	 *  "check my payment now" route (api/feeCheck.ts). No I/O. */
	feeCheckCurrent(): {
		verifiers: { btc?: FeeVerifier; xmr?: FeeVerifier };
		amounts: { btcSatoshis?: number; xmrPiconero?: bigint };
	} {
		return { verifiers: this.feeVerifiers, amounts: this.feeAmounts };
	}

	/** the treasury addresses this instance ADVERTISES on
	 *  /v1/instance: the ones the fee verifiers check (chain-pinned release
	 *  op > operator env > baked canonical default, treasurySource.ts),
	 *  re-synced every loop by refreshFeeVerifiersFromTreasury(), so a
	 *  chain-pin rotation is followed within one poll cycle. null = this
	 *  instance does not take that method now: disabled here, or (a
	 *  zero-clearnet node) none of its onion explorers is answering.
	 *  Safe to call concurrently with run(); does no I/O. */
	currentTreasuryAddresses(): { btc: string | null; xmr: string | null } {
		const v = this.verifierTreasuryAddresses();
		const h = this.feeSourceHealth;
		// A zero-clearnet node verifies only through onion explorers: it
		// offers a method only while one of them answers (feeSourceHealth.ts).
		if (h === null) return v;
		return {
			btc: v.btc !== null && h.healthyCount('btc') > 0 ? v.btc : null,
			xmr: v.xmr !== null && h.healthyCount('xmr') > 0 ? v.xmr : null
		};
	}

	/** The addresses the verifiers check, whether or not the method is
	 *  advertised right now — the federation probe's reference for a peer's
	 *  advertised treasury. No I/O. */
	verifierTreasuryAddresses(): { btc: string | null; xmr: string | null } {
		return {
			btc: this.feeVerifierAddresses.btc ?? null,
			xmr: this.feeVerifierAddresses.xmr ?? null
		};
	}
}
