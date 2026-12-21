/**
 * Morphit — "you're running low on BLURT" in the chat (v1.24.10).
 *
 * Every chat message is a Blurt transaction, paid from the sender's liquid
 * BLURT: the chain charges a flat fee per operation plus a fee per kB of the
 * signed transaction (0.050 + 0.200 per kB at the witnesses' values in
 * December 2026). A short chat message is about 0.75 kB, so about 0.2 BLURT
 * (measured 0.199 with the real builders, see apps/relay/src/blurt/signupDust.ts).
 *
 * A new member starts with 4 BLURT. A member on 2026-12-20 chatted through
 * their first trade, watched it fall to about 1.5, and had no idea how many
 * messages were left or what would happen at zero. The chat now says, calmly
 * and before it runs out, about how many messages are left — and, when this
 * site's free top-up would refill them (GET /v1/account/:account/topup), that
 * it is on its way.
 */

/** Size of a short chat message's signed transaction, in kB. */
export const SHORT_MESSAGE_KB = 0.75;
/** Fallback fees when the chain's are not known yet (December 2026). */
export const FALLBACK_FLAT_FEE_BLURT = 0.05;
export const FALLBACK_KB_FEE_BLURT = 0.2;
/** Show the line at or below this many BLURT (the top-up's default
 *  threshold: about seven short messages). */
export const LOW_BLURT_WARN_AT = 1.5;
/** Below this, the chat stops putting read receipts on the chain (they are
 *  optional): what is left is kept for messages. */
export const SKIP_CHAIN_READ_ACK_BELOW = 1;

/** The network fee of one short chat message, in BLURT. */
export function shortMessageCost(fees: {
	readonly flatFeeBlurt: number | null;
	readonly kbFeeBlurt: number | null;
}): number {
	const flat = fees.flatFeeBlurt ?? FALLBACK_FLAT_FEE_BLURT;
	const kb = fees.kbFeeBlurt ?? FALLBACK_KB_FEE_BLURT;
	const cost = flat + kb * SHORT_MESSAGE_KB;
	return cost > 0 ? cost : FALLBACK_FLAT_FEE_BLURT + FALLBACK_KB_FEE_BLURT * SHORT_MESSAGE_KB;
}

export type LowBlurtLine =
	| { readonly kind: 'none' }
	| {
			readonly kind: 'low';
			/** About how many short messages are left (0 = not even one). */
			readonly messagesLeft: number;
			/** BLURT this site's top-up will send, when it would refill this
			 *  account; null when it would not (then: "Get more BLURT"). */
			readonly topUpBlurt: number | null;
	  };

export function lowBlurtLine(args: {
	/** Liquid BLURT, or null while unknown. */
	readonly liquidBlurt: number | null;
	readonly messageCost: number;
	/** From /v1/account/:account/topup, or null when not known. */
	readonly topUp: { readonly eligible: boolean; readonly amount_blurt: number } | null;
}): LowBlurtLine {
	const { liquidBlurt, messageCost, topUp } = args;
	if (liquidBlurt === null || !Number.isFinite(liquidBlurt)) return { kind: 'none' };
	if (liquidBlurt > LOW_BLURT_WARN_AT) return { kind: 'none' };
	const left = Math.max(0, Math.floor(liquidBlurt / messageCost + 1e-9));
	return {
		kind: 'low',
		messagesLeft: left,
		topUpBlurt: topUp !== null && topUp.eligible ? topUp.amount_blurt : null
	};
}

/** Whether to put a read receipt on the chain now (an optional operation). */
export function chainReadAckAffordable(liquidBlurt: number | null): boolean {
	return liquidBlurt === null || liquidBlurt >= SKIP_CHAIN_READ_ACK_BELOW;
}
