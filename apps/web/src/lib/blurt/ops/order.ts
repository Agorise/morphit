/**
 * Morphit — order broadcaster.
 *
 * Composes the full posting flow:
 *
 *   1. Generate a permlink (random within the user's namespace)
 *   2. Build the morphit_order_v1 payload
 *   3. Compute the Sybil fee + BLURT amount
 *   4. Broadcast the 2-op transaction (custom_json + transfer)
 *      via sign.ts's broadcastOrderWithFee primitive
 *
 * The caller is expected to have already:
 *   - validated the form input
 *   - fetched the user's current Sybil tier from the indexer
 *     (GET /v1/orders/:account, count orders matching the ADR-0009
 *     §4 definition, pass nth = count + 1)
 *   - fetched a fresh BLURT/USD price via $lib/prices
 *   - JIT-unlocked the active key via useActiveKey()
 *
 * Returns the result from the chain plus the permlink so the
 * UI can route to the new order's detail view.
 */

import { getUserBlurtAccount, BroadcastError } from '$blurt/ops/profile';
import { assertKeyControlsAccount, resolveBroadcastAccount } from '../accountBinding';
import { OP_IDS } from '$net/config';
import { externalTxidRequired } from '$lib/orders/btcFeeMode';
import type { LiveIdentity } from '$crypto/keygen';
import type { Transaction, SignedTransaction } from '@beblurt/dblurt';

import { FEE_RECIPIENT, computeFee, feeMemoFor, feeTransfersFor, type FeeQuote } from '$lib/orders/fee';
import {
	buildOrderPayload,
	makeOrderPermlink,
	PERMLINK_RE,
	type OrderFormInput,
	type OrderPayload
} from '$lib/orders/payload';

export interface BroadcastOrderResult {
	readonly block_num: number;
	readonly trx_id: string;
	readonly permlink: string;
	/** Present only when feeMethod='blurt' (fee was actually
	 *  paid). Waived and btc/xmr orders have no quote. */
	readonly feeQuote: FeeQuote | null;
	readonly feeMethod: 'blurt' | 'waived_first_buy' | 'btc' | 'xmr';
	/** v1.7.0 — the payload that actually went on chain.
	 *
	 *  Returned so a caller can stage an optimistic copy of the order
	 *  (`pendingOrders`, "fastpostorder") from EXACTLY what was broadcast rather
	 *  than re-deriving it from the form. Re-deriving would mean two independent
	 *  paths from `OrderFormInput` to a rendered card, and the day one grew a
	 *  normalisation the other didn't, the optimistic card would quietly disagree
	 *  with the chain — surfacing ~60s later as the durable row "changing" the
	 *  user's order. One derivation, no disagreement. */
	readonly payload: OrderPayload;
}

/**
 * Broadcast a new order with atomic fee transfer.
 *
 * @param live            Session LiveIdentity (posting key lives here)
 * @param activePriv      Active-key raw scalar from useActiveKey(). Caller
 *                        passes the scalar returned inside the useActiveKey
 *                        callback; useActiveKey wipes it when the callback
 *                        resolves or throws. Pass null for waived orders.
 * @param input           Validated form input; input.feeMethod drives which
 *                        code path runs.
 * @param nth             Sybil tier (1-indexed) for fee computation
 *                        (BLURT path only — unused for waived).
 * @param baseBlurt       Operator's configured base fee per listing in BLURT,
 *                        as reported by /v1/listing-fee. The frontend reads
 *                        this from the indexer rather than bundling a
 *                        constant so a federation operator can tune their
 *                        fee without forking the frontend.
 */
/**
 * Broadcast a new order.  Posts the custom_json with the
 * morphit_order op id and (for BLURT fee path) a sibling
 * transfer op carrying the listing fee.
 *
 * Phase F.5 audit fix (F-18) — for the BLURT fee path the
 * caller passes a `signCallback` rather than the raw active-key
 * scalar.  The caller wraps `useActiveKey` around the
 * construction of the callback so the active key lives only for
 * the duration of the synchronous signing call.  Network
 * roundtrip happens AFTER the key is wiped.
 *
 * @param signCallback   For BLURT fee path: a function that
 *                       takes an unsigned Transaction and returns
 *                       a fully-signed SignedTransaction (with
 *                       both posting and active signatures).
 *                       Caller is responsible for invoking this
 *                       inside a useActiveKey closure.  Pass null
 *                       for waived/btc/xmr paths.
 */
export async function broadcastNewOrder(
	live: LiveIdentity,
	signCallback: ((tx: Transaction) => SignedTransaction | Promise<SignedTransaction>) | null,
	input: OrderFormInput,
	nth: number,
	baseBlurt: number,
	/** the Blurt account this instance's operator collects BLURT fees
	 *  in (from `$instance.fee_recipient`). Defaults to the canonical treasury
	 *  so callers that don't pass it stay correct on the canonical deployment. */
	feeRecipient: string = FEE_RECIPIENT
): Promise<BroadcastOrderResult> {
	const hint = getUserBlurtAccount();
	if (!hint) {
		throw new BroadcastError('no_account', 'You need a Blurt account before posting an order.');
	}
	// the BLURT-fee path builds its own 2-op transaction (custom_json with
	// `required_auths: [account]`, plus the fee transfers) and never passes through
	// broadcastCustomJson's binding. It moves MONEY, so it gets the same rule: the
	// account is resolved from the signing key, not from an origin-wide
	// localStorage value another tab can overwrite. See accountBinding.ts.
	const account = await resolveBroadcastAccount(live, hint);
	// Prove the session key really is an authority on this account BEFORE any
	// money moves. Every other order path reaches this check inside
	// `broadcastCustomJson`, but the BLURT-fee path below signs with the ACTIVE
	// key and broadcasts a prepared transaction directly, so it would otherwise
	// skip it entirely. That matters more since v1.8.10: `resolveBroadcastAccount`
	// now falls back to the user-supplied hint for pre-fork accounts that neither
	// reverse index can see, and this forward check against the account's real
	// on-chain authority is what makes that fallback safe. Without it, a wrong
	// hint here would be caught only by the chain — after the user had already
	// approved a fee transfer, and in language nobody can act on.
	await assertKeyControlsAccount(live, account);

	const feeMethod = input.feeMethod ?? 'blurt';
	// v1.20.0 (MK-H2) — a bound XMR fee was paid for THIS permlink and account
	// (the fee address depends on both), so the order must be posted under
	// exactly those: a different permlink or account would make the payment
	// count for nothing.
	if (input.permlink !== undefined && (!PERMLINK_RE.test(input.permlink) || input.permlink.length > 32)) {
		throw new Error(`invalid pre-chosen permlink: ${input.permlink}`);
	}
	if (input.xmrBoundAccount !== undefined && input.xmrBoundAccount !== account) {
		throw new BroadcastError(
			'key_mismatch',
			`The Monero fee was paid for @${input.xmrBoundAccount}, but this key signs for @${account}. Sign in as @${input.xmrBoundAccount} to post this listing.`
		);
	}
	const permlink = input.permlink ?? makeOrderPermlink(input.side, input.asset, input.fiatCurrency);
	const payload = buildOrderPayload(permlink, input);

	// ─── ADR-0011 waived-first-buy path ───────────────────────────
	// No sibling transfer op. Just the custom_json with
	// fee_method='waived_first_buy'. Active key not required since
	// we're only signing with posting authority.
	if (feeMethod === 'waived_first_buy') {
		const { broadcastCustomJson } = await import('$blurt/sign');
		const result = await broadcastCustomJson(live, OP_IDS.order, payload, account);
		return {
			block_num: result.block_num,
			trx_id: result.trx_id,
			permlink,
			feeQuote: null,
			feeMethod: 'waived_first_buy',
			payload
		};
	}

	// ─── ADR-0011 sub-phase 4b: BTC/XMR paths ─────────────────────
	// The fee payment happened off-chain (Bitcoin or Monero), so
	// there's no sibling transfer op on Blurt. Only the custom_json
	// with fee_method + external_tx_id is broadcast. Posting key
	// is sufficient; no active-key unlock needed.
	if (feeMethod === 'btc' || feeMethod === 'xmr') {
		// v1.20.0 (MK-H2): a BTC order in per-order-address mode carries no
		// txid (it is paid after posting, to its own address).
		if (
			externalTxidRequired(feeMethod, input.btcFeeAddressMode) &&
			(!input.externalTxId || input.externalTxId.length === 0)
		) {
			throw new BroadcastError(
				'missing_external_tx_id',
				'external transaction id required for btc/xmr orders'
			);
		}
		const { broadcastCustomJson } = await import('$blurt/sign');
		const result = await broadcastCustomJson(live, OP_IDS.order, payload, account);
		return {
			block_num: result.block_num,
			trx_id: result.trx_id,
			permlink,
			feeQuote: null,
			feeMethod,
			payload
		};
	}

	// ─── BLURT fee path (Phase F.5 — split sign + broadcast) ──────
	if (signCallback === null) {
		throw new BroadcastError('locked', 'Unlock your active key to pay the listing fee.');
	}

	const feeQuote = computeFee(nth, baseBlurt);
	const memo = feeMemoFor(permlink);

	// split the fee at payment time: 90% to the instance's fee
	// recipient + 10% to the canonical treasury (or a single 100% transfer when
	// the recipient IS canonical / fell back to it). `feeRecipient` is already
	// resolved by the caller from /v1/instance.
	const feeTransfers = feeTransfersFor(feeQuote.blurtAmount, feeRecipient, FEE_RECIPIENT, account);

	const [{ prepareUnsignedOrderWithFee }, { payOnce }] = await Promise.all([
		import('$blurt/sign'),
		import('$blurt/payOnce')
	]);

	// The same order (its content, not its random permlink) is paid for once: a
	// second try after a lost answer first asks what became of the first. An
	// order the user changed meanwhile is another one.
	const sameOrder = `order:${account}:${JSON.stringify({ ...payload, permlink: '' })}`;
	return payOnce(sameOrder, async () => {
		// 1. Prepare unsigned tx (network call, no key in scope).
		const unsigned = await prepareUnsignedOrderWithFee(
			OP_IDS.order,
			payload,
			account,
			feeTransfers,
			memo
		);
		// 2. Sign via callback.  Caller's useActiveKey wraps this;
		//    the active key is wiped immediately after.
		const signed = await signCallback(unsigned);
		// 3. payOnce broadcasts — no keys in scope.
		return { signed, result: { permlink, feeQuote, feeMethod: 'blurt' as const, payload } };
	});
}

/**
 * Broadcast a REPLACEMENT for an existing order. The payload is
 * identical in shape to the create op, but the permlink must
 * match the original (that's how the indexer knows which order
 * to update).
 *
 * Replace is free — no fee is charged, since the user already
 * paid for the original listing. The indexer rejects
 * replacements older than 15 minutes from the original's block
 * time (ADR-0001 + ADR-0009; window extended from 3 to 15
 * minutes 2026-05-07 per ADR-0001 Amendment).
 */
export async function broadcastOrderReplace(
	live: LiveIdentity,
	permlink: string,
	input: OrderFormInput
): Promise<{ block_num: number; trx_id: string; permlink: string }> {
	const account = getUserBlurtAccount();
	if (!account) {
		throw new BroadcastError('no_account', 'No Blurt account registered.');
	}
	// Replace uses the posting key only — no fee transfer, so no
	// active key needed. Use the single-op primitive.
	const { broadcastCustomJson } = await import('$blurt/sign');
	const payload = buildOrderPayload(permlink, input);
	const result = await broadcastCustomJson(live, OP_IDS.orderReplace, payload, account);
	return { ...result, permlink };
}

/**
 * Broadcast a CANCEL for an existing order. Payload is just the
 * permlink; the indexer's handler marks the matching row as
 * `status='cancelled'`. Posting-key only — no fee, no active-key
 * unlock.
 *
 * Cancellation is irreversible but not lossy: the listing fee
 * was already paid and isn't refundable. A cancelled order
 * disappears from the public orderbook; the owner still sees it
 * in /v1/orders/:account.
 */
export async function broadcastOrderCancel(
	live: LiveIdentity,
	permlink: string
): Promise<{ block_num: number; trx_id: string; permlink: string }> {
	const account = getUserBlurtAccount();
	if (!account) {
		throw new BroadcastError('no_account', 'No Blurt account registered.');
	}
	const { broadcastCustomJson } = await import('$blurt/sign');
	const result = await broadcastCustomJson(live, OP_IDS.orderCancel, { permlink }, account);
	return { ...result, permlink };
}

/**
 * Broadcast a `morphit_order_complete_v1` op (v1.5.0). The seller
 * posts this once a trade's payment is confirmed — automatically
 * the moment their client verifies the payment on-chain, or via
 * the manual "Mark as complete" action for off-chain settlements.
 * A completed order leaves the public orderbook (indexer flips
 * status live→completed); the owner still sees it in
 * /v1/orders/:account. Only the order OWNER can complete it, so a
 * buyer cannot grief a listing off the book.
 *
 * v1.5.5 — `counterparty` (optional): who the owner traded WITH. Pass it
 * whenever the client knows (it reads the peer out of the chat the trade
 * happened in). Without it, ONLY the owner is credited the completed trade:
 * the counterparty owns no order of their own, so they'd read "0 trades"
 * forever however many trades they completed. Omitted → the indexer stores
 * NULL and the owner still gets their own credit, so older clients degrade
 * cleanly and the payload stays backward-compatible.
 */
export async function broadcastOrderComplete(
	live: LiveIdentity,
	permlink: string,
	counterparty?: string
): Promise<{ block_num: number; trx_id: string; permlink: string }> {
	const account = getUserBlurtAccount();
	if (!account) {
		throw new BroadcastError('no_account', 'No Blurt account registered.');
	}
	const { broadcastCustomJson } = await import('$blurt/sign');
	// Never name yourself — the indexer rejects a self-counterparty outright,
	// which would cost the user the whole completion (and their listing would
	// stay live). Drop it here instead and complete without the credit.
	const payload =
		typeof counterparty === 'string' && counterparty.length > 0 && counterparty !== account
			? { permlink, counterparty }
			: { permlink };
	const result = await broadcastCustomJson(live, OP_IDS.orderComplete, payload, account);
	return { ...result, permlink };
}

/**
 * Take the user's own order off the public orderbook while he trades on it
 * (`inTrade` true), or put it back (`morphit_order_in_trade_v1`, v1.24.18).
 * The order stays live otherwise. Names nobody; posting key only.
 */
export async function broadcastOrderInTrade(
	live: LiveIdentity,
	permlink: string,
	inTrade: boolean
): Promise<{ block_num: number; trx_id: string; permlink: string }> {
	const account = getUserBlurtAccount();
	if (!account) {
		throw new BroadcastError('no_account', 'No Blurt account registered.');
	}
	const { broadcastCustomJson } = await import('$blurt/sign');
	const result = await broadcastCustomJson(
		live,
		OP_IDS.orderInTrade,
		{ permlink, in_trade: inTrade },
		account
	);
	return { ...result, permlink };
}

export { BroadcastError };
