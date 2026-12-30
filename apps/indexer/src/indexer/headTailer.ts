/**
 * Morphit indexer — chat head-block fast-path tailer (ADR-0048).
 *
 * PROBLEM. The durable poller (poller.ts) only applies blocks up to
 * `last_irreversible_block_num` (ADR-0008), so a chat message isn't
 * emitted over SSE until it's irreversible. On Blurt (Graphene/DPoS)
 * the last-irreversible block trails the head by ~15-20 blocks — roughly
 * 45-60 seconds. That is the entire chat-latency problem: the frontend
 * is already push-based (SSE), but the push doesn't fire until the
 * message is irreversible.
 *
 * SOLUTION. This tailer polls the chain HEAD (not the irreversible
 * point) every few seconds, extracts `morphit_chat_v1` ops from new
 * head blocks, and emits each as a fast-path event on the chatEventBus.
 * The SSE handler forwards it to matching subscribers as a provisional
 * `message_appended`, so the recipient sees it within a few seconds.
 *
 * HARD INVARIANTS (the safety contract — read before changing anything):
 *
 *  1. NEVER writes message state to the database. The durable poller
 *     remains the SOLE source of truth for chat history (and for orders,
 *     fees, transfers, everything): no `chat_messages` row, no order, fee
 *     or key row is written here. Its only writes are notification queue
 *     rows, through the shared enqueues: `push_pending` (enqueueChatPush,
 *     enqueueFeedbackPush) and `offline_notify_pending` (via
 *     enqueueChatPush), deduplicated with the durable path's on the
 *     transaction id (v1.21.14 audit: this used to say "not one row").
 *     It reads the block feed, the block list, whether a transaction is
 *     already stored, the signer's posting key (or asks two RPC operators
 *     for it), and the notify gate's tables, and emits in-process events.
 *
 *  2. CHAT ONLY (as first written). It now also reads, for display and
 *     notification only, order cancel/complete ops (ADR-0051), reviews (a
 *     notification), and block and stranger-fee ops (held in memory:
 *     headBlocks.ts, headStrangerFees.ts). Orders, fees, transfers and
 *     every other op still stay irreversible-only for STATE. A head-block
 *     op is not yet irreversible and must never drive money or state.
 *
 *  3. REORG IS ACCEPTABLE. A head block can be orphaned by a fork. If a
 *     message shown via the fast path is orphaned, it simply never
 *     reaches durable history — the user saw it briefly and it's gone.
 *     That trade-off is fine for chat and is the whole reason orders et
 *     al. are excluded. We don't track block hashes or attempt rollback.
 *
 *  4. BLOCK LIST IS ENFORCED. Before emitting, we run the SAME block
 *     check the durable handler runs (recipient has blocked sender →
 *     drop), plus a block seen at the head and not durable yet
 *     (headBlocks.ts, v1.21.14). Skipping it would let a blocked sender's
 *     message flash up live even though the recipient blocked them — a
 *     real block bypass. The anti-spam gates (stranger fee, rate limits)
 *     decide DELIVERY only on the durable pass: a message the fast path
 *     shows live in an open chatroom may still fail to persist. What they
 *     DO decide here is ANNOUNCEMENT — the inbox ping, the push and the
 *     replay — through the shared notify gate (fastNotifyGate.ts), a strict
 *     subset of durable admission: a first-contact stranger is shown in a
 *     chatroom already open on them, never announced.
 *
 *  5. CLIENT-TAG GATED. We only emit messages whose header carries a
 *     non-empty `client_tag`. That tag is how the client dedupes this
 *     provisional message against its later durable twin. A message with
 *     no client_tag can't be deduped, so we let it arrive via the
 *     durable path only (≈60s, but never doubled). Every Morphit-composed
 *     message has a client_tag, so this affects nothing in practice.
 *
 *  6. NEVER CRASHES THE PROCESS. Every tick is wrapped; RPC/parse errors
 *     are logged and the loop retries next interval. A broken fast path
 *     must never take down the indexer — the durable poller is unaffected.
 *
 * ALWAYS ON (v1.7.0, ADR-0051 — the opt-out was removed, not renamed).
 * The matching client-side dedup ships in the same release, so a standard
 * upgrade
 * deploys both the fast path and the client that understands it together.
 */

import type { Config } from '$config';
import type { BlurtClient, BlockHeader, ChainOperation } from '$blurt/client';
import type { Database } from '$db/pool';
import { extractSigner, parseJsonPayload, type CustomJsonOp } from '$blurt/verify';
import { checkJsonbSize } from '$indexer/payloadSize';
import { blockTimeOf } from '$indexer/blockTime';
import { hasXmlNoncharacter, jsonNestingExceeds, pgSafeDeep } from '$db/pgText';
import { chatEventBus } from '$indexer/chatEventBus';
import { fastChatNotifyAllowed } from '$indexer/fastNotifyGate';
import { reviewCitesFeePaidOrder } from '$indexer/reviewCitation';
import { wasFastEmitted } from '$indexer/fastEmitLedger';
import { orderbookEventBus, type ProvisionalOrderEvent } from '$indexer/orderbookEventBus';
import { hasProvenCounterparty } from '$indexer/chatGates';
import { enqueueFeedbackPush } from '$indexer/feedbackPushEnqueue';
import { enqueueChatPush } from '$indexer/chatPushEnqueue';
import {
	looksLikeStrangerFeeOp,
	noteHeadStrangerFee,
	type ActiveSignerCheck
} from '$indexer/headStrangerFees';
import { parkFirstContact } from '$indexer/parkedFirstContacts';
import { headBlocked, headBlockPending, noteHeadBlockOp } from '$indexer/headBlocks';
import {
	reconciledColumnLookup,
	trxPostingSignatureState,
	type TrxSignerCheck,
	type TrxSignerState
} from '$indexer/chainTrxSignature';
import { logger } from '$log';
import { transactionIdOf } from '$blurt/snapshotOpTrust';

const log = logger('head-tailer');

/** The one op id this tailer cares about. Kept as a local literal
 *  (not imported from the dispatcher) so this file has no dependency
 *  on the full handler-dispatch graph; the parity smoke asserts it
 *  matches OP_IDS.chatMessage. */
export const CHAT_OP_ID = 'morphit_chat_v1';

/** v1.5.5 fastfeedback — the review op the tailer also watches. Same
 *  hardcoded-id reasoning as CHAT_OP_ID above (fast path, no cross-package
 *  import); the op-id parity smoke pins both against OP_IDS. */
const FEEDBACK_OP_ID = 'morphit_feedback_v1';

// ─── Validation constants — MUST match handlers/chat.ts ─────────────
// Duplicated deliberately (same rationale as the dispatcher↔frontend
// OP_IDS duplication): this file is on the latency-critical fast path
// and stays decoupled from the handler's DB-stateful machinery. The
// `head-tailer-validation-parity-smoke` asserts these three
// constants still match handlers/chat.ts so they can't silently drift.

/** Blurt account-name shape. Mirror of ACCOUNT_NAME_RE in handlers/chat.ts. */
const ACCOUNT_NAME_RE = /^[a-z][a-z0-9.-]{1,14}[a-z0-9]$/;
/** Ciphertext hard cap. Mirror of MAX_CIPHERTEXT_CHARS in handlers/chat.ts. */
const MAX_CIPHERTEXT_CHARS = 1536;
/** base64 shape. Mirror of the ciphertext regex in handlers/chat.ts. */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Upper bound on how many head blocks we scan in a single tick. If the
 *  tailer fell far behind (paused, slow RPC), we skip ahead rather than
 *  emit a huge burst — the skipped blocks' messages still arrive via the
 *  durable path. Keeps fast-path RPC + emit work bounded.
 *
 *  Exported because it is also the honest bound on how OLD a block this tailer
 *  may still scan, which is what the fast-emit ledger's TTL has to outlast — a
 *  ledger that forgets sooner re-emits everything a catching-up tailer sees.
 *  fastEmitLedger.ts restates it (importing it there would be a cycle) and
 *  fast-emit-ledger-smoke.ts asserts the two still agree. */
export const MAX_CATCHUP_BLOCKS = 120;

/**
 * Freshness, the part of a head block that a signature does not prove.
 * Every old transaction is public and correctly signed, so a node could put
 * one in a "head block" and have it shown live as new, with a push. A head
 * block is a few seconds old, and the chain only includes a transaction before
 * its expiration, which is at most an hour after it was broadcast. So:
 *   - a block whose time is more than HEAD_BLOCK_MAX_SKEW_MS from this box's
 *     clock is not a head block, and nothing in it is shown live;
 *   - a transaction is shown live only when block time - 60 s < expiration
 *     ≤ block time + TRX_MAX_EXPIRATION_S;
 *   - a chat transaction the durable path has already stored is not news.
 * Anything refused here still arrives by the durable path if it is real.
 */
export const HEAD_BLOCK_MAX_SKEW_MS = 10 * 60_000;

/** While no new block appears, the head number is read on one tick in this
 *  many (a shortened chain, a node that skipped ahead); otherwise a tick asks
 *  only for the next block (S-H4). */
export const HEAD_READ_EVERY_TICKS = 10;

/** When a head-block chat op whose signature could not be checked yet (its
 *  sender's key needs a chain read) is looked at again, after the first try
 *  (v1.21.14 audit, S-M4). A quorum key read is two RPC round trips. */
export const RECHECK_DELAYS_MS: readonly number[] = [750, 2_000, 4_000];
/** Ops waiting for a recheck at once. Past this, the durable path delivers. */
export const RECHECK_MAX = 200;

interface PendingRecheck {
	readonly trx: unknown;
	readonly located: LocatedChatOp;
	readonly trxId: string;
	readonly createdAt: Date;
	readonly attempt: number;
}
export const TRX_MAX_EXPIRATION_S = 3600;

/** Is this transaction's expiration plausible for a block at `blockTime`? */
export function trxFreshAt(trx: unknown, blockTime: Date): boolean {
	const exp = (trx as { expiration?: unknown } | null)?.expiration;
	if (typeof exp !== 'string') return false;
	const t = Date.parse(exp.endsWith('Z') ? exp : `${exp}Z`);
	if (!Number.isFinite(t)) return false;
	const b = blockTime.getTime();
	return t > b - 60_000 && t <= b + TRX_MAX_EXPIRATION_S * 1000;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Extract a non-empty string `client_tag` from a message header, or
 *  null. Mirror of the client's clientTagFromHeader; the client dedupes
 *  on exactly this value.
 *
 *  EXPORTED (v1.5.5) so the SSE snapshot replay dedupes on the IDENTICAL rule
 *  rather than growing a second extractor that could drift from this one. */
export function clientTagFromHeader(header: unknown): string | null {
	if (!isPlainObject(header)) return null;
	const v = header.client_tag;
	return typeof v === 'string' && v.length > 0 ? v : null;
}

/** v1.7.0 (ADR-0051) — the two order ops the tailer watches.
 *
 *  ONLY these two, and the exclusions are a SAFETY boundary rather than a scope
 *  decision — read before adding a third:
 *
 *    - `morphit_order_v1` (new order) is EXCLUDED because the public orderbook
 *      gates on `fee_status IN ('verified','verified_by_attestation')`. A
 *      head-block order has not had its fee verified, and verification is money,
 *      which ADR-0051 keeps durable-only. Publishing one provisionally would let
 *      anyone put unpaid orders in front of every user for ~60s at a time — a fee
 *      bypass with extra steps. The person who POSTED an order sees it instantly
 *      anyway, client-side, via `pendingOrders` — which is what was actually asked
 *      for ("the order i just placed") and costs no such hole.
 *    - `morphit_order_replace_v1` (edit) is EXCLUDED because it carries the
 *      order's free text. A rejected edit would flash arbitrary content into every
 *      open orderbook for ~60s, repeatably.
 *
 *  What's left carries no free text at all — cancel is `{permlink}`, complete is
 *  `{permlink, counterparty}` — acts on an order that is ALREADY fee-verified and
 *  public, and is owner-signed (both durable handlers gate on
 *  `account = signer`). The worst a bogus one can do is make an order briefly
 *  vanish from live views and reappear on the next durable pass. */
const ORDER_CANCEL_OP_ID = 'morphit_order_cancel_v1';
const ORDER_COMPLETE_OP_ID = 'morphit_order_complete_v1';
/** v1.24.18: the owner takes his order off the book while he trades on it, or
 *  puts it back. No free text and owner-signed too. Taking it off removes it
 *  from open orderbooks at once; putting it back only ends that early removal
 *  (the durable pass is what shows it again). */
const ORDER_IN_TRADE_OP_ID = 'morphit_order_in_trade_v1';

/** An order status transition seen at head. */
interface LocatedOrderStatusOp {
	/** `account/permlink` — the id shape the durable handlers pass to
	 *  `recordOrderbookChange`, so both channels name the same order the same way. */
	readonly orderId: string;
	readonly kind: ProvisionalOrderEvent['kind'] | 'back';
}

/**
 * Extract an order cancel/complete from a head-block op.
 *
 * The order id is `signer/permlink` because BOTH durable handlers are owner-only:
 * orderCancel runs `WHERE account = $1 AND permlink = $2` with `$1 = ctx.signer`,
 * and orderComplete's `account = signer` guard means only the owner can complete
 * their own listing. So a signer can only ever name an order they own — which is
 * also why this needs no ownership lookup of its own.
 *
 * PURE.
 */
function locateOrderStatusOp(op: ChainOperation): LocatedOrderStatusOp | null {
	const [opName, opBody] = op;
	if (opName !== 'custom_json') return null;
	const body = opBody as { id?: unknown; json?: unknown; required_posting_auths?: unknown } | null;
	if (!body) return null;

	const kind =
		body.id === ORDER_CANCEL_OP_ID
			? ('cancelled' as const)
			: body.id === ORDER_COMPLETE_OP_ID
				? ('completed' as const)
				: body.id === ORDER_IN_TRADE_OP_ID
					? ('in_trade' as const)
					: null;
	if (kind === null) return null;

	const auths = body.required_posting_auths;
	if (!Array.isArray(auths) || auths.length !== 1) return null;
	const signer = auths[0];
	if (typeof signer !== 'string' || !ACCOUNT_NAME_RE.test(signer)) return null;

	let payload: unknown;
	try {
		payload = typeof body.json === 'string' ? JSON.parse(body.json) : null;
	} catch {
		return null;
	}
	if (!isPlainObject(payload)) return null;

	const permlink = payload.permlink;
	// Shape-only. The durable handler is the authority on whether this permlink
	// names a real live order the signer owns; we're deciding whether to tell an
	// open orderbook "stop showing this", and being wrong there costs a row
	// blinking out and back at the next durable pass. Guarding against a
	// malformed string is enough; re-implementing the handler's validation here
	// would just be a second copy to drift.
	if (typeof permlink !== 'string' || permlink.length === 0 || permlink.length > 256) return null;

	const orderId = `${signer}/${permlink}`;
	if (kind !== 'in_trade') return { orderId, kind };
	if (typeof payload.in_trade !== 'boolean') return null;
	return { orderId, kind: payload.in_trade ? 'in_trade' : 'back' };
}

/** v1.5.5 — a feedback op located in a head block, narrowed to what the fast
 *  notification needs. */
interface LocatedFeedbackOp {
	readonly reviewer: string;
	readonly subject: string;
	readonly rating: number;
	readonly orderPermlink: string;
}

/**
 * Parse + shape-validate one custom_json op as a review. Returns null unless it
 * is a well-formed morphit_feedback_v1 the durable handler would also accept in
 * shape: named subject, 1-5 rating, a cited order.
 *
 * Shape only — admissibility (fee-verified order, provable counterparty, no
 * duplicate) is checked against the DB in fastFeedbackAllowed. Untethered
 * feedback (no order_permlink) is never fast-notified: the durable handler
 * drops it from reputation anyway, so notifying fast would advertise something
 * that doesn't count.
 */
function locateFeedbackOp(op: ChainOperation): LocatedFeedbackOp | null {
	const [opName, opBody] = op;
	if (opName !== 'custom_json') return null;
	const body = opBody as { id?: unknown; json?: unknown; required_posting_auths?: unknown } | null;
	if (!body || body.id !== FEEDBACK_OP_ID) return null;

	const auths = body.required_posting_auths;
	if (!Array.isArray(auths) || auths.length !== 1) return null;
	const reviewer = auths[0];
	if (typeof reviewer !== 'string' || !ACCOUNT_NAME_RE.test(reviewer)) return null;

	let payload: unknown;
	try {
		payload = typeof body.json === 'string' ? JSON.parse(body.json) : null;
	} catch {
		return null;
	}
	if (!isPlainObject(payload)) return null;

	const subject = payload.subject;
	if (typeof subject !== 'string' || !ACCOUNT_NAME_RE.test(subject)) return null;
	if (subject === reviewer) return null; // self-review; durable rejects

	const rating = payload.rating;
	if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) {
		return null;
	}

	const orderPermlink = payload.order_permlink;
	if (typeof orderPermlink !== 'string' || orderPermlink.length === 0) return null;

	return { reviewer, subject, rating, orderPermlink };
}

/** A chat op located in a head block, narrowed to what we emit.
 *
 *  EXPORTED because the federation fast path (chatFastFederation.ts) delivers
 *  the very same op shape, and must parse it with the very same parser. Two
 *  parsers for one wire format is how the two quietly stop agreeing about what
 *  a valid message is — and the fast path's whole safety argument rests on it
 *  admitting a strict SUBSET of what the durable handler will accept. */
export interface LocatedChatOp {
	readonly signer: string;
	readonly recipient: string;
	readonly ciphertext: string;
	readonly header: Record<string, unknown>;
	readonly clientTag: string;
	/** the order this message is about (plaintext field on the op body),
	 *  or null. The inbox threads by it and the transcript filters on it, so a
	 *  fast-path message that arrived without it would surface in the wrong
	 *  discussion for the ~6s before the durable row replaced it. */
	readonly orderPermlink: string | null;
}

/** The dispatcher's payload nesting cap from the consensus activation time
 *  (MAX_PAYLOAD_DEPTH in dispatcher.ts — not imported: the dispatcher imports
 *  this module's importers; a test pins the two equal). The fast path applies
 *  it at all times: it must stay a strict subset of durable admission. */
export const FAST_PATH_MAX_PAYLOAD_DEPTH = 64;

/**
 * Parse + shape-validate one custom_json op as a chat message. Returns
 * the located op when it is a well-formed, client-tag-carrying chat
 * message we could emit, or null to skip it (not a chat op, malformed,
 * wrong shape, or no client_tag). Pure — no DB, no I/O.
 *
 * The shape checks mirror the durable handler's intake validation so the
 * fast path emits (approximately) the same set the durable pass will
 * persist. It is deliberately NOT a superset: anything the handler would
 * reject on shape, we also reject here.
 */
export function locateChatOp(op: ChainOperation): LocatedChatOp | null {
	const [opName, opBody] = op;
	if (opName !== 'custom_json') return null;
	const body = opBody as Partial<CustomJsonOp> | undefined;
	if (!body || body.id !== CHAT_OP_ID) return null;

	const customOp: CustomJsonOp = {
		required_auths: Array.isArray(body.required_auths) ? body.required_auths : [],
		required_posting_auths: Array.isArray(body.required_posting_auths)
			? body.required_posting_auths
			: [],
		id: body.id,
		json: typeof body.json === 'string' ? body.json : ''
	};

	const signerResult = extractSigner(customOp);
	if (!signerResult.ok) return null;
	const signer = signerResult.signer;

	const payload = parseJsonPayload(customOp);
	if (!isPlainObject(payload)) return null;
	// Text the dispatcher refuses before any handler runs (a NUL, an unpaired
	// surrogate; from the consensus activation time U+FFFE / U+FFFF and nesting
	// past its cap) — the strictest form, always: a message shown and pushed
	// live that the durable pass then refuses is never stored.
	if (
		jsonNestingExceeds(payload, FAST_PATH_MAX_PAYLOAD_DEPTH) ||
		pgSafeDeep(payload) !== payload ||
		hasXmlNoncharacter(payload)
	) {
		return null;
	}

	const recipient = payload.recipient;
	if (typeof recipient !== 'string' || !ACCOUNT_NAME_RE.test(recipient)) return null;
	if (recipient === signer) return null;

	const ciphertext = payload.ciphertext;
	if (typeof ciphertext !== 'string') return null;
	if (ciphertext.length < 1 || ciphertext.length > MAX_CIPHERTEXT_CHARS) return null;
	if (!BASE64_RE.test(ciphertext)) return null;

	if (!isPlainObject(payload.header)) return null;
	// Same serialized-size gate the handler applies to the header jsonb.
	if (!checkJsonbSize(payload.header).ok) return null;

	// mirror the handler's OPTIONAL sender self-copy bound
	// (handlers/chat.ts): self_ciphertext/self_nonce are a pair, and the
	// self-copy is capped exactly like the main ciphertext, so the fast path
	// never provisionally emits a message the durable handler would reject.
	const selfCiphertext = payload.header.self_ciphertext;
	const selfNonce = payload.header.self_nonce;
	if ((selfCiphertext !== undefined) !== (selfNonce !== undefined)) return null;
	if (selfCiphertext !== undefined) {
		if (typeof selfCiphertext !== 'string' || typeof selfNonce !== 'string') return null;
		if (selfCiphertext.length < 1 || selfCiphertext.length > MAX_CIPHERTEXT_CHARS) return null;
		if (!BASE64_RE.test(selfCiphertext) || !BASE64_RE.test(selfNonce)) return null;
	}

	// Client-tag gate (invariant 5): only emit dedupable messages.
	const clientTag = clientTagFromHeader(payload.header);
	if (clientTag === null) return null;

	// Shape-validate only. The DURABLE handler is the authority on whether this
	// permlink names a real order (validateChatOrderPermlink); the fast path just
	// forwards what the signer claimed, and the durable row corrects it if wrong.
	const rawPermlink = (payload as { order_permlink?: unknown }).order_permlink;
	const orderPermlink =
		typeof rawPermlink === 'string' && rawPermlink.length > 0 && rawPermlink.length <= 256
			? rawPermlink
			: null;

	return { signer, recipient, ciphertext, header: payload.header, clientTag, orderPermlink };
}

/** Status snapshot for /v1/health.
 *
 *  v1.7.0 — `enabled` was REMOVED with the config knob it reported (ADR-0051).
 *  A field that can only ever say `true` tells an operator nothing, and an
 *  operator who reads it once and believes fast is optional is worse off than
 *  one who never saw it. What they actually need to know is whether the tailer
 *  is RUNNING and how far behind it is — which `running` and `scannedHead`
 *  already say. */
export interface HeadTailerStatus {
	readonly running: boolean;
	/** Highest head block scanned so far (0 before the first tick). */
	readonly scannedHead: number;
	/** Messages emitted on the fast path since start. */
	readonly emitted: number;
	/** Head-block ops refused because their signature could not be verified
	 *  against the signer's posting key (v1.20.0, E1). */
	readonly unverified: number;
	/** Chat ops emitted after a recheck: their sender's key needed the chain. */
	readonly rechecked?: number;
	readonly lastError: string | null;
	readonly lastErrorAt: Date | null;
}

/** Head stranger-fee checks one tailer queues at most (review A, F8). */
export const FEE_CHECKS_QUEUED = 64;

export class HeadTailer {
	private readonly abort = new AbortController();
	private scannedHead = 0;
	/** The first block of the current unbroken run of scanned blocks (0 until
	 *  the first watermark): head stranger fees need it (review A, F5). */
	private coveredFrom = 0;
	/** Head stranger-fee checks waiting or running (review A, F8): one at a
	 *  time, at most FEE_CHECKS_QUEUED queued — each costs database reads. */
	private feeChain: Promise<unknown> = Promise.resolve();
	private feeQueued = 0;
	private emitted = 0;
	private running = false;
	private lastError: string | null = null;
	private lastErrorAt: Date | null = null;

	/**
	 * Did the op's signer really sign this head-block transaction? (v1.20.0,
	 * E1.) The block comes from ONE RPC endpoint, so its content is that
	 * endpoint's word; the signature is the one part of it that endpoint cannot
	 * fake. main.ts injects the intake's lookup (quorum refresher included);
	 * without one, only a chain-CONFIRMED key on file is trusted.
	 */
	private readonly signedBySigner: TrxSignerCheck;
	/** A block op's signature, three-way (headBlocks.ts). */
	private readonly blockSignature: (trx: unknown, account: string) => Promise<boolean | 'unknown'>;
	/** Head-block ops shown/notified WITHOUT a verifiable signature: refused. */
	private unverified = 0;

	/** Checks a head-block stranger fee's ACTIVE signature (quorum keys). Absent
	 *  → fees are not recognised at the head (the durable path still is). */
	private readonly signedByActive: ActiveSignerCheck | undefined;

	constructor(
		private readonly config: Config,
		private readonly db: Database,
		private readonly blurt: BlurtClient,
		opts: {
			readonly signedBySigner?: TrxSignerCheck;
			/** The three-answer form (block ops need it); derived from
			 *  signedBySigner when only that is given ('unknown' for any no). */
			readonly signerState?: TrxSignerState;
			readonly signedByActive?: ActiveSignerCheck;
		} = {}
	) {
		const state =
			opts.signerState ??
			(opts.signedBySigner !== undefined
				? undefined
				: trxPostingSignatureState(reconciledColumnLookup(db)));
		this.signedBySigner =
			opts.signedBySigner ?? (async (t, a) => (await (state as TrxSignerState)(t, a)) === 'valid');
		const check = this.signedBySigner;
		this.blockSignature =
			state !== undefined
				? async (t, a) => {
						const st = await state(t as never, a);
						return st === 'valid' ? true : st === 'invalid' ? false : 'unknown';
					}
				: async (t, a) => ((await check(t as never, a)) ? true : 'unknown');
		this.signedByActive = opts.signedByActive;
	}

	/** Has the durable path stored this chat transaction already? A failed
	 *  read counts as "yes": nothing is shown live that cannot be checked. */
	private async storedChat(trxId: string): Promise<boolean> {
		try {
			const r = await this.db.query<{ exists: boolean }>(
				'SELECT EXISTS (SELECT 1 FROM chat_messages WHERE source_trx_id = $1) AS exists',
				[trxId]
			);
			return r.rows[0]?.exists === true;
		} catch {
			return true;
		}
	}

	/** Verify, never throwing: a failure to verify is a "no". */
	private async verified(trx: unknown, signer: string): Promise<boolean> {
		try {
			const ok = await this.signedBySigner(trx as never, signer);
			if (!ok) this.unverified++;
			return ok;
		} catch {
			this.unverified++;
			return false;
		}
	}

	getStatus(): HeadTailerStatus {
		return {
			running: this.running,
			scannedHead: this.scannedHead,
			emitted: this.emitted,
			unverified: this.unverified,
			rechecked: this.rechecked,
			lastError: this.lastError,
			lastErrorAt: this.lastErrorAt
		};
	}

	/** Drive the tailer loop. Fire-and-forget from main.ts; resolves on
	 *  stop().
	 *
	 *  v1.7.0 (ADR-0051) — there is no longer an enabled check here. The fast
	 *  path is unconditional: it writes no message state (only notification
	 *  queue rows, see invariant 1), so the worst it can do is fail to make
	 *  things fast, and nobody prefers slow. */
	async run(): Promise<void> {
		log.info('fastpath_start', { interval_ms: this.config.fastPathIntervalMs });
		this.running = true;

		// Initialise the watermark to the CURRENT head so we only tail
		// NEW blocks going forward. History + the LIB..head startup
		// window are covered by the SSE snapshot and the durable path;
		// backfilling here would just duplicate them (client dedupes
		// anyway, but there's no reason to spend the fetches).
		try {
			const dgp = await this.blurt.getDynamicGlobalProperties();
			this.scannedHead = dgp.head_block_number;
			this.coveredFrom = dgp.head_block_number + 1;
		} catch (err) {
			// Couldn't read the head at startup — start from 0 and let
			// the first successful tick establish the watermark (it will
			// skip-ahead via MAX_CATCHUP rather than scan from genesis).
			this.recordError(err);
		}

		// FIXED RATE (v1.21.14 audit, S-H4): the next tick is due one interval
		// after this one STARTED, not after it ended. Sleeping a full interval
		// after a tick that itself took a few RPC round trips added the tick's
		// length to every message's worst case.
		let nextDue = Date.now() + this.config.fastPathIntervalMs;
		while (!this.abort.signal.aborted) {
			await sleep(Math.max(0, nextDue - Date.now()), this.abort.signal);
			if (this.abort.signal.aborted) break;
			nextDue = Date.now() + this.config.fastPathIntervalMs;
			try {
				await this.tick();
				this.lastError = null;
			} catch (err) {
				// Never let a bad tick escape — the durable poller must
				// stay unaffected. Log and retry next interval.
				this.recordError(err);
			}
		}

		this.running = false;
		log.info('fastpath_stopped');
	}

	/** One scan of the head delta. */
	/** Ticks since the head was last read (see `tick`). */
	private ticksSinceHeadRead = 0;

	private async tick(): Promise<void> {
		// THE NEXT BLOCK FIRST (v1.21.14 full chat audit, S-H4). Asking for the
		// head number and then for the block cost two RPC round trips before a
		// message could be shown, and on a node that reads its chain over a
		// hidden service a round trip is most of a second. The block after the
		// watermark is asked for directly: when it exists, its messages are
		// emitted one round trip sooner; when it does not, the tick is over
		// without reading the head at all. The head is still read after a block
		// is found (catch-up, skip-ahead) and every HEAD_READ_EVERY_TICKS idle
		// ticks (a chain that shortened under us).
		if (this.scannedHead > 0) {
			const next = this.scannedHead + 1;
			const block = await this.blurt.getBlock(next);
			if (block) {
				await this.scanBlock(block, next);
				this.scannedHead = next;
			} else if (++this.ticksSinceHeadRead < HEAD_READ_EVERY_TICKS) {
				return;
			}
		}
		this.ticksSinceHeadRead = 0;

		const dgp = await this.blurt.getDynamicGlobalProperties();
		const head = dgp.head_block_number;

		// First successful tick after a startup DGP failure: establish
		// the watermark without scanning back to genesis.
		if (this.scannedHead === 0) {
			this.scannedHead = head;
			this.coveredFrom = head + 1;
			return;
		}

		// Reorg / no-progress: head at or below our watermark. Snap the
		// watermark down to the new head (a shortened chain) and wait for
		// forward progress. We don't re-scan — durable is the source of
		// truth, and the client dedupes any message we re-emit later.
		if (head <= this.scannedHead) {
			if (head < this.scannedHead) {
				log.warn('head_regressed', { from: this.scannedHead, to: head });
				this.scannedHead = head;
			}
			return;
		}

		// Bound the catch-up: if we're far behind, skip ahead. The
		// skipped blocks' messages still arrive via the durable path.
		let from = this.scannedHead + 1;
		if (head - from + 1 > MAX_CATCHUP_BLOCKS) {
			const skipTo = head - MAX_CATCHUP_BLOCKS + 1;
			log.warn('fastpath_skip_ahead', { from, skip_to: skipTo, head });
			from = skipTo;
			this.coveredFrom = skipTo;
		}

		for (let n = from; n <= head && !this.abort.signal.aborted; n++) {
			const block = await this.blurt.getBlock(n);
			if (!block) {
				// Node hasn't served this head block yet — stop this tick
				// at the last contiguous block we DID scan, and retry the
				// gap next interval. Advancing the watermark past a hole
				// would silently drop that block's messages from the fast
				// path (they'd still arrive durably, but we prefer not to).
				this.scannedHead = n - 1;
				return;
			}
			await this.scanBlock(block, n);
			this.scannedHead = n;
		}
	}

	/** Extract, validate, block-check, and emit chat ops from one block. */
	private async scanBlock(block: BlockHeader, blockNum = 0): Promise<void> {
		// Head-block timestamps are UTC; normalise like the dispatcher.
		const createdAt = blockTimeOf(block.timestamp);
		// Not a head block (see HEAD_BLOCK_MAX_SKEW_MS): nothing in it is live.
		if (
			!Number.isFinite(createdAt.getTime()) ||
			Math.abs(Date.now() - createdAt.getTime()) > HEAD_BLOCK_MAX_SKEW_MS
		) {
			return;
		}

		// The block's BLOCK ops first, before any of its chat ops (v1.21.14
		// review A, F7): the durable path applies them first too
		// (sortOpsForAdmission), so a message placed earlier in the same block
		// than its recipient's block of the sender is refused there — and was
		// announced here. A transaction's signature is checked once per account,
		// not once per op (review A, F6: 400 block ops in one transaction cost
		// 400 recoveries, ~1.4 s of the tailer on every instance).
		for (const trx of block.transactions) {
			if (!trx || !trxFreshAt(trx, createdAt)) continue;
			const memo = new Map<string, Promise<boolean | 'unknown'>>();
			const once = (t: unknown, a: string): Promise<boolean | 'unknown'> => {
				let r = memo.get(a);
				if (r === undefined) {
					r = this.blockSignature(t, a);
					memo.set(a, r);
				}
				return r;
			};
			for (const op of trx.operations) {
				if (!op || op[0] !== 'custom_json') continue;
				const b = await noteHeadBlockOp(trx, op as readonly [string, unknown], once);
				// The blocker's key needs the chain, or may have just been rotated:
				// looked at again (finding 7).
				if (b === 'pending' || b === 'unverified')
					this.scheduleBlockRecheck(trx, op as readonly [string, unknown], 0);
			}
		}

		for (let ti = 0; ti < block.transactions.length; ti++) {
			const trx = block.transactions[ti];
			if (!trx) continue;
			// A replayed old transaction: signed, but not new (see trxFreshAt).
			if (!trxFreshAt(trx, createdAt)) {
				continue;
			}
			// The transaction's id, recomputed from its content (VT1-9). The
			// block's `transaction_ids` are the serving node's word: under an id
			// of its choosing, a message already stored or already delivered on
			// the fast path was shown live again, and its push dedupe missed.
			// Every dedupe and notify key below is this one.
			const trxId = transactionIdOf(trx);
			if (trxId === null) continue;
			for (const op of trx.operations) {
				if (!op) continue;

				// (Block ops seen at the head — S-L2 — were recorded above, before
				// any op of this block.)

				// A stranger fee seen at the head (S-H3): recognised in the
				// background — the tailer never waits on the chain — so the paid
				// first message that follows reaches the inbox fast.
				const signedByActive = this.signedByActive;
				if (
					signedByActive !== undefined &&
					looksLikeStrangerFeeOp(op) &&
					this.feeQueued < FEE_CHECKS_QUEUED
				) {
					this.feeQueued++;
					const ctx = {
						blockNum,
						blockTime: createdAt,
						feeRecipient: this.config.feeRecipient,
						feeTolerance: this.config.feeTolerance,
						trxId,
						coveredFrom: this.coveredFrom
					};
					this.feeChain = this.feeChain
						.then(() =>
							noteHeadStrangerFee(
								this.db,
								trx,
								op as readonly [string, unknown],
								ctx,
								signedByActive
							)
						)
						.catch(() => undefined)
						.finally(() => {
							this.feeQueued--;
						});
				}

				// v1.5.5 fastfeedback — a 4-star review produced no notification
				// at all, let alone within 6 seconds. Only chat had a head-block path, so a
				// review notification could never beat the durable ~60s. Same
				// shape as the chat fast path: a strict SUBSET of durable
				// admission, deduped with the durable enqueue on the trx id.
				// v1.7.0 (ADR-0051) — order status transitions seen at head. Emit
				// only; the durable poller remains the sole writer. See
				// locateOrderStatusOp for why exactly two op ids qualify.
				const orderOp = locateOrderStatusOp(op);
				if (orderOp !== null) {
					// E1: an order disappears from every open orderbook on this
					// signal, so it must be the owner's signal, not a node's.
					const owner = orderOp.orderId.slice(0, orderOp.orderId.indexOf('/'));
					if (!(await this.verified(trx, owner))) {
						continue;
					}
					if (orderOp.kind === 'back') orderbookEventBus.forgetInTrade(orderOp.orderId);
					else orderbookEventBus.emitProvisional({ orderId: orderOp.orderId, kind: orderOp.kind });
					this.emitted++;
					continue;
				}

				const feedbackOp = locateFeedbackOp(op);
				if (feedbackOp !== null) {
					if (await this.verified(trx, feedbackOp.reviewer)) {
						await this.maybeFastFeedbackNotify(feedbackOp, trxId, createdAt);
					}
					continue;
				}

				const located = locateChatOp(op);
				if (located === null) continue;

				// Invariant 4: enforce the block list (recipient blocked
				// sender → drop). Same query the durable handler runs.
				let blocked: boolean;
				try {
					blocked = await this.recipientBlockedSender(located.recipient, located.signer);
				} catch (err) {
					// A block-check DB failure must FAIL CLOSED for the
					// fast path — if we can't confirm the sender isn't
					// blocked, we don't emit (the durable path will
					// deliver it once irreversible, with its own check).
					log.warn('block_check_failed', {}, err);
					continue;
				}
				if (blocked) {
					// Held back only while a head block's signature is checked: looked
					// at again once that is settled (an unverifiable block must not
					// cost the message its fast delivery).
					if (headBlockPending(located.recipient, located.signer))
						this.scheduleRecheck({ trx, located, trxId, createdAt, attempt: 0 });
					continue;
				}

				const lo = located.signer < located.recipient ? located.signer : located.recipient;
				const hi = located.signer < located.recipient ? located.recipient : located.signer;
				// evaluate the SAFE-SUBSET gate ONCE, here, and use
				// the single answer for BOTH the fast Web Push and whether this
				// event may be replayed into a later-opened chatroom. Two
				// independent evaluations of "is this sender established?" is
				// exactly the drift chatGates.ts exists to prevent.

				// Already delivered on the fast path — by our own broadcast relay
				// (both parties on this instance) or by a peer's push — so emitting
				// it again would be a second copy of a message the recipient has
				// had for seconds. The client collapses duplicates by client_tag, so
				// this was never visible; it was simply wasted work and doubled SSE
				// traffic on the transport where bytes are dearest.
				//
				// The ledger records only messages that were genuinely EMITTED, so a
				// fast attempt that was dropped or could not evaluate its gate does
				// not suppress this one. See fastEmitLedger.ts.
				if (wasFastEmitted(trxId)) {
					continue;
				}
				// Already stored by the durable path: an old message, not news.
				if (await this.storedChat(trxId)) {
					continue;
				}

				// E1 (v1.20.0): the op NAMES its signer; only the signature proves
				// it. Checked after the cheap skips, so a message the fast path
				// already delivered costs no key recovery, and BEFORE the notify
				// gate, which counts what it lets through (fastNotifyGate.ts): an
				// op nobody has proved must not count against its pair (independent
				// review 2, finding 1). Unverifiable here (unknown or unconfirmed
				// key, a rotation not yet recorded) means not shown LIVE from this
				// block YET: the lookup has started a background chain read of the
				// key, and the message is looked at again once it has had time to
				// answer (v1.21.14 audit, S-M4 — it used to be dropped for good, so
				// a new account's first message waited out the durable poller).
				if (!(await this.verified(trx, located.signer))) {
					this.scheduleRecheck({ trx, located, trxId, createdAt, attempt: 0 });
					continue;
				}

				const fastAllowed = await this.fastNotifyAllowed(located, createdAt);

				// ASKED AGAIN, on purpose. The checks above read the database and
				// recover a key, and this loop yields at them — which is long enough
				// for a peer's push of this very transaction to arrive, verify, emit
				// and record itself in the window between the first check and here.
				// Re-reading immediately before the emit closes that window; the
				// earlier check stays because it saves the work entirely in the
				// common case, which is that the fast path got there first.
				if (wasFastEmitted(trxId)) {
					continue;
				}

				chatEventBus.emitFast({
					lo,
					hi,
					sender: located.signer,
					recipient: located.recipient,
					ciphertext: located.ciphertext,
					header: located.header,
					createdAt,
					clientTag: located.clientTag,
					orderPermlink: located.orderPermlink,
					// Ungated messages still stream LIVE to an open chatroom (as
					// they always have); they're just never replayed into a fresh
					// snapshot, since the durable path may still reject them.
					replayable: fastAllowed
				});
				this.emitted++;

				// fast Web Push for this (already block-passed) message.
				// Gated to a SAFE SUBSET of durable admission so a first-contact
				// stranger is never fast-notified.
				if (fastAllowed) {
					await this.maybeFastNotify(located, trxId, createdAt);
				} else {
					this.park(located, trxId, createdAt);
				}
			}
		}
	}

	/** A message the gate refused waits briefly for its stranger fee, which
	 *  may be recognised a moment later (S-H3, parkedFirstContacts.ts). */
	private park(located: LocatedChatOp, trxId: string, createdAt: Date): void {
		parkFirstContact({
			located,
			trxId,
			createdAt,
			gateAt: createdAt,
			blocked: (l) => this.recipientBlockedSender(l.recipient, l.signer),
			gate: (l, at) => this.fastNotifyAllowed(l, at),
			notify: (l, id, at) => this.maybeFastNotify(l, id, at)
		});
	}

	/** Chat ops whose signature could not be checked yet, waiting for the key. */
	private readonly rechecks = new Set<NodeJS.Timeout>();
	private rechecked = 0;

	/** Look at a head-block chat op again after its sender's key read has had
	 *  time to answer (S-M4). Bounded: RECHECK_DELAYS_MS attempts per op,
	 *  RECHECK_MAX ops waiting at once. */
	private scheduleRecheck(item: PendingRecheck): void {
		const delay = RECHECK_DELAYS_MS[item.attempt];
		if (delay === undefined || this.rechecks.size >= RECHECK_MAX) return;
		const timer = setTimeout(() => {
			this.rechecks.delete(timer);
			void this.recheck(item);
		}, delay);
		timer.unref?.();
		this.rechecks.add(timer);
	}

	/** A head block whose blocker's key needed the chain, looked at again on the
	 *  same schedule (independent review of the audit fixes, finding 7). */
	private scheduleBlockRecheck(
		trx: unknown,
		op: readonly [string, unknown],
		attempt: number
	): void {
		const delay = RECHECK_DELAYS_MS[attempt];
		if (delay === undefined || this.rechecks.size >= RECHECK_MAX) return;
		const timer = setTimeout(() => {
			this.rechecks.delete(timer);
			if (this.abort.signal.aborted) return;
			const final = attempt + 1 >= RECHECK_DELAYS_MS.length;
			void noteHeadBlockOp(trx as never, op, (t, a) => this.blockSignature(t, a), Date.now(), {
				final
			}).then((r) => {
				if (r === 'pending' || r === 'unverified') this.scheduleBlockRecheck(trx, op, attempt + 1);
			});
		}, delay);
		timer.unref?.();
		this.rechecks.add(timer);
	}

	private async recheck(item: PendingRecheck): Promise<void> {
		if (this.abort.signal.aborted) return;
		const { trx, located, trxId, createdAt } = item;
		try {
			if (wasFastEmitted(trxId) || (await this.storedChat(trxId))) return;
			if (await this.recipientBlockedSender(located.recipient, located.signer)) {
				// Still pending: keep looking (the hold itself ends within
				// HEAD_BLOCK_PENDING_MS, so this stops).
				if (headBlockPending(located.recipient, located.signer))
					this.scheduleRecheck({
						...item,
						attempt: Math.min(item.attempt + 1, RECHECK_DELAYS_MS.length - 1)
					});
				return;
			}
			if (!(await this.verified(trx, located.signer))) {
				this.scheduleRecheck({ ...item, attempt: item.attempt + 1 });
				return;
			}
			const fastAllowed = await this.fastNotifyAllowed(located, createdAt);
			if (wasFastEmitted(trxId)) return;
			const lo = located.signer < located.recipient ? located.signer : located.recipient;
			const hi = located.signer < located.recipient ? located.recipient : located.signer;
			chatEventBus.emitFast({
				lo,
				hi,
				sender: located.signer,
				recipient: located.recipient,
				ciphertext: located.ciphertext,
				header: located.header,
				createdAt,
				clientTag: located.clientTag,
				orderPermlink: located.orderPermlink,
				replayable: fastAllowed
			});
			this.emitted++;
			this.rechecked++;
			if (fastAllowed) await this.maybeFastNotify(located, trxId, createdAt);
			else this.park(located, trxId, createdAt);
		} catch (err) {
			// Never let a recheck escape; the durable path still delivers.
			log.warn('fastpath_recheck_failed', {}, err);
		}
	}

	/** the SAFE-SUBSET gate, evaluated ONCE per message.
	 *
	 *  True iff this already-block-passed message is clearly allowed: the order
	 *  tag (if any) names a real order owned by a party, AND either the two have
	 *  an established conversation or this is a response to the recipient's live
	 *  order. A strict SUBSET of durable admission — a first-contact stranger
	 *  (whom the durable stranger-fee gate would gate) never passes, so neither
	 *  the fast push nor snapshot replay can become a spam vector.
	 *
	 *  Extracted in v1.5.5 because the answer now drives TWO things — the push
	 *  AND replayability — and evaluating "is this sender established?" twice is
	 *  how the two silently drift apart. Non-fatal: on error, deny (the durable
	 *  path still delivers, just at its own pace). */
	private async fastNotifyAllowed(located: LocatedChatOp, createdAt: Date): Promise<boolean> {
		try {
			// ONE gate, shared with the federation intake.
			// The two used to be copies, and both let the "recent
			// outbound" shortcut answer before the order tag was validated — so
			// a tag the durable handler rejects outright could still notify and
			// be replayed. See fastNotifyGate.ts. Block time is the admission
			// clock here, exactly as the durable handler uses it.
			return await fastChatNotifyAllowed(this.db, located, createdAt);
		} catch (err) {
			// No account names in the log (v1.21.14 full chat audit, S-L6): who
			// messaged whom is exactly what the chat design keeps off disk.
			log.warn('fast_gate_failed', { err: String((err as Error)?.message ?? err) });
			return false;
		}
	}

	/** enqueue a fast chat Web Push for an already-block-passed message
	 *  whose safe-subset gate has ALREADY passed (see fastNotifyAllowed — the
	 *  caller evaluates it once and shares the answer with snapshot replay).
	 *  Dedup on the trx id collapses this with the durable enqueue to exactly
	 *  one notification. Non-fatal. */
	private async maybeFastNotify(
		located: LocatedChatOp,
		trxId: string,
		createdAt: Date
	): Promise<void> {
		try {
			await enqueueChatPush(this.db, {
				recipient: located.recipient,
				sender: located.signer,
				orderPermlink: located.orderPermlink,
				sourceTrxId: trxId,
				eventAt: createdAt
			});
		} catch (err) {
			log.warn('fast_notify_failed', { err: String((err as Error)?.message ?? err) });
		}
	}

	/** v1.5.5 fastfeedback — notify a review's SUBJECT within ~5s instead of the
	 *  durable ~60s.
	 *
	 *  GATED to a strict SUBSET of durable admission, for the same reason the
	 *  chat fast path is: anyone can broadcast a `morphit_feedback_v1` op, and
	 *  the durable handler will happily reject it — but a notification already
	 *  sent cannot be recalled. Without a gate, a stranger could spam review
	 *  notifications with ops that never index. So we re-check, cheaply, the
	 *  three things that actually decide admission:
	 *
	 *    1. the cited order exists, is owned by one of the two parties, and its
	 *       listing fee is VERIFIED — the economic cost that makes a fake review
	 *       expensive;
	 *    2. the pair clears the PROVABLE-COUNTERPARTY bar (shared impl in
	 *       chatGates — the same one the durable handler and order-completion
	 *       use); and
	 *    3. no review already exists for (reviewer, subject, order) — otherwise
	 *       a re-broadcast the durable path rejects as duplicate would still
	 *       fire a fresh notification.
	 *
	 *  Anything the durable handler additionally rejects (comment charset,
	 *  length) only costs a notification for a review that then doesn't appear —
	 *  bounded, and only reachable by an established counterparty paying an op
	 *  fee per attempt.
	 *
	 *  Non-fatal: on any error we simply don't fast-notify; the durable handler
	 *  still enqueues, deduped on the same trx id. */
	private async maybeFastFeedbackNotify(
		fb: LocatedFeedbackOp,
		trxId: string,
		createdAt: Date
	): Promise<void> {
		try {
			const allowed = await this.fastFeedbackAllowed(fb, createdAt);
			if (!allowed) return;
			await enqueueFeedbackPush(this.db, {
				subject: fb.subject,
				reviewer: fb.reviewer,
				rating: fb.rating,
				sourceTrxId: trxId,
				eventAt: createdAt
			});
		} catch (err) {
			log.warn('fast_feedback_notify_failed', {
				subject: fb.subject,
				err: String((err as Error)?.message ?? err)
			});
		}
	}

	/** The strict-subset admission check for fastfeedback. See
	 *  maybeFastFeedbackNotify for the rationale. */
	private async fastFeedbackAllowed(fb: LocatedFeedbackOp, createdAt: Date): Promise<boolean> {
		// 1. Fee-verified order citation owned by one of the two parties. Same
		//    shape as the durable handler's citation gate.
		//    THE durable handler's predicate, not a
		//    copy of it: the copy here also accepted 'verified_by_attestation',
		//    so a review the durable path rejects still notified — and, never
		//    indexed, it could be re-sent without the duplicate check below
		//    ever stopping it.
		const cited = await reviewCitesFeePaidOrder(this.db, {
			permlink: fb.orderPermlink,
			subject: fb.subject,
			reviewer: fb.reviewer,
			// Always the stricter rule: the fast path admits a subset of what the
			// durable handler will.
			pairBound: true,
			asOf: createdAt
		});
		if (!cited) return false;

		// 3. Duplicate — a re-broadcast the durable path rejects must not
		//    re-notify. (Checked before the heavier conformance query.)
		const dup = await this.db.query<{ exists: boolean }>(
			`SELECT EXISTS (
			   SELECT 1 FROM feedback
			    WHERE reviewer = $1 AND subject = $2 AND order_permlink = $3
			 ) AS exists`,
			[fb.reviewer, fb.subject, fb.orderPermlink]
		);
		if (dup.rows[0]?.exists === true) return false;

		// 2. The provable-counterparty bar — ONE shared implementation with the
		//    durable review gate and order-completion (chatGates), so the fast
		//    path can never quietly admit what the durable path refuses.
		//    With the v1.24.12 transfer proof (from its activation time).
		return hasProvenCounterparty(this.db, {
			a: fb.reviewer,
			b: fb.subject,
			asOf: createdAt,
			orderPermlink: fb.orderPermlink ?? null
		});
	}

	/** SAME block-list check the durable chat handler runs. Returns true
	 *  when `recipient` has an active block against `sender`. */
	private async recipientBlockedSender(recipient: string, sender: string): Promise<boolean> {
		// A block the durable list does not have yet (S-L2, headBlocks.ts).
		if (headBlocked(recipient, sender)) return true;
		const res = await this.db.query<{ exists: boolean }>(
			`SELECT EXISTS (
			   SELECT 1 FROM blocks
			    WHERE blocker = $1 AND blocked = $2 AND state = 'blocked'
			 ) AS exists`,
			[recipient, sender]
		);
		return res.rows[0]?.exists === true;
	}

	private recordError(err: unknown): void {
		this.lastError = err instanceof Error ? err.message : String(err);
		this.lastErrorAt = new Date();
		log.warn('tick_failed', {}, err);
	}

	/** Ask the loop to stop at the next safe boundary. */
	stop(): void {
		this.abort.abort();
		for (const t of this.rechecks) clearTimeout(t);
		this.rechecks.clear();
	}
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
