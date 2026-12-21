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
 *  - "Trade complete" in the chat's menu always opens the card, on both
 *    sides, whatever this device remembers.
 *  - Once you have rated the peer for this order, none of it shows.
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
	| { readonly kind: 'auto_card' };

/** The order was completed naming `who`. */
function completedNaming(i: TradeDoneInput, who: string): boolean {
	return i.orderStatus === 'completed' && i.completedCounterparty === who;
}

export function tradeDoneView(i: TradeDoneInput): TradeDoneView {
	if (!i.hasOrder || i.iRated) return { kind: 'none' };
	if (i.orderIsMine) {
		const done = completedNaming(i, i.peer);
		if (i.peerRating !== null && !done) return { kind: 'owner_confirm', rating: i.peerRating };
		if (i.peerRating !== null)
			return { kind: 'peer_finished', completed: false, rating: i.peerRating };
		if (i.receiptFromPeer) return { kind: 'auto_card' };
		return { kind: 'none' };
	}
	const completedForMe = completedNaming(i, i.me);
	if (completedForMe || i.peerRating !== null) {
		return { kind: 'peer_finished', completed: completedForMe, rating: i.peerRating };
	}
	if (i.receiptFromPeer) return { kind: 'auto_card' };
	return { kind: 'none' };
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
