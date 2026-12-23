/**
 * Morphit relay — main entrypoint.
 *
 * Loads config, wires the Hono app with all middleware, starts the
 * HTTP server, and handles graceful shutdown on SIGTERM / SIGINT.
 *
 * Design note: we deliberately don't import anything from blurt-client
 * here. The relay can run `/v1/health` without the Blurt client being
 * fully wired — useful for smoke-testing deployment before loading
 * the active key.
 */

import { serve } from '@hono/node-server';
import { Hono } from 'hono';

import { loadConfig, isValidVapidPublicKey, isValidVapidSubject, hiddenRouterPolicy, DEFAULT_RELAY_DATA_DIR, type Config, type UnlockedConfig } from './config/index.ts';
import { loadOperatorConfig } from '@morphit/operator-config';
import { unlockActiveKey } from './config/unlock.ts';
import { installDrainGuard, withBootTimeout } from './lib/processGuard.ts';
import { onUnhandledRejection } from './lib/unhandledRejection.ts';
import { BlurtClient } from './blurt/client.ts';
import { startRpcDirectorySync } from './blurt/rpcDirectorySync.ts';
import { prepareSignupStateDir } from './policy/signupState.ts';
import { checkClockDrift } from './clock/driftCheck.ts';
import { createDatabase } from './db/pool.ts';
import { RelayQueueDrainer } from './queue/drainer.ts';
import { HealthService } from './api/health.ts';
import { registerAvailabilityRoutes } from './api/availability.ts';
import { CreateEndpoint } from './api/create.ts';
import { InviteEndpoint } from './api/invite.ts';
import { GlobalDailyCeiling } from './policy/globalDailyCeiling.ts';
import { InviteTokenService } from './policy/inviteToken.ts';
import { AltchaService } from './policy/altcha.ts';
import { KillSwitch } from './policy/killSwitch.ts';
import { SequentialDetector } from './policy/sequentialDetector.ts';
import { configureTrustedProxies, DEFAULT_TRUSTED_PROXY_CIDRS } from './middleware/ip.ts';
import { Limiter } from './middleware/ratelimit.ts';
import { PushSubscriptionStore } from './policy/pushSubscriptions.ts';
import { PushSender } from './policy/pushSender.ts';
import { PushQueueJanitor } from './policy/pushQueueJanitor.ts';
import { PushEndpoints } from './api/push.ts';
import { BLURT_NOTE_AMOUNT, notifyConfigFromEnv, offeredChannels } from './notify/config.ts';
import { keepOpening, openOfflineNotify } from './notify/opening.ts';
import { NotifySigVerifier } from './notify/sig.ts';
import { OfflineNotifyWorker, Presence } from './notify/worker.ts';
import { notifyLimits, OfflineNotifyEndpoints } from './notify/api.ts';
import { corsAllowlist } from './middleware/cors.ts';
import { enforceOriginAllowlist } from './middleware/origin_enforcement.ts';
import { requireJsonContentType } from './middleware/content_type.ts';
import { maxBodyBytes, securityHeaders } from './middleware/security.ts';
import { accessLog } from './middleware/access_log.ts';
import { logger } from '$log';
import { suppressDblurtConsoleNoise } from '@morphit/rpc-pool';
import { PrivateKey } from '@beblurt/dblurt';
import { ActiveKeyGuard } from './policy/activeKeyGuard.ts';
import { installHiddenServiceDispatcher, routerInstallPolicy } from '@morphit/hidden-transport/router';

// Scoped loggers per phase so operators can filter journalctl by
// module rather than grepping free-form prefixes.
const bootLog = logger('relay-boot');
const cfgLog = logger('relay-config');
const httpLog = logger('relay-http');
const shutdownLog = logger('relay-shutdown');
const procLog = logger('relay-process');

/** v1.20.1 — see lib/processGuard.ts: an unrequested exit is a failure. */
const drainGuard = installDrainGuard((note) => procLog.error('event_loop_drained', { note }));

async function main(): Promise<void> {
	// Drop @beblurt/dblurt's redundant internal failover chatter — our
	// EndpointPool handles failover and /v1/health -> rpc_endpoints is
	// the real signal. Installed first so boot-time noise is filtered.
	suppressDblurtConsoleNoise();

	const started = process.hrtime.bigint();
	bootLog.info('starting');

	// Operator config file (optional). Reads morphit.config.env
	// if present, projecting whitelisted keys into process.env.
	// OS-set env vars always win.
	loadOperatorConfig({
		searchPaths: [process.cwd(), `${import.meta.dirname}/../../..`]
	});

	let lockedCfg: Config;
	try {
		lockedCfg = loadConfig();
	} catch (err) {
		// Config failures are fatal — don't keep running with a broken
		// configuration.
		cfgLog.error('load_failed', {}, err);
		process.exit(1);
	}

	// `--check-config`: validate operator-config + the full
	// relay config schema (including that the active-key file exists
	// and is shaped correctly), then exit. Runs BEFORE unlockActiveKey
	// so it NEVER prompts for a passphrase — safe for `morphit-ops
	// doctor` to call non-interactively. We report whether the key is
	// an encrypted envelope without decrypting it. The shipped unit
	// (ops/systemd/morphit-relay.service, also what Ansible installs)
	// unlocks it with LoadCredentialEncrypted=: systemd decrypts the
	// sealed credential at every start and the relay reads it from
	// MORPHIT_RELAY_ACTIVE_KEY_PASSPHRASE_FILE (config/unlock.ts) — no
	// prompt; a missing credential file fails the unit's start.
	if (process.argv.includes('--check-config')) {
		const encrypted = lockedCfg.relayActiveKeyEnvelope !== undefined;
		// eslint-disable-next-line no-console
		console.log(
			`[check-config] relay config OK (active key: ${
				encrypted
					? 'encrypted — the morphit-relay service unlocks it at every start from the sealed credential /etc/morphit/relay_passphrase.cred (no prompt; without that file the service does not start)'
					: 'plaintext'
			})`
		);
		process.exit(0);
	}

	// ADR-0010 §4: if the key file was an encrypted envelope, prompt
	// for the passphrase on stdin. Plaintext-WIF files (legacy /
	// dev convenience) skip this step. Either way we get a Config
	// with relayActiveKeyWif populated.
	let cfg: UnlockedConfig;
	try {
		cfg = await unlockActiveKey(lockedCfg);
	} catch (err) {
		cfgLog.error('active_key_unlock_failed', {}, err);
		process.exit(1);
	}
	if (cfg.relayActiveKeyWif === undefined) {
		// unlockActiveKey should have thrown rather than reach here,
		// but the type system can't prove that — guard explicitly.
		cfgLog.error('active_key_missing_after_unlock');
		process.exit(1);
	}

	cfgLog.info('loaded', {
		relay_account: cfg.relayAccount,
		listen_host: cfg.listenHost,
		listen_port: cfg.listenPort,
		public_origin: cfg.publicOrigin,
		rpc_endpoints: cfg.blurtRpcEndpoints.length,
		hidden_rpc_endpoints: cfg.hiddenRpcEndpoints.length,
		hidden_only: cfg.hiddenOnly,
		allowed_origins: cfg.allowedOrigins.length,
		verbose_health: cfg.verboseHealth
	});

	// ─── Hidden-service routing (v1.18.0, F32) ─────────────────────────
	// Before ANY outbound request. The relay had no router at all: an
	// `.onion`/`.i2p` endpoint in its pool — including every one merged from the
	// on-chain directory below — was dialled as if it were a public name and
	// could never answer, and on a tor-only node the relay reached the chain over
	// clearnet from the box's own address while the indexer beside it did not.
	// The SAME router the indexer installs (one home, in the package), with the
	// same rule: fail-closed on public clearnet when every endpoint is hidden.
	// ALWAYS installed: the on-chain directory merged
	// below adds `.onion`/`.i2p` nodes to a clearnet relay's pool too, and with no
	// router their names went to the system resolver. routerInstallPolicy turns
	// "no hidden endpoint configured" into 'allow' — clearnet unchanged.
	const routerPolicy = routerInstallPolicy(hiddenRouterPolicy(cfg));
	installHiddenServiceDispatcher(cfg.hiddenServiceProxies, routerPolicy);
	cfgLog.info('hidden_dispatcher_installed', {
		tor: cfg.hiddenServiceProxies.torSocks || '(disabled)',
		i2p: cfg.hiddenServiceProxies.i2pHttpProxy || '(disabled)',
		clearnet_policy: routerPolicy,
		note: cfg.hiddenOnly
			? 'HIDDEN-ONLY: public clearnet fail-closed; chain over .onion/.i2p only; Web Push off'
			: 'clearnet unchanged; .onion→Tor, .i2p→i2pd'
	});

	// Configure trusted-proxy IPs / CIDRs that may set
	// X-Forwarded-For for this relay.  MUST happen before any
	// request handler runs.  Unset/empty → the code default,
	// loopback + 172.16.0.0/12 (Docker's default bridge pool, same as
	// the indexer); set → it REPLACES the CIDR default (loopback stays).
	// See OPERATIONS.md §32 for guidance.
	{
		const specs = (cfg.trustedProxyIps ?? '')
			.split(',')
			.map((s) => s.trim())
			.filter((s) => s.length > 0);
		const result = configureTrustedProxies(specs);
		cfgLog.info('trusted_proxies_configured', {
			source: specs.length > 0 ? 'MORPHIT_RELAY_TRUSTED_PROXY_IPS' : 'default',
			cidrs: specs.length > 0 ? specs : DEFAULT_TRUSTED_PROXY_CIDRS,
			exact_count: result.exactCount,
			cidr_count: result.cidrCount,
			rejected: result.rejected
		});
		if (result.rejected.length > 0) {
			cfgLog.warn('trusted_proxies_some_rejected', {
				rejected: result.rejected,
				note: 'check MORPHIT_RELAY_TRUSTED_PROXY_IPS for typos'
			});
		}
	}

	const blurt = new BlurtClient(
		[...cfg.blurtRpcEndpoints, ...cfg.hiddenRpcEndpoints],
		cfg.accountCreationFeeBlurt
	);

	// Task #7 — local-vs-chain clock drift sanity check.  We
	// don't need atomic-clock precision; the chain provides
	// authoritative time via head_block_time.  But the local
	// clock matters for Postgres timestamps, rate-limit UTC-day
	// bucketing, and ops monitoring.  Fail loud at boot rather
	// than have weird symptoms later.
	try {
		const dgp = await withBootTimeout(
			blurt.getDynamicGlobalProperties(),
			30_000,
			'the chain (clock check)'
		);
		const localMs = Date.now();
		const chainMs = new Date(dgp.time + 'Z').getTime();
		const drift = checkClockDrift(localMs, chainMs);
		if (drift.severity === 'fatal') {
			cfgLog.error('clock_drift_fatal', {
				drift_ms: drift.driftMs,
				local_ms: drift.localMs,
				chain_ms: drift.chainMs
			});
			console.error(drift.message);
			process.exit(1);
		}
		if (drift.severity === 'warn') {
			cfgLog.warn('clock_drift_warning', {
				drift_ms: drift.driftMs
			});
			console.warn(drift.message);
		} else {
			cfgLog.info('clock_drift_ok', { drift_ms: drift.driftMs });
		}
	} catch (err) {
		// Don't fail boot on RPC-reachability problems — the relay
		// has separate handling for that (rotates endpoints, retries).
		// Just note we couldn't check.
		cfgLog.warn(
			'clock_drift_check_skipped',
			{},
			err instanceof Error ? err : new Error(String(err))
		);
	}

	const db = createDatabase(cfg);

	// ─── Keep the relay's pool in step with the on-chain RPC directory ───
	// The indexer has always re-hydrated this on boot and merged new directory
	// nodes live; the relay read it once at boot (v1.20.0, D12), so a node
	// @morphit published later reached the relay only at its next restart. The
	// relay is the component that BROADCASTS, so during a clearnet outage it is
	// the one that most needs the hidden-service nodes. Re-read every ten
	// minutes; best-effort (a split deployment has no table — the configured
	// endpoints stay, never a boot failure).
	const rpcDirSync = startRpcDirectorySync(db, blurt, (added) => {
		bootLog.info('rpc_directory_merged', {
			added: added.length,
			total: blurt.endpointSnapshot().length
		});
	});
	await rpcDirSync.first;

	// ─── The relay's key, checked against the chain (policy/activeKeyGuard) ──
	// A key that is not on the account's active authority cannot sign anything
	// the relay sends. The relay then refuses to sign (signups refused, payments
	// held) and logs one plain line with the fix — it does not exit, because the
	// unit restarts it for ever and an exit would be a silent crash loop. An
	// unanswered check refuses nothing.
	let relayPublicKey: string | null = null;
	try {
		relayPublicKey = PrivateKey.fromString(cfg.relayActiveKeyWif).createPublic('BLT').toString();
	} catch {
		relayPublicKey = null; // the guard reports it and refuses to sign
	}
	const activeKeyGuard = new ActiveKeyGuard({
		account: cfg.relayAccount,
		publicKey: relayPublicKey,
		lookup: (name) => blurt.activeAuthorityAgreed(name),
		log: logger('relay-key')
	});
	// Not awaited (review, 2026-10-29): the first check could hold the relay's
	// start — and its health, name checks and Web Push — for up to 30 s while
	// the chain answered slowly, yet until it is done the state is `unchecked`,
	// which refuses nothing. It runs in the background and logs its own result.
	void activeKeyGuard.start().catch((err: unknown) => {
		bootLog.warn('active_key_check_failed', {
			note: `${err instanceof Error ? err.message : String(err)}; signing goes on and the key is checked again in the background`
		});
	});

	// ─── Signup-state directory: persisted ceiling + kill-switch file (D3) ──
	// Both protections need a writable directory. Create it and PROVE it is
	// writable, then say plainly which protections are active.
	let ceilingPersistPath = cfg.signupCeilingPersistPath;
	if (cfg.dataDir !== null) {
		const st = prepareSignupStateDir(cfg.dataDir);
		if (st.writable) {
			bootLog.info('signup_state_dir_ready', {
				data_dir: st.dir,
				ceiling_persisted_at: ceilingPersistPath ?? '(in memory only)',
				kill_switch_file: `${st.dir}/SIGNUPS_DISABLED`
			});
		} else {
			bootLog.warn('signup_state_dir_not_writable', {
				data_dir: st.dir,
				error: st.error,
				effect:
					'The daily signup ceiling is kept in memory only (a relay restart resets it), and a SIGNUPS_DISABLED file in this directory may not be seen, until the relay can write here.',
				fix:
					st.dir === DEFAULT_RELAY_DATA_DIR
						? 'On this server: sudo morphit-ops upgrade (it sets up the relay state directory), or sudo systemctl restart morphit-relay (systemd creates it)'
						: `On this server: the relay runs as the user morphit-relay, so it must be able to enter every folder on the path to ${st.dir} (check each with ls -ld) and write in it — or remove MORPHIT_RELAY_DATA_DIR to use ${DEFAULT_RELAY_DATA_DIR}`
			});
			// Only drop persistence when the file would live in the dir we just
			// failed to write; an explicit path elsewhere is still tried.
			if (ceilingPersistPath !== null && ceilingPersistPath.startsWith(`${st.dir.replace(/\/+$/, '')}/`)) {
				ceilingPersistPath = null;
			}
		}
	}
	const availLimiter = new Limiter(cfg.availabilityRatePerMin, 60_000);
	const createLimiter = new Limiter(cfg.createRatePerHour, 60 * 60_000);
	// ADR-0010 §4 long-window companion to createLimiter. 24h bucket.
	const dailyCreateLimiter = new Limiter(cfg.createRatePerDay, 24 * 60 * 60_000);
	// Signup-drain prevention services. Each is constructed
	// once and shared between the invite and create endpoints.
	// Per-IP invite-issuance limiter: tighter than the create
	// limiter because a single completed signup typically
	// consumes one invite (or one + a retry), so "many invites,
	// no creates" is an attacker signature.
	const inviteLimiter = new Limiter(10, 60 * 60_000); // 10/hour
	const globalCeiling = new GlobalDailyCeiling(
		cfg.signupDailyCeiling,
		undefined,
		ceilingPersistPath
	);
	const inviteTokens = new InviteTokenService({
		secret: cfg.inviteHmacSecret ? Buffer.from(cfg.inviteHmacSecret, 'utf8') : null
	});
	const altcha = new AltchaService({
		secret: cfg.altchaHmacSecret ? Buffer.from(cfg.altchaHmacSecret, 'utf8') : null,
		maxnumber: cfg.altchaMaxnumber
	});
	// Kill-switch: file-based runtime override of signupEnabled.
	// When dataDir is null, the switch is permanently inactive
	// (operator disabled the feature).  When set, the switch
	// polls the sentinel file every 1s and the signup endpoints
	// check the cached flag on every request.
	const killSwitch = cfg.dataDir !== null ? new KillSwitch(cfg.dataDir) : null;
	if (killSwitch !== null) {
		bootLog.info('kill_switch_armed', { path: killSwitch.getPath() });
	}
	const healthService = new HealthService(cfg, blurt, started);
	// Wire the signup context into health so the operator block of
	// /v1/health (local callers with X-Morphit-Local-Health: 1) carries
	// signup_stats (used by the indexer-side operator-balance scanner
	// to detect anomalous volume when LOW_BALANCE fires).
	healthService.setSignupContext({
		ceiling: globalCeiling,
		signupEnabled: cfg.signupEnabled
	});

	const inviteEndpoint = new InviteEndpoint(
		cfg.signupEnabled,
		globalCeiling,
		inviteLimiter,
		cfg.altchaTriggerCount,
		altcha,
		inviteTokens,
		killSwitch,
		activeKeyGuard
	);
	// Layer 8 detector — Null when the operator has explicitly
	// disabled it via env var.  See policy/sequentialDetector.ts.
	const sequentialDetector = cfg.sequentialDetectorEnabled
		? new SequentialDetector({
				windowMs: cfg.sequentialWindowMs,
				thresholdCount: cfg.sequentialThreshold,
				minPrefixLen: cfg.sequentialMinPrefix
			})
		: null;
	const createEndpoint = new CreateEndpoint(
		cfg,
		blurt,
		createLimiter,
		dailyCreateLimiter,
		cfg.createSpacingMinutes,
		healthService,
		cfg.signupEnabled,
		globalCeiling,
		inviteTokens,
		killSwitch,
		cfg.highValueNamePolicy,
		cfg.highValueShortNameThreshold,
		sequentialDetector,
		activeKeyGuard
	);
	const queueDrainer = new RelayQueueDrainer(cfg, db, blurt, activeKeyGuard);
	healthService.setActiveKeyStatusProvider(() => activeKeyGuard.status());
	healthService.setQueueStatsProvider(() => queueDrainer.queueStats());

	// ── Web Push ───────────────────────────────
	// Subscriptions store is always created (used by the endpoints
	// even when push is disabled — the GET key-helper returns a
	// clean 503 push_disabled, but the endpoint code path
	// references the store).  Sender is only constructed when
	// pushEnabled (it calls webpush.setVapidDetails which throws
	// on undefined keys).
	// a set-but-malformed VAPID public key (wrong length, a stray
	// trailing newline, or the private key pasted in) can't yield working
	// subscriptions, so config treats push as disabled. Tell the operator
	// clearly rather than letting every user hit a cryptic "subscribe
	// failed" in their browser.
	if (cfg.hiddenOnly && cfg.vapidPublicKey && cfg.vapidPrivateKey && cfg.vapidSubject) {
		// Checked first: the keys may be perfectly valid, and the hints below
		// would then blame them.
		cfgLog.warn('push_disabled_hidden_only', {
			hint: 'This relay is hidden-only (every chain endpoint is .onion/.i2p), so Web Push is off: a browser push service is a public clearnet host, and delivering to it would contact the open internet from this box. Chat, orders and in-app notifications are unaffected.'
		});
	} else if (
		cfg.vapidPublicKey &&
		cfg.vapidPrivateKey &&
		cfg.vapidSubject &&
		!cfg.pushEnabled
	) {
		const badSubject = !isValidVapidSubject(cfg.vapidSubject);
		const badKey = !isValidVapidPublicKey(cfg.vapidPublicKey);
		cfgLog.warn('push_disabled_invalid_vapid', {
			hint:
				badSubject && !badKey
					? `MORPHIT_RELAY_VAPID_SUBJECT is set to ${JSON.stringify(cfg.vapidSubject)} but is not a usable VAPID subject (needs mailto:<address> or https://<host>; a domain-less "https://", which a tor-only node produces, does not count). Push is DISABLED until corrected — this is expected and harmless on a tor-only node, where browser push (clearnet-only) does not apply.`
					: 'MORPHIT_RELAY_VAPID_PUBLIC_KEY is set but is not a valid VAPID public key (must be a base64url-encoded 65-byte uncompressed P-256 point). Push is DISABLED until corrected. Check for a trailing newline/whitespace, or regenerate the pair with: npx web-push generate-vapid-keys'
		});
	}
	const pushSubscriptionStore = new PushSubscriptionStore(db);
	const pushSubscribeLimiter = new Limiter(20, 60 * 60_000); // 20/hour/IP
	// per-IP rate limit on unsubscribe.  Same
	// shape as subscribe; legitimate users never hit it
	// (humans unsubscribe one device at a time), but it
	// shuts down the DB-leak-DoS class.
	const pushUnsubscribeLimiter = new Limiter(20, 60 * 60_000); // 20/hour/IP
	const pushEndpoints = new PushEndpoints(
		cfg.pushEnabled,
		cfg.vapidPublicKey,
		pushSubscribeLimiter,
		pushUnsubscribeLimiter,
		pushSubscriptionStore,
		blurt,
		cfg.pushRequireSigned,
		// unsubscribe signature requirement
		// follows the same toggle as subscribe.  Operators
		// who require signed subscribe also require signed
		// unsubscribe; permissive-mode operators get the
		// signature verified opportunistically.
		cfg.pushRequireSigned,
		cfg.pushExtraHosts ?? [],
		// v1.18.0 — say WHY push is off when it is off on purpose, so the
		// browser can tell its user the truth rather than "not enabled yet".
		cfg.hiddenOnly ? 'hidden_only' : null
	);
	const pushSender = cfg.pushEnabled
		? new PushSender(cfg, db, pushSubscriptionStore)
		: null;
	if (pushSender) {
		bootLog.info('push_enabled', {
			poll_interval_ms: cfg.pushPollIntervalMs,
			batch_size: cfg.pushBatchSize,
			max_age_seconds: cfg.pushMaxAgeSeconds
		});
	} else if (!cfg.hiddenOnly) {
		// A hidden-only relay has already said why push is off (above), and its
		// keys may be perfectly valid — "no VAPID keys" would be false there.
		bootLog.info('push_disabled_no_vapid_keys', {});
	}
	// v1.18.0 — with no sender, nothing retires or prunes push_pending, and
	// the indexer keeps queueing for every account that subscribed while push
	// worked. The janitor applies the sender's own age and retention rules so
	// the table stays bounded. See pushQueueJanitor.ts.
	const pushJanitor = pushSender
		? null
		: new PushQueueJanitor(
				db,
				cfg.pushMaxAgeSeconds,
				(r) => {
					if (r.retired > 0 || r.pruned > 0) {
						bootLog.info('push_queue_janitor', { retired: r.retired, pruned: r.pruned });
					}
				},
				(err) => bootLog.error('push_queue_janitor_failed', {}, err as Error)
			);

	// Settings → Offline Notifications (notify/). Off unless the operator set
	// up at least one channel (/etc/morphit/relay-notify.env, `sudo morphit-ops
	// offline-notify`). The users' addresses are sealed under a key in the
	// relay's own state directory, never in the database (notify/vault.ts).
	// The store also opens when no channel is offered but addresses are still
	// saved: users can then still see and delete them, and the worker still
	// purges what has run its course.
	// v1.24.12: Blurt notes are 0.001 BLURT transfers from the relay's account
	// with the note as memo (notify/channels/blurt.ts), signed with its active
	// key — never while the key guard or the kill switch says not to sign.
	const relayActiveWif = cfg.relayActiveKeyWif;
	const notifyCfg = await notifyConfigFromEnv(
		process.env,
		{
			torSocks: cfg.hiddenServiceProxies.torSocks,
			hiddenOnly: cfg.hiddenOnly
		},
		{
			from: cfg.relayAccount,
			send: async (to, memo) => {
				if (activeKeyGuard.signingRefused() || killSwitch?.isActive() === true)
					throw new Error('signing is paused');
				await blurt.broadcastTransfer({
					from: cfg.relayAccount,
					fromActiveWif: relayActiveWif,
					to,
					amountBlurt: BLURT_NOTE_AMOUNT,
					memo
				});
			}
		}
	);
	// The store may not open yet (the indexer's migration that makes its
	// tables has not run, the database does not answer…): it is tried again
	// until it opens, and offline notices then come on by themselves.
	const notifyPresence = new Presence();
	let notifyWorker: OfflineNotifyWorker | null = null;
	let relayStarted = false;
	const notifyEndpoints = new OfflineNotifyEndpoints(
		notifyCfg,
		null,
		// The posting key as two RPC operators agree it is: one node must not
		// be able to name a key of its own choosing for someone else's account.
		new NotifySigVerifier({ postingKeyAgreed: (n) => blurt.postingKeyAgreed(n) }, notifyCfg.audience),
		notifyPresence,
		// Per IP (failed requests that cost something), the shared budget for
		// IPs that used theirs up, and per account (see notify/api.ts).
		notifyLimits()
	);
	let notifyOpen = false;
	const notifyOpening = keepOpening(
		() => openOfflineNotify(db, cfg.dataDir, notifyCfg, bootLog),
		(store) => {
			notifyOpen = true;
			notifyEndpoints.useStore(store);
			notifyWorker = new OfflineNotifyWorker(notifyCfg, store, notifyPresence);
			if (relayStarted) notifyWorker.start();
		},
		bootLog
	);
	await notifyOpening.first;
	bootLog.info('offline_notify', {
		channels: notifyOpen ? offeredChannels(notifyCfg) : [],
		off: notifyCfg.off,
		link_origin: notifyCfg.linkOrigin ?? '(none: set MORPHIT_INSTANCE_ORIGIN or the .onion address)'
	});

	// Start the background BLURT-balance poll. We don't wait for it
	// to succeed — the relay should come up even if the chain is
	// temporarily unreachable, with `/v1/health` reporting stale=true
	// until the first poll lands.
	healthService.startPolling().catch((err) => {
		bootLog.error('health_poll_init_failed', {}, err);
	});

	// Start the queue drainer — runs continuously in the background,
	// broadcasting queued welcome bonuses / dust refills / loyalty
	// BP grants as they arrive from the indexer.
	queueDrainer.start();

	// Start the push-sender worker — drains push_pending into
	// per-device Web Push deliveries.  Only when VAPID is set.
	if (pushSender) pushSender.start();
	else pushJanitor?.start();
	relayStarted = true;
	(notifyWorker as OfflineNotifyWorker | null)?.start();

	// Stored push data the relay will never use, removed at every boot (this is
	// also how installed relays get it on upgrade). A hidden-only relay never
	// sends push, so it keeps no account ↔ device mapping at all; any other
	// relay drops subscriptions whose endpoint is outside the push endpoint
	// policy (taken before the policy existed). Best effort, logged by count.
	void (async () => {
		try {
			if (cfg.hiddenOnly) {
				const r = await pushSubscriptionStore.deleteAll();
				if (r.subscriptions > 0 || r.pending > 0) {
					bootLog.info('push_data_removed_hidden_only', r);
				}
			} else {
				const n = await pushSubscriptionStore.pruneEndpointsOutsidePolicy(cfg.pushExtraHosts ?? []);
				if (n > 0) bootLog.info('push_subscriptions_outside_policy_removed', { count: n });
			}
		} catch (err) {
			bootLog.error('push_subscription_sweep_failed', {}, err as Error);
		}
	})();

	const app = new Hono();

	// Middleware order matches the Go-version rationale:
	//   body-size cap → reject abuse before routing
	//   security headers → defence-in-depth
	//   CORS → only configured origins get headers
	//   content-type → force preflight on POSTs so CORS has a say
	// accessLog runs FIRST so every request — including
	// rejected-by-middleware requests — gets a single
	// grep-friendly log line.  This is the operator's primary
	// triage tool when a beta tester reports "the site doesn't
	// work."
	app.use('*', accessLog());
	app.use('*', maxBodyBytes(cfg.maxRequestBodyBytes));
	app.use('*', securityHeaders());
	app.use('*', corsAllowlist(cfg.allowedOrigins));
	app.use('*', requireJsonContentType());

	// Server-side origin enforcement on signup endpoints.
	// The CORS middleware above is browser-side only — a curl or
	// non-browser client ignores CORS and can POST here. This
	// middleware rejects with 403 server-side if the Origin
	// header is missing or not in the allowlist. Scoped to the
	// two signup endpoints because:
	//   - /v1/account/create spends relay BLURT directly
	//   - /v1/account/invite is the precursor; gating it stops
	//     foreign frontends from even starting the two-step flow
	//   - Availability + health are read-only / non-billing,
	//     and operators may want to call availability from curl
	//     when debugging, so we keep those endpoints permissive
	app.use('/v1/account/create', enforceOriginAllowlist(cfg.allowedOrigins));
	app.use('/v1/account/invite', enforceOriginAllowlist(cfg.allowedOrigins));

	// Mount routes.
	healthService.register(app);
	registerAvailabilityRoutes(app, blurt, availLimiter, {
		policy: cfg.highValueNamePolicy,
		shortNameThreshold: cfg.highValueShortNameThreshold
	});
	inviteEndpoint.register(app);
	createEndpoint.register(app);
	pushEndpoints.register(app);
	notifyEndpoints.register(app);

	// Catch-all 404 returning a tight JSON body — never an HTML error page.
	app.notFound((c) => c.json({ status: 'not_found' }, 404));
	app.onError((err, c) => {
		// Never leak stack traces over the wire. Log internally.
		httpLog.error('unhandled', {}, err);
		return c.json({ status: 'error', code: 'internal' }, 500);
	});

	const server = serve(
		{
			fetch: app.fetch,
			hostname: cfg.listenHost,
			port: cfg.listenPort
		},
		(info) => {
			bootLog.info('listening', {
				host: info.address,
				port: info.port
			});
		}
	);

	// Graceful shutdown. systemd sends SIGTERM; Ctrl-C sends SIGINT.
	const shutdown = (sig: NodeJS.Signals): void => {
		drainGuard.shuttingDown();
		shutdownLog.info('draining', { signal: sig });
		availLimiter.close();
		createLimiter.close();
		dailyCreateLimiter.close();
		inviteLimiter.close();
		inviteTokens.close();
		altcha.close();
		healthService.close();
		rpcDirSync.stop();
		activeKeyGuard.stop();
		notifyOpening.stop();
		(notifyWorker as OfflineNotifyWorker | null)?.stop();
		// Stop the queue drainer (awaits in-flight broadcasts).
		// We don't await here because the callback pattern of
		// server.close expects a sync handler; instead we let the
		// drainer's in-flight work complete during the server's
		// shutdown window.
		queueDrainer.stop().catch((err) => {
			shutdownLog.error('drainer_stop_error', {}, err);
		});
		server.close(() => {
			db.close().catch((err) => {
				shutdownLog.error('db_close_error', {}, err);
			});
			shutdownLog.info('goodbye');
			process.exit(0);
		});
		// Hard timeout: if active requests don't finish in 20s, abort.
		// The process-level timer prevents a hung request from blocking
		// systemd's restart cycle.
		setTimeout(() => {
			shutdownLog.warn('timeout_force_exit');
			process.exit(1);
		}, 20_000).unref();
	};
	process.on('SIGTERM', shutdown);
	process.on('SIGINT', shutdown);

	// Log uncaught exceptions but don't swallow them — Node's default
	// behaviour is to crash, which is exactly what we want. systemd
	// restarts the service and we get a clean state.
	process.on('uncaughtException', (err) => {
		procLog.error('uncaught_exception', {}, err);
		process.exit(1);
	});
	// An abandoned node request that ends (aborted / connection failed) is
	// logged, not a reason to stop the relay; anything else still is
	// (lib/unhandledRejection.ts, 2026-10-08).
	process.on('unhandledRejection', (reason) => {
		onUnhandledRejection(reason, {
			warn: (e, ctx, err) => procLog.warn(e, ctx, err),
			error: (e, ctx, err) => procLog.error(e, ctx, err),
			exit: (code) => process.exit(code)
		});
	});
}

main().catch((err) => {
	bootLog.error('fatal', {}, err);
	process.exit(1);
});
