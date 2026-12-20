#!/usr/bin/env -S npx tsx
/**
 * Morphit ops CLI — entry point.
 *
 * Usage:
 *   morphit-ops <subcommand> [flags]
 *
 * Subcommands:
 *   init [--check-only] [--out=PATH]    First-time setup wizard (run on a fresh install)
 *   edit [--out=PATH]                   Re-prompt origin, alt-network addresses, SEO, listing fee, operator tag, or RPC endpoints
 *   edit-active-key [--wipe-prior | --keep-backup]
 *                                       Rotate the relay account ACTIVE key.  Interactive by default;
 *                                       --wipe-prior overwrites prior keystore with random bytes + zeros
 *                                       and unlinks (no .bak created — use for compromised/wrong-key
 *                                       recovery).  --keep-backup forces the safe path even for a
 *                                       compromised-key scenario.
 *   import-altnet-key --network=tor|lokinet|i2p --in=PATH
 *                                       Encrypt an alt-network service key with the relay passphrase
 *   export-altnet-key --network=tor|lokinet|i2p [--out=PATH]
 *                                       Decrypt an alt-network service key (passphrase prompted)
 *   register                            Publish operator registration on-chain (run after init)
 *   show-key                            Show the PUBLIC key your saved active key derives to (verify
 *                                       the right key is installed; never prints the private key)
 *   payment-method [add|remove|list]    Manage instance-specific payment-method additions (ADR-0021;
 *                                       no subcommand opens an interactive list/add/remove menu)
 *   upgrade [--check-only] [--yes] [--json]
 *                                       Check for and apply a newer Morphit release
 *   status                              Operator dashboard at a glance
 *   drain-queue [--age=DUR]             List pending relay transfers
 *   signups [--since=DUR]               Recent signups via this relay
 *   abuse [--since=DUR]                 Recent abuse alerts (24h default)
 *   failed-broadcasts [--since=DUR]     Relay broadcasts that errored
 *   loyalty [--since=DUR]               Loyalty milestones triggered
 *   attestations                        Pending fee-attestation queue
 *   treasury btc [--addresses]          BTC treasury: per-order fee addresses + wallet gap limit (read-only)
 *   flags [--type=reciprocity|related|pile_on|concentration] [--since=DUR|all]
 *                                       Moderation flags raised (7d default)
 *
 * Sally-operator finding So-2: pre-fix this JSDoc was
 * partial — listed only 8 of 14 subcommands.  Operators reading
 * the source to confirm the help is canonical found a drift
 * between source-level docs and the runtime printHelp() output.
 * Now identical to printHelp; both are the source-of-truth.
 *
 * Global flags:
 *   --json          Emit JSON instead of human-formatted output
 *   --no-color      Disable ANSI color even on a TTY
 *   --help, -h      Show this help and exit
 *   --version, -v   Show version and exit
 *
 * Environment:
 *   MORPHIT_OPS_DATABASE_URL    (or MORPHIT_INDEXER_DATABASE_URL,
 *                                or DATABASE_URL) — required.
 *   MORPHIT_OPS_RELAY_ACCOUNT   default: MORPHIT_RELAY_ACCOUNT from morphit.env
 *                                (no fallback: status/signups say it is not set)
 *   MORPHIT_OPS_FEES_ACCOUNT    default: morphit-fees
 *   MORPHIT_OPS_THRESHOLD_*     threshold tunables (see config.ts)
 */

import { loadConfig, readColorMode } from './config.ts';
import { createDatabase } from './db.ts';
import { loadInstanceEnv } from './lib/instanceEnv.ts';
import { defaultRepoRoot } from './lib/repoRoot.ts';
import {
	initColor,
	initColorMode,
	error as printError,
	info,
	sanitizeForTerm
} from './render/term.ts';
import { runStatus } from './commands/status.ts';
import { runDrainQueue } from './commands/drainQueue.ts';
import { runSignups } from './commands/signups.ts';
import { runAbuse } from './commands/abuse.ts';
import { runFailedBroadcasts } from './commands/failedBroadcasts.ts';
import { runLoyalty } from './commands/loyalty.ts';
import { runAttestations } from './commands/attestations.ts';
import { runTreasury } from './commands/treasury.ts';
import { runFlags } from './commands/flags.ts';
import { runFastForward } from './commands/fastForward.ts';
import { runFastSync } from './commands/fastSync.ts';
import { runBlock, runUnblock } from './commands/block.ts';
import { runModeration } from './commands/moderation.ts';
import { runInit } from './commands/init.ts';
import {
	describeInstallError,
	installRestartCommand,
	currentInstallRestartCommand,
	INSTALL_LOG_PATH
} from './init/assembleInstall.ts';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { runRegister, REGISTER_DECLINED } from './commands/register.ts';
import { isAbortError } from './init/prompt.ts';
import { commandFailed, sudoCommandLine } from './lib/commandFailed.ts';
import { notInstalledMessage } from './lib/notInstalled.ts';
import { runShowKey } from './commands/showKey.ts';
import { runEdit } from './commands/edit.ts';
import { runAltAddress } from './commands/altAddress.ts';
import { runHarden } from './commands/harden.ts';
import { runInstall } from './commands/install.ts';
import { runDoctor } from './commands/doctor.ts';
import { runSsl } from './commands/ssl.ts';
import { runBunkerWeb } from './commands/bunkerweb.ts';
import { runHealth } from './commands/health.ts';
import { runMcp } from './commands/mcp.ts';
import { runMatrix } from './commands/matrix.ts';
import { runOfflineNotify } from './commands/offlineNotify.ts';
import { needsRoot, runMainMenu, runningAsRoot } from './commands/mainMenu.ts';
import { gatherMenuAnnotations } from './lib/menuAnnotations.ts';
import { runEditActiveKey } from './commands/editActiveKey.ts';
import { runUpgrade } from './commands/upgrade.ts';
import { runImportAltnetKey } from './commands/importAltnetKey.ts';
import { runExportAltnetKey } from './commands/exportAltnetKey.ts';
import { runPaymentMethod } from './commands/paymentMethod.ts';
import { runBranding } from './commands/branding.ts';

// ─── Tiny arg parser ─────────────────────────────────────────────

interface ParsedArgs {
	readonly subcommand: string | null;
	readonly flags: Readonly<Record<string, string>>;
	readonly positional: readonly string[];
}

function parseArgs(argv: readonly string[]): ParsedArgs {
	const flags: Record<string, string> = {};
	const positional: string[] = [];
	let i = 0;
	while (i < argv.length) {
		const a = argv[i]!;
		if (a.startsWith('--')) {
			const eqIdx = a.indexOf('=');
			if (eqIdx > 2) {
				const key = a.slice(2, eqIdx);
				const value = a.slice(eqIdx + 1);
				flags[key] = value;
			} else {
				const key = a.slice(2);
				const next = argv[i + 1];
				if (
					next !== undefined &&
					// A value may itself start with one dash ("-5% off", a
					// "-Cash-" name); only another --flag ends it (v1.19.0).
					!next.startsWith('--') &&
					// Don't consume the next arg as a value if it looks
					// like a positional (no = and not after a value-
					// expecting flag).  Heuristic: flags we know take
					// values consume; bare flags don't.
					VALUE_FLAGS.has(key)
				) {
					flags[key] = next;
					i += 2;
					continue;
				}
				flags[key] = 'true';
			}
		} else if (a.startsWith('-') && a.length > 1) {
			// Short flags: -h, -v.  Map to long forms.
			const short = a.slice(1);
			const long = SHORT_FLAGS[short];
			if (long !== undefined) {
				flags[long] = 'true';
			}
		} else {
			positional.push(a);
		}
		i++;
	}
	return {
		subcommand: positional[0] ?? null,
		flags,
		positional: positional.slice(1)
	};
}

/** Long-form names of flags that consume the next arg as their
 *  value.  Bare flags (--json, --help) are not in this set. */
const VALUE_FLAGS = new Set([
	'since',
	'age',
	'type',
	'out',
	'url',
	'port',
	'host',
	'from-file',
	// payment-method add <key> --name … --description … --category … (its
	// documented usage; before, only the --flag=value form worked)
	'description',
	'category',
	// Value flags that used to be missing here, so `--reason "spam"` stored
	// "true" (block, ADR-0018), and likewise these:
	'reason',
	'network',
	'in',
	'repo',
	'signer',
	'signer-pubkey',
	'config-dir',
	'mxid',
	// branding apply (docs/BRANDING.md); --name is shared with payment-method
	'logo',
	'logo-footer',
	'icon',
	'name',
	'short-name',
	'logo-size',
	'beta',
	// branding apply colour theme (docs/BRANDING.md, "Colours")
	'theme',
	'theme-from',
	'theme-mid',
	'theme-to',
	'theme-background',
	'theme-button'
]);

const SHORT_FLAGS: Record<string, string> = {
	h: 'help',
	v: 'version'
};

// ─── Help + version ──────────────────────────────────────────────

function printHelp(): void {
	const lines = [
		'morphit-ops — Morphit operator command-line tool',
		'',
		'Usage:',
		'  morphit-ops <subcommand> [flags]',
		'',
		'Subcommands:',
		'  install                         Guided first-time install (checks prereqs, runs setup, offers',
		'                                  hardening, and a PATH shortcut). Start here on a fresh box.',
		'  doctor                          Read-only check: will the indexer + relay start with the',
		'                                  config on disk? Reports problems in plain English and changes',
		'                                  nothing. Also probes the configured Blurt RPC endpoints for',
		'                                  reachability (--no-rpc skips that), and checks the database',
		'                                  schema against this version (--no-db skips that). Run before',
		'                                  starting services, or to diagnose a node that will not boot.',
		'  init [--check-only] [--out=PATH]   First-time setup wizard (run on a fresh install)',
		'  edit [--out=PATH]               Re-prompt origin, alt-network addresses, SEO, listing fee,',
		'                                  operator tag, or RPC endpoints of an existing config',
		'  branding [status|setup|apply|reset] [--dry-run]',
		'                                  Your own site branding: logo, favicon + app icons, the site',
		'                                  name (MORPHIT_INSTANCE_BRAND_NAME), the colours. Files go',
		'                                  in /etc/morphit/branding; re-applied on every upgrade. See',
		'                                  docs/BRANDING.md. One-command setup:',
		'                                  branding apply --logo F --logo-footer F --icon F --name "…"',
		'                                  Also: --short-name "…" (Android label),',
		'                                  --json (machine-readable result).',
		"                                  Colours: --theme-from '#f3dca0' --theme-to '#bb872f'",
		"                                  [--theme-mid '#…'] [--theme-background '#121212'], or a",
		'                                  preset: --theme champagne-gold | morphit (the default).',
		'                                  Buttons: --theme-button deep | bright.',
		'                                  Logo size: --logo-size 120 (percent; header + homepage).',
		'  alt-address [--out=PATH]        Guided setup for a Tor/Lokinet/I2P address, a Nostr pubkey',
		'                                  or an ENS .eth name: helps you generate one (vanity prefix',
		'                                  where possible), shows how to install its key on this',
		'                                  server, then saves it to the footer.',
		'  edit-active-key [--wipe-prior | --keep-backup]',
		"                                  Replace the relay account's ACTIVE key (a wrong key was",
		'                                  pasted, or the key was changed on the chain). It checks the',
		'                                  new key against the chain first. It asks whether to keep a',
		'                                  copy of the old key file (default yes); --keep-backup keeps',
		'                                  it without asking, --wipe-prior overwrites and deletes it.',
		'  import-altnet-key --network=tor|lokinet|i2p --in=PATH',
		'                                  Encrypt an alt-network service key with the relay passphrase',
		'  export-altnet-key --network=tor|lokinet|i2p [--out=PATH]',
		'                                  Decrypt an alt-network service key (passphrase prompted)',
		'  register                        Publish operator registration on-chain (run after init)',
		"  show-key                        Show the public key of the relay's saved active key and",
		'                                  check it against the account on the chain (never prints',
		'                                  the private key)',
		'  payment-method [add|remove|list]',
		'                                  The extra payment methods this instance offers (no',
		'                                  subcommand opens a list/add/remove menu). add/remove sign',
		"                                  with the relay account's active key, as register does;",
		'                                  run with sudo.',
		'  upgrade [--check-only] [--yes] [--json] [--from-file=PATH]',
		'                                  Check for and apply a newer Morphit release (manual-only',
		'                                  by default; --yes skips the question).',
		'                                  --from-file=PATH upgrades OFFLINE from a local, signed',
		'                                  morphit-<ver>-offline.tar.gz (cable unplugged; no network).',
		'                                  --questions asks what the upgrade did not stop for',
		'                                  (it never waits for an answer); --heals runs this',
		"                                  release's heals again (nothing is downloaded);",
		'                                  --tor-bridges checks that Tor works here and, on a',
		'                                  network that filters it, moves Tor onto bridges.',
		'  harden                          Server-hardening wizard: generate a personalized checklist and',
		'                                  walk Ubuntu/SSH/UFW/fail2ban/TLS + BunkerWeb + backups setup',
		'  ssl [status|setup] [domain]     SSL/TLS certificate (HTTPS): check cert expiry + auto-renewal,',
		'                                  or print the exact certbot steps to obtain one',
		'  bunkerweb                       BunkerWeb WAF installer + status: shows whether the WAF is',
		'                                  running + healthy, and (if not) can install + bring up the',
		'                                  canonical ops/bunkerweb stack for you, with confirmations.',
		'  bunkerweb restore               Put BunkerWeb back from the copy its move to 1.6.20 kept',
		'                                  (1.5.10 or 1.6.19), and keep it there (sudo).',
		'  health [--url=URL] [--port=N]   Node health: indexer + relay /v1/health (auto-probes the',
		'                                  Docker bridge if loopback fails), matrix-bot + mcp service',
		'                                  state, and canary freshness. Needs no config or DB.',
		'  mcp                             MCP server on/off switch: show the morphit-mcp service state',
		'                                  and enable+start or stop+disable it (the AI-agent orderbook',
		'                                  surface). Read-only + non-custodial; on by default.',
		'  matrix [setup|set <mxid>|clear|test]',
		'                                  Matrix alerts: set up the bot (setup), change the address',
		'                                  alerts go to (set), turn alerts off (clear), or send a test',
		'                                  alert (test). With none: status and choices.',
		'  offline-notify [status]         Offline notifications for your users: set up the Matrix,',
		'                                  Session, XMPP, Telegram and email accounts this site sends',
		'                                  them from. Before saving: Matrix has its sign-in checked',
		'                                  by its server (a test note to you is optional); Telegram',
		'                                  its bot token, by Telegram; email always sends you a test',
		'                                  note; XMPP does too (an account made here can be saved',
		'                                  without it); Session is tested only by a test note, which',
		'                                  you may skip.',
		'  status                          Operator dashboard at a glance',
		'  drain-queue [--age=DUR] [--offset=N]',
		'                                  List pending relay transfers (--offset skips the first N)',
		'  signups [--since=DUR] [--offset=N]',
		'                                  Recent signups via this relay (--offset skips the first N)',
		'  abuse [--since=DUR]             Recent abuse alerts (24h default)',
		'  failed-broadcasts [--since=DUR] [--offset=N]',
		'                                  Relay broadcasts that errored (--offset skips the first N)',
		'  loyalty [--since=DUR]           Loyalty milestones triggered',
		'  attestations                    Pending fee-attestation queue',
		'  treasury btc [--addresses]      BTC treasury: per-order fee addresses + the gap limit to set',
		'                                  in your wallet (read-only; run on the server)',
		'  moderation [--type=...] [--since=DUR]',
		'                                  Review the moderation flags (all time by default), and block,',
		'                                  unblock, clear a flag or undo a clearance (interactive)',
		'  flags [--type=reciprocity|related|pile_on|concentration] [--since=DUR]',
		'                                  Moderation flags raised (last 7d by default; --since=all',
		'                                  shows all of them)',
		'  block <account> [reason]        Hide an account\u2019s listings on THIS instance (local; no posting key)',
		'  unblock <account>               Un-hide an account\u2019s listings on this instance',
		'  fast-sync [--from-file <path>]   Restore the newest federation snapshot (or import a peer snapshot .tar.gz) — recommended for a fresh node',
		'  fast-forward [BLOCK]            Advance the indexer cursor to a recent block (skip a long sync)',
		'',
		'Global flags:',
		'  --json          Emit JSON instead of human-formatted output',
		'  --no-color      Disable ANSI color even on a TTY',
		'  --help, -h      Show this help and exit',
		'  --version, -v   Show version and exit',
		'',
		'Duration spec (DUR):',
		'  Number followed by s/m/h/d.  Examples: 30s, 5m, 24h, 7d.',
		'',
		'Environment:',
		'  Set MORPHIT_OPS_DATABASE_URL (or MORPHIT_INDEXER_DATABASE_URL,',
		'  or DATABASE_URL) to the Postgres connection string.  The relay',
		'  account is MORPHIT_RELAY_ACCOUNT from morphit.env (or',
		'  MORPHIT_OPS_RELAY_ACCOUNT); the threshold tunables have',
		'  defaults; see apps/ops-cli/src/config.ts for the full list.'
	];
	for (const line of lines) info(line);
}

/** This CLI's version, read from apps/ops-cli/package.json — the SAME file the
 *  release bumps, so `--version` can never drift from the installed release
 *  (review B13/H-13: it used to print a hardcoded 0.1.0 forever). The read is on
 *  the rare `--version` path only, so its cost is irrelevant. Returns 'unknown'
 *  if the file can't be read. */
export function opsCliVersion(): string {
	try {
		const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
		const v = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }).version;
		return typeof v === 'string' && v.length > 0 ? v : 'unknown';
	} catch {
		return 'unknown';
	}
}

function printVersion(): void {
	info(`morphit-ops ${opsCliVersion()}`);
}

// ─── Run without sudo ────────────────────────────────────────────

/** A database URL given in this process's own environment (not from the
 *  root-only files), so a database view can run without sudo. */
function databaseUrlInEnv(): boolean {
	return ['MORPHIT_OPS_DATABASE_URL', 'MORPHIT_INDEXER_DATABASE_URL', 'DATABASE_URL'].some(
		(k) => (process.env[k] ?? '') !== ''
	);
}

/**
 * Whether a TYPED command must stop up front when run without sudo (review
 * v1.21.18: only the menu checked; typed, `doctor`, `status`,
 * `edit-active-key` … failed part-way with a raw "EACCES" or advice that was
 * not true). The commands that already look after a run without sudo
 * themselves are left to it:
 *  - upgrade: refuses itself, except its read-only --check-only / --json;
 *  - edit, alt-address: say "Run it with sudo" as soon as the settings cannot
 *    be read, and --out may name a folder this user owns;
 *  - offline-notify: says to run it with sudo, first thing;
 *  - mcp: shows the service state, and runs `sudo systemctl` for a change;
 *  - harden, ssl, bunkerweb: look at what this user can, and say "Run it with
 *    sudo" for what it cannot;
 *  - branding status: says so when the settings cannot be read;
 *  - the database views, and `fast-sync --rehearse` / `--verify-only`, when
 *    this run's own environment names the database (they then need nothing
 *    root-only to read it).
 */
function typedNeedsRoot(
	subcommand: string,
	flags: Readonly<Record<string, string>>,
	positional: readonly string[]
): boolean {
	if (!needsRoot(subcommand)) return false;
	switch (subcommand) {
		case 'upgrade':
		case 'edit':
		case 'alt-address':
		case 'offline-notify':
		case 'mcp':
		case 'harden':
		case 'ssl':
		case 'bunkerweb':
			return false;
		case 'branding': {
			const sub = positional[0] ?? 'status';
			// Its own hidden child (`branding __apply-child`) runs as the user
			// that started it, which already passed this check.
			return sub !== 'status' && !sub.startsWith('__');
		}
		case 'status':
		case 'signups':
		case 'failed-broadcasts':
		case 'drain-queue':
		case 'moderation':
			return !databaseUrlInEnv();
		case 'fast-sync':
			// --rehearse / --verify-only only download and check a snapshot.
			return !(flags.rehearse === 'true' || flags['verify-only'] === 'true') || !databaseUrlInEnv();
		default:
			return true;
	}
}

/** Say that this needs sudo, with the exact command. */
function sayNeedsSudo(argv: readonly string[]): void {
	info('');
	info('  That needs administrator rights on this server. Run it with sudo:');
	info(`    ${sudoCommandLine(argv)}`);
}

// ─── Main ────────────────────────────────────────────────────────

async function main(): Promise<number> {
	// Silence npm's update-notifier and banners for EVERY child this process
	// spawns, from the very first line.
	//
	// This used to be set inside the upgrade command. Too late and too narrow:
	// npm defers its "New major version available!" notice to process EXIT, so a
	// child spawned before that line still printed it — an operator saw the
	// notice after a clean upgrade, advising an npm upgrade they must not perform
	// (the release vendors a pinned npm/node). Set it here so nothing can miss it.
	process.env.npm_config_update_notifier = 'false';
	process.env.NPM_CONFIG_UPDATE_NOTIFIER = 'false';
	process.env.npm_config_fund = 'false';
	process.env.npm_config_audit = 'false';

	let args = parseArgs(process.argv.slice(2));

	// Honor --no-color before initColor so the help-print uses
	// the right mode if the user asked for it.
	if (args.flags['no-color'] === 'true') {
		process.env.MORPHIT_OPS_COLOR = 'never';
	}

	if (args.flags.help === 'true' || args.subcommand === 'help') {
		printHelp();
		return 0;
	}
	if (args.flags.version === 'true') {
		printVersion();
		return 0;
	}

	// A typed command that needs root, run without it: say so up front, with
	// the exact command, instead of failing part-way (the menu does the same
	// for what is picked there, below).
	if (
		args.subcommand !== null &&
		!runningAsRoot() &&
		typedNeedsRoot(args.subcommand, args.flags, args.positional)
	) {
		sayNeedsSudo(process.argv.slice(2));
		return 1;
	}

	if (args.subcommand === null) {
		// bare `morphit-ops` on an interactive terminal opens a
		// menu so the operator can pick an action by intent instead of
		// memorizing subcommand names.  Non-interactive (piped stdin,
		// CI, or explicit --no-menu) keeps the old help-dump + exit 1
		// so scripts are unaffected.
		const interactive = process.stdin.isTTY === true && args.flags['no-menu'] !== 'true';
		if (!interactive) {
			printHelp();
			return 1;
		}
		// Initialize color BEFORE rendering the menu. The full config
		// (and its initColor call) doesn't load until after the menu
		// picks a subcommand, so without this the menu drew with color
		// disabled — the "update available" marker and relay-balance
		// warnings rendered as plain text.
		initColorMode(readColorMode());
		// This server's own settings (its relay account, database address) BEFORE
		// the annotations: without them the "relay balance low" marker graded the
		// default @morphit-relay — morphit.io's relay — on every other server.
		// Best-effort; OS env wins; a file this user cannot read is skipped.
		loadInstanceEnv(defaultRepoRoot());
		let selection;
		try {
			// Best-effort annotations (live version on Upgrade, attention marker
			// on Moderation). Never throws or hangs — bounded timeouts, and the
			// braille spinner turns while it waits.
			const annotations = await gatherMenuAnnotations();
			selection = await runMainMenu(annotations, { isRoot: runningAsRoot() });
		} catch (err) {
			// Ctrl+C / Ctrl+D at the menu: "Stopped — …" and 130, never "fatal:".
			return commandFailed(err);
		}
		if (selection === null) {
			return 0;
		}
		if (!runningAsRoot() && needsRoot(selection.subcommand)) {
			// It would stop with a permission error part-way; say so up front.
			sayNeedsSudo([selection.subcommand, ...selection.positional]);
			return 1;
		}
		// Re-enter dispatch with the chosen subcommand by rebuilding
		// args; everything below handles it exactly as if typed.
		args = {
			subcommand: selection.subcommand,
			flags: args.flags,
			positional: selection.positional
		};
	}

	// `init` runs BEFORE loadConfig — it's the wizard that
	// produces the config file in the first place, so requiring
	// MORPHIT_OPS_DATABASE_URL etc. would be a chicken-and-egg
	// problem.  Same for `--check-only`: it just runs the
	// system check and exits, no DB needed.
	// v1.16.11 — hidden subcommand re-exec'd by the upgrade AFTER it rebuilds the
	// new dist, so the self-heals from the JUST-INSTALLED version run on THIS
	// upgrade instead of the next one. Not listed in help; operators never call it.
	if (args.subcommand === '__post-upgrade-selfheal') {
		// Each heal isolated, the relay's first; a stop or a failure is said and
		// its warning count left for the upgrade's last word — see
		// runPostUpgradeSelfHealChild. This exits 0 either way: an upgrader of
		// v1.16.11 or newer runs its OWN heals in-process only when the child
		// could not be started or exited non-zero (it was stopped at its time
		// limit), so a failed heal here is reported, never run twice.
		try {
			const mod = await import('./commands/upgrade.ts');
			await mod.runPostUpgradeSelfHealChild();
		} catch (e) {
			// Defence in depth (runPostUpgradeSelfHealChild reports its own
			// failures): an error line; with no count left, the upgrade's last
			// word says the heal phase's warnings were not counted.
			printError(
				`The repairs after the upgrade could not run: ${e instanceof Error ? e.message : String(e)}`
			);
		}
		return 0;
	}

	// Hidden subcommand: the short-lived unit morphit-after-upgrade-heal the
	// self-heal phase starts (lib/afterRestartHeal.ts). Not listed in help.
	if (args.subcommand === '__post-upgrade-after-restart') {
		try {
			const { runAfterRestartUnit } = await import('./commands/upgrade.ts');
			await runAfterRestartUnit(args.positional[0]);
		} catch (e) {
			// Defence in depth (runAfterRestartUnit reports its own failures): an
			// error line ("[ERR] …" in the unit's log), which the upgrade's last
			// word counts.
			printError(
				`The checks after the restart could not run: ${e instanceof Error ? e.message : String(e)}`
			);
		}
		return 0;
	}

	// v1.24.7 — hidden subcommand the Ansible playbook runs last on a fresh
	// install: the automatic-updates and nightly-install heals every upgrade
	// runs (v1.24.8: and the Tor Project repository heal), so a new server keeps
	// itself patched from its first day. Prints each
	// result; exit 1 when one is not in place (the playbook only reports it).
	if (args.subcommand === '__automatic-updates') {
		try {
			const { healAutomaticUpdates, realAutoUpdatesRuntime } = await import('./lib/autoUpdates.ts');
			const { healAutoInstall, realAutoInstallHealRuntime } = await import(
				'./lib/autoInstallRelease.ts'
			);
			const { isNewerRelease } = await import('./commands/upgrade.ts');
			const { isHiddenOnlyNode } = await import('./lib/hiddenOnly.ts');
			const ctx = {
				info: (m: string) => console.log(m),
				warn: (m: string) => console.log(`[WARN] ${m}`),
				spinner: () => () => {}
			};
			const installDir = (process.env.MORPHIT_INSTALL_DIR ?? '').trim() || '/opt/morphit';
			// v1.24.8: Tor from the Tor Project first, so the automatic updates
			// below take its updates too.
			const { healTorProjectRepoLocked } = await import('./lib/torProjectRepoHeal.ts');
			const tor = await healTorProjectRepoLocked(ctx);
			const results = [
				...(tor.routine === true ? [] : [tor]),
				await healAutomaticUpdates(
					ctx,
					realAutoUpdatesRuntime({ hiddenOnly: () => isHiddenOnlyNode(), installDir })
				),
				await healAutoInstall(
					ctx,
					realAutoInstallHealRuntime(installDir, { isNewer: isNewerRelease })
				)
			];
			for (const r of results) console.log(`${r.verified ? '✓' : '[WARN]'} ${r.detail}`);
			return results.every((r) => r.verified) ? 0 : 1;
		} catch (e) {
			console.log(
				`[WARN] Automatic updates could not be set up: ${e instanceof Error ? e.message : String(e)}`
			);
			return 1;
		}
	}

	// v1.24.7 — hidden subcommand morphit-auto-install.sh (the nightly
	// morphit-auto-install.timer) asks first: install a newer release now?
	// Prints one line of JSON; exit 0 nothing to do, 10 install, 11 refused (a
	// release record that failed its check). Not listed in help.
	if (args.subcommand === '__auto-install-check') {
		try {
			const { decideAutoInstall, decisionOutput, realAutoInstallRuntime } = await import(
				'./lib/autoInstallRelease.ts'
			);
			const { isNewerRelease } = await import('./commands/upgrade.ts');
			const out = decisionOutput(
				await decideAutoInstall(realAutoInstallRuntime({ isNewer: isNewerRelease }))
			);
			console.log(out.json);
			return out.code;
		} catch (e) {
			console.log(
				JSON.stringify({
					action: 'none',
					why: `the check could not run: ${e instanceof Error ? e.message : String(e)}`
				})
			);
			return 0;
		}
	}

	// v1.20.1 — hidden subcommand the upgrade starts as the short-lived systemd
	// unit morphit-web-heal (lib/webHeal.ts): the BunkerWeb WAF + web-proxy heals
	// with the time a slow BunkerWeb needs. Not listed in help.
	if (args.subcommand === '__web-heal') {
		try {
			const { runWebProxyHealsNow } = await import('./commands/upgrade.ts');
			await runWebProxyHealsNow({ background: true });
		} catch {
			/* recorded in the state file */
		}
		return 0;
	}

	if (args.subcommand === 'init') {
		// Color decision before init starts — TTY-aware default
		// is fine here; operators interactive-running an init
		// will be on a real terminal.
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runInit({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			printError(
				describeInstallError(
					err,
					existsSync(INSTALL_LOG_PATH),
					installRestartCommand('init', null, false)
				)
			);
			return 3;
		}
	}

	// `install` — guided first-time install orchestrator.
	// Runs before loadConfig like init (it produces/consumes config
	// rather than needing a live DB).
	if (args.subcommand === 'install') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runInstall({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			printError(
				describeInstallError(err, existsSync(INSTALL_LOG_PATH), currentInstallRestartCommand())
			);
			return isAbortError(err) ? 130 : 3;
		}
	}

	// `register` posts the operator-register op on-chain.  Reads
	// from env vars (MORPHIT_INSTANCE_*, MORPHIT_RELAY_*) but
	// doesn't need a DB connection.  Skip loadConfig.
	if (args.subcommand === 'register') {
		try {
			return await runRegister({
				flags: args.flags,
				positional: args.positional
			});
		} catch (err) {
			// Ctrl+C at one of its questions: nothing was published, and a caller
			// (the install wizard, `edit`) must not queue or report a listing.
			if (isAbortError(err)) {
				console.log('\n  Stopped \u2014 nothing was published.');
				return REGISTER_DECLINED;
			}
			return commandFailed(err);
		}
	}

	// `show-key` displays the PUBLIC key derived from the saved
	// active key (plus a masked private-key fingerprint) so operators
	// can verify the right key is in place without opening files or
	// exposing secrets.  Reads MORPHIT_RELAY_* env; no DB needed.
	if (args.subcommand === 'show-key') {
		try {
			return await runShowKey({
				flags: args.flags,
				positional: args.positional
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `payment-method` — operator manages instance-additions to the
	// payment-method registry (ADR-0021).  Subcommands: add | remove |
	// list.  add/remove broadcast a `morphit_payment_method_addition_v1`
	// custom_json op against the operator account; list reads from the
	// local indexer DB.  Per-subcommand DB requirements are handled
	// inside runPaymentMethod (list opens DB; add/remove don't), so
	// we intentionally don't require a DB connection at this dispatch
	// layer.
	if (args.subcommand === 'payment-method') {
		try {
			return await runPaymentMethod({
				flags: args.flags,
				positional: args.positional
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `edit` re-prompts only the post-launch-tunable sections of
	// an existing morphit.config.env (primary origin, alt-network
	// addresses, SEO copy).  No DB needed — pure file edit.
	if (args.subcommand === 'edit') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runEdit({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `branding` — per-instance site branding (docs/BRANDING.md): logo, icons,
	// the site's brand name, the colours. Re-brands the served build in
	// place (never rebuilds it). Pure file work — no DB needed.
	if (args.subcommand === 'branding') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runBranding({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `alt-address` — guided wizard to generate + save a Tor /
	// Lokinet / I2P address (the "how do I make one?" layer on top
	// of edit's paste field).  Writes one MORPHIT_INSTANCE_*_ADDRESS
	// to morphit.config.env via the same atomic write.  No DB needed.
	if (args.subcommand === 'alt-address') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runAltAddress({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `edit-active-key` rotates ONLY the relay account's active
	// key.  recovery path for operators who pasted the
	// wrong key (e.g. posting instead of active) during the
	// initial wizard, or for routine key rotation after an
	// on-chain account_update.  Atomic rename + .bak backup +
	// relay-restart reminder.  No DB needed.
	if (args.subcommand === 'edit-active-key') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runEditActiveKey({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// Alt-network key management — encrypted-at-rest service
	// keys for Tor / Lokinet / I2P.  Same passphrase as the
	// relay's active-key keystore unlocks them.  No DB needed.
	if (args.subcommand === 'import-altnet-key') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runImportAltnetKey({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}
	if (args.subcommand === 'export-altnet-key') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runExportAltnetKey({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `upgrade` — check for + apply releases from Forgejo.
	// No DB needed; talks to the release HTTP API and the local
	// filesystem.  Manual-only by default; --yes skips the confirmation
	// question for cron/automation use.
	if (args.subcommand === 'upgrade') {
		try {
			return await runUpgrade({
				flags: args.flags,
				positional: args.positional
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `harden` — the focused, re-runnable hardening wizard.
	// Reads only a few values from morphit.config.env for the
	// checklist; needs no DB, so it dispatches alongside init/upgrade
	// before loadConfig.
	if (args.subcommand === 'harden') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runHarden({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `doctor` is a read-only config preflight: it spawns the indexer
	// and relay with --check-config and reports whether they will
	// start. It does NOT need the ops-cli's own DB connection (it
	// validates the SERVICES' config), so it runs in this pre-DB group
	// alongside init/install/harden.
	if (args.subcommand === 'doctor') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runDoctor({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `ssl` — SSL/TLS (HTTPS) status + guided setup. Read-only by
	// default; never runs certbot itself. No DB, so it runs here.
	if (args.subcommand === 'ssl') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runSsl({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `bunkerweb` — guided BunkerWeb WAF installer + status. Detects
	// what's running; if the WAF isn't up it can install + bring up the
	// canonical ops/bunkerweb stack (host-mutating, with confirmations).
	// No DB.
	if (args.subcommand === 'bunkerweb') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runBunkerWeb({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `health` (beta11) — live indexer health via the /v1/health HTTP
	// endpoint. Needs NO config file and NO DB, so it works regardless
	// of file permissions (unlike `status`, which reads the root-owned
	// config + DB and can EACCES as a non-root user). One read-only
	// HTTP GET; never touches the host. Dispatches here in the pre-DB
	// group.
	if (args.subcommand === 'health') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		// The instance's own config (its public origin, .onion, .b32.i2p) — health
		// shows them as "Reachable at". Without it every installed node printed no
		// addresses and "No hidden address yet" (2026-10-12). Best-effort; OS env
		// wins; a file this user can't read is simply skipped.
		loadInstanceEnv(defaultRepoRoot());
		try {
			return await runHealth({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `mcp` — on/off switch for the morphit-mcp.service unit (the
	// read-only AI-agent orderbook surface). Pure systemd toggle:
	// reads the unit's state and enable+starts / stop+disables it.
	// Needs NO config file and NO DB (it only talks to systemctl), so
	// it lives in the pre-DB group alongside ssl/bunkerweb/health.
	if (args.subcommand === 'mcp') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runMcp({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// `matrix` — set/edit/clear the operator's Matrix alert username and
	// auto start/stop the morphit-matrix-bot service to match. Touches
	// only the bot's env file + systemctl (no DB, no morphit.config.env),
	// so it lives in the pre-DB group alongside mcp/ssl/bunkerweb/health.
	// `offline-notify` — the accounts Settings → Offline Notifications sends
	// from (/etc/morphit/relay-notify.env). Touches that file and restarts the
	// relay; no database.
	if (args.subcommand === 'offline-notify') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runOfflineNotify({
				positional: args.positional,
				colorEnabled,
				repoRoot: defaultRepoRoot()
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	if (args.subcommand === 'matrix') {
		const colorEnabled = args.flags['no-color'] !== 'true' && process.stdout.isTTY === true;
		try {
			return await runMatrix({
				flags: args.flags,
				positional: args.positional,
				colorEnabled
			});
		} catch (err) {
			return commandFailed(err);
		}
	}

	// Bridge the operator's on-disk env (morphit.env + morphit.config.env)
	// into process.env BEFORE loadConfig, so the DB-backed commands (status,
	// signups, drain-queue, failed-broadcasts, moderation, abuse, loyalty,
	// attestations, flags, block/unblock, fast-forward) find the database
	// URL on a systemd deploy.  There, the DB URL lives in morphit.env,
	// sourced ONLY by the unit's `EnvironmentFile=` — never by the operator's
	// interactive `sudo morphit-ops` shell — so without this the menu's whole
	// "Check & operate" group failed with "No database URL configured."  OS
	// env still wins (populate-if-missing); best-effort and root-gated since
	// morphit.env is root-owned, which is exactly why these commands are
	// tagged "(needs sudo)".  Same bridge the on-chain commands (register /
	// show-key / payment-method) already use.
	const instanceEnv = loadInstanceEnv(defaultRepoRoot());

	// Now load config — only after we've handled help/version
	// and init, because those work without DATABASE_URL set.
	let config;
	try {
		config = loadConfig();
	} catch (err) {
		printError(
			notInstalledMessage(err, defaultRepoRoot(), undefined, {
				isRoot: runningAsRoot(),
				argv: process.argv.slice(2)
			}) ?? (err instanceof Error ? err.message : String(err))
		);
		return 2;
	}
	initColor(config);

	// The views that are about this server's relay account need to know which
	// it is: there is no default (it used to be morphit.io's relay, shown and
	// graded on every other server).
	if (
		config.relayAccount === '' &&
		(args.subcommand === 'status' || args.subcommand === 'signups')
	) {
		printError(relayAccountNotSet(args.subcommand, instanceEnv.infraPath));
		return 1;
	}

	const db = await createDatabase(config);
	try {
		const ctx = { db, config, flags: args.flags, positional: args.positional };
		switch (args.subcommand) {
			case 'status':
				return await runStatus(ctx);
			case 'drain-queue':
				return await runDrainQueue(ctx);
			case 'signups':
				return await runSignups(ctx);
			case 'abuse':
				return await runAbuse(ctx);
			case 'failed-broadcasts':
				return await runFailedBroadcasts(ctx);
			case 'loyalty':
				return await runLoyalty(ctx);
			case 'attestations':
				return await runAttestations(ctx);
			case 'treasury':
				return await runTreasury(ctx);
			case 'flags':
				return await runFlags(ctx);
			case 'fast-forward':
				return await runFastForward(ctx);
			case 'fast-sync':
				return await runFastSync(ctx);
			case 'block':
				return await runBlock(ctx);
			case 'unblock':
				return await runUnblock(ctx);
			case 'moderation':
				return await runModeration(ctx);
			default:
				printError(`Unknown subcommand: ${args.subcommand}`);
				info('');
				printHelp();
				return 1;
		}
	} catch (err) {
		return commandFailed(err);
	} finally {
		await db.close();
	}
}

/** Why `status` / `signups` cannot run: this server's relay account is not
 *  known — its settings file cannot be read as this user, or does not name
 *  it. What to do, with the exact commands. */
function relayAccountNotSet(subcommand: string, infraPath: string): string {
	const what =
		subcommand === 'signups'
			? 'its signups cannot be listed'
			: "the dashboard cannot show the relay's balance and signups";
	const again = sudoCommandLine(
		process.argv.slice(2).length > 0 ? process.argv.slice(2) : [subcommand]
	);
	let unreadable = false;
	if (existsSync(infraPath)) {
		try {
			readFileSync(infraPath, 'utf8');
		} catch {
			unreadable = true;
		}
	}
	if (unreadable) {
		return (
			`This server's settings (${infraPath}) cannot be read as this user, so its relay account is not known and ${what}.\n` +
			`  Run it with sudo, on this server: ${again}`
		);
	}
	return (
		`This server's relay account is not set, so ${what}.\n` +
		`  It is the MORPHIT_RELAY_ACCOUNT line in ${infraPath} (the guided install writes it).\n` +
		`  Add that line with your relay account's name, on this server: sudo nano ${infraPath}\n` +
		`  then run: ${again}`
	);
}

/** A command that threw: Ctrl+C at a prompt is the operator stopping it (exit
 *  130, the SIGINT convention), anything else an error (exit 3). */

// ─── Boot ────────────────────────────────────────────────────────

// Ultimate safety net: a throw or promise rejection that escapes main()'s own
// try/catch (a fire-and-forget async, a timer callback) must STILL surface as a
// clean, sanitized line — never a raw V8 stack trace, the one thing most likely
// to make an operator give up. Mirrors the last-resort .catch below.
for (const evt of ['uncaughtException', 'unhandledRejection'] as const) {
	process.on(evt, (err: unknown) => {
		try {
			process.stderr.write(
				`fatal: ${sanitizeForTerm(err instanceof Error ? err.message : String(err))}\n`
			);
		} catch {
			process.stderr.write('fatal: an unexpected error occurred.\n');
		}
		process.exit(127);
	});
}

main()
	.then((code) => process.exit(code))
	.catch((err: unknown) => {
		// Ctrl+C / Ctrl+D that reached here is the operator stopping, not a fault.
		if (isAbortError(err)) process.exit(commandFailed(err));
		// Last-resort handler — main()'s try/finally should have
		// caught everything, but if a Promise rejection escapes
		// we still want to surface it cleanly.  the
		// err.message can carry filesystem/RPC/library text that
		// has attacker-influenced bytes; sanitizeForTerm strips
		// terminal-control escapes before writing to stderr so a
		// hostile error message can't clear the operator's
		// screen or set the terminal title.
		process.stderr.write(
			`fatal: ${sanitizeForTerm(err instanceof Error ? err.message : String(err))}\n`
		);
		process.exit(127);
	});
