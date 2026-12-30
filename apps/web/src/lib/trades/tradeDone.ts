/**
 * What the chat shows about finishing a trade (v1.24.10). Pure, so it can be
 * tested without the view.
 *
 * Two members hit this on 2026-12-20: the buyer had paid, the seller had not
 * sent the BLURT yet, and the chat asked the buyer to "Mark this trade
 * complete" — he said no. When the seller then finished (and rated him), the
 * card never came back: his own receipt was forgotten after a reload, and
 * nothing in the chat said the trade was done or let him rate back.
 *
 * The rules:
 *
 *  - Nothing pops up just because YOU posted a Payment Receipt. The card
 *    opens by itself only when the other side has done something: they sent
 *    a receipt (they paid you), marked the order complete naming you, or
 *    rated you for this order.
 *  - When the other side finished first, a short "Trade complete" line says
 *    what they did and offers "Rate @peer" (the order's owner, if the peer
 *    only rated, is asked "Do you agree?" instead, since only the owner can
 *    mark the order complete).
 *  - "Trade complete" in the chat's menu opens the card, on both sides,
 *    whatever this device remembers: from the moment there can be a trade
 *    (offersTradeComplete, v1.24.17), not in a chat nobody has written in yet.
 *  - Once you have rated the peer for this order, none of it shows.
 *
 * v1.24.11 — the chain finishes a BLURT trade. On 2026-12-20 the seller sent
 * the BLURT from his own wallet, outside Morphit: no receipt was posted, and
 * the buyer's chat showed nothing. For a BLURT order the chat now reads the
 * transfers between the two since the trade began (chainBlurt.ts):
 *
 *  - The one who RECEIVES the BLURT sees "@peer sent you 2000.000 BLURT. It
 *    has arrived in your account", and the rating card opens.
 *  - The one who SENDS it sees "You sent @peer …" once it has left; his card
 *    opens only if the other side posted a receipt too. Before his BLURT has
 *    left, nothing opens for him (v1.24.10 opened the seller's card on the
 *    buyer's receipt, before the seller had sent anything).
 *  - When the chain could not be read, the v1.24.10 rules apply.
 *
 * v1.24.14 — the same for a trade of BLURT for another coin (2026-12-25: XMR
 * for BLURT). Each side is asked to rate as soon as the trade is done for it:
 * the one who gets the BLURT when it has arrived and he has sent his own coin;
 * the one who sends it when it has left and the other coin's receipt is
 * there. Nobody is asked before he has done his own part.
 */

export type Stars = 1 | 2 | 3 | 4 | 5;

export interface TradeDoneInput {
	/** The chat is about an order. */
	readonly hasOrder: boolean;
	/** We posted the order (only the owner can mark it complete). */
	readonly orderIsMine: boolean;
	/** The order's status as the indexer reports it, or null if not known. */
	readonly orderStatus: string | null;
	/** Who the order was completed naming, or null. */
	readonly completedCounterparty: string | null;
	readonly me: string;
	readonly peer: string;
	/** The peer's review of us citing this order, or null. */
	readonly peerRating: Stars | null;
	/** We already rated the peer for this order (or just did, or a review of
	 *  ours is on its way). */
	readonly iRated: boolean;
	/** The peer posted a Payment Receipt in this thread. */
	readonly receiptFromPeer: boolean;
	/** We posted one (does not open anything by itself). */
	readonly receiptFromMe: boolean;
	/** (v1.24.11) A one-leg BLURT order: its settlement is a BLURT transfer.
	 *  (v1.24.14) Or a coin-for-coin trade with BLURT on one side. */
	readonly blurtTrade?: boolean;
	/** (v1.24.14) Both sides send a coin. */
	readonly twoLeg?: boolean;
	/** (v1.24.11) We are the one who sends the BLURT in this trade. */
	readonly iSendBlurt?: boolean;
	/** (v1.24.11) BLURT the peer sent us since the trade began, from the
	 *  chain; null when it could not be read. */
	readonly blurtIn?: number | null;
	/** (v1.24.11) BLURT we sent the peer since the trade began; null: unread. */
	readonly blurtOut?: number | null;
}

export type TradeDoneView =
	/** Nothing to show. */
	| { readonly kind: 'none' }
	/** The peer finished: say what they did, offer "Rate @peer". */
	| {
			readonly kind: 'peer_finished';
			/** They marked the order complete naming us. */
			readonly completed: boolean;
			/** Their rating of us, if they rated. */
			readonly rating: Stars | null;
	  }
	/** We own the order; the peer rated us but the order is not complete:
	 *  "@peer says this trade is complete… Do you agree?" */
	| { readonly kind: 'owner_confirm'; readonly rating: Stars }
	/** Open the rating card by itself (the peer paid us). */
	| { readonly kind: 'auto_card' }
	/** (v1.24.11) The peer's BLURT arrived in our account: say so, and open
	 *  the rating card. */
	| { readonly kind: 'blurt_arrived'; readonly amount: number }
	/** (v1.24.11) Our BLURT left for the peer: say so; open the card only
	 *  when the peer posted a receipt too (`autoCard`). */
	| { readonly kind: 'blurt_sent'; readonly amount: number; readonly autoCard: boolean };

/** The order was completed naming `who`. */
function completedNaming(i: TradeDoneInput, who: string): boolean {
	return i.orderStatus === 'completed' && i.completedCounterparty === who;
}

/** What the money says, when the peer has not finished: for a BLURT order
 *  the chain (when read), else a receipt from the peer. */
function paidOrMoved(i: TradeDoneInput): TradeDoneView {
	if (i.blurtTrade === true) {
		// His own coin has not left yet: the trade is not done for him.
		if (i.twoLeg === true && i.iSendBlurt !== true && !i.receiptFromMe) return { kind: 'none' };
		if (i.iSendBlurt !== true && typeof i.blurtIn === 'number' && i.blurtIn > 0) {
			return { kind: 'blurt_arrived', amount: i.blurtIn };
		}
		if (i.iSendBlurt === true && typeof i.blurtOut === 'number') {
			if (i.blurtOut > 0)
				return { kind: 'blurt_sent', amount: i.blurtOut, autoCard: i.receiptFromPeer };
			// Our BLURT has not left yet: nothing to rate.
			return { kind: 'none' };
		}
	}
	if (i.receiptFromPeer) return { kind: 'auto_card' };
	return { kind: 'none' };
}

export function tradeDoneView(i: TradeDoneInput): TradeDoneView {
	if (!i.hasOrder || i.iRated) return { kind: 'none' };
	if (i.orderIsMine) {
		const done = completedNaming(i, i.peer);
		if (i.peerRating !== null && !done) return { kind: 'owner_confirm', rating: i.peerRating };
		if (i.peerRating !== null)
			return { kind: 'peer_finished', completed: false, rating: i.peerRating };
		return paidOrMoved(i);
	}
	const completedForMe = completedNaming(i, i.me);
	if (completedForMe || i.peerRating !== null) {
		return { kind: 'peer_finished', completed: completedForMe, rating: i.peerRating };
	}
	return paidOrMoved(i);
}

/** (v1.24.11) The view opens the rating card by itself. */
export function opensCard(v: TradeDoneView): boolean {
	return (
		v.kind === 'auto_card' || v.kind === 'blurt_arrived' || (v.kind === 'blurt_sent' && v.autoCard)
	);
}

/** Messages from each side before a review counts (chatGates.ts in the
 *  indexer; it also wants them spread over 15 minutes). */
export const TALKED_EACH = 2;

/**
 * (v1.24.17) Whether the chat's menu offers "Trade complete". On 2026-12-28 it
 * stood in a chat without a single message. It comes once the two have talked
 * as much as a review needs, or as soon as anything says a trade took place: a
 * receipt, BLURT that moved, a completed order, the other side's review.
 *
 * (v1.24.18) And it goes once we have rated the peer: all it does is open the
 * rating card. On 2026-12-29 it still stood there after both had paid and the
 * review was in, looking like one more thing to do.
 *
 * Nothing here is this device's memory alone: the messages are read from the
 * indexer, unreadable ones included. While part of that history could not be
 * read, or was not yet (a long chat is read back page by page), the option is
 * offered, so that a finished trade never lacks it.
 */
export function offersTradeComplete(i: {
	readonly view: TradeDoneView;
	readonly orderStatus: string | null;
	readonly receipt: boolean;
	readonly blurtMoved: boolean;
	/** We rated the peer for this order, and no one asks us to write it again. */
	readonly iRated: boolean;
	/** Messages about this order that reached the chain, or a node. */
	readonly mine: number;
	readonly theirs: number;
	readonly historyUnread: boolean;
}): boolean {
	if (i.iRated) return false;
	return (
		i.view.kind !== 'none' ||
		i.orderStatus === 'completed' ||
		i.receipt ||
		i.blurtMoved ||
		i.historyUnread ||
		(i.mine >= TALKED_EACH && i.theirs >= TALKED_EACH)
	);
}

/** (v1.24.11) For a one-leg BLURT order, whether `me` sends the BLURT: the
 *  owner of a sell order, or the taker of a buy order. */
export function sendsBlurt(orderIsMine: boolean, side: 'buy' | 'sell' | string): boolean {
	return orderIsMine ? side === 'sell' : side === 'buy';
}

/** Text for an accessible star rating: "★★★★☆". */
export function starGlyphs(n: Stars): string {
	return '★'.repeat(n) + '☆'.repeat(5 - n);
}

/** The peer's latest review of `me` citing `order`, from a feedback page
 *  (newest first), as stars — or null. */
export function peerRatingOf(
	items: readonly {
		readonly reviewer: string;
		readonly subject: string;
		readonly order_permlink: string | null;
		readonly rating: number;
		readonly created_at: string;
	}[],
	peer: string,
	me: string,
	order: string
): Stars | null {
	let best: { at: number; rating: number } | null = null;
	for (const f of items) {
		if (f.reviewer !== peer || f.subject !== me || f.order_permlink !== order) continue;
		const at = Date.parse(f.created_at);
		if (best === null || at > best.at) best = { at, rating: f.rating };
	}
	if (best === null) return null;
	const r = Math.round(best.rating);
	return r >= 1 && r <= 5 ? (r as Stars) : null;
}
