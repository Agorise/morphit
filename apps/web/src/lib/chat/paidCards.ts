/**
 * Which address cards in a chat I have already paid (v1.24.18). Pure.
 *
 * On 2026-12-29 a Bitcoin address card still offered "Mark as sent" with the
 * receipt for that very payment right below it. A card is paid once a receipt
 * of mine for its coin, about its order, stands AFTER it: an address shared
 * later asks for another payment. A receipt that failed to post told the peer
 * nothing, so it does not count: "Mark as sent" is how it is sent again.
 */
export interface CardFact {
	/** The message's localSeq. */
	readonly seq: number;
	readonly kind: 'address' | 'funds_sent';
	readonly mine: boolean;
	readonly method: string;
	/** The order it names, or null. */
	readonly orderPermlink: string | null;
	/** The message did not post. */
	readonly failed: boolean;
}

/** The localSeqs of the peer's address cards I sent a receipt for. `facts`:
 *  the chat's address cards and receipts, oldest first. */
export function paidAddressCards(facts: readonly CardFact[]): ReadonlySet<number> {
	const paid = new Set<number>();
	const receipts: CardFact[] = [];
	for (let i = facts.length - 1; i >= 0; i--) {
		const f = facts[i]!;
		if (f.kind === 'funds_sent') {
			if (f.mine && !f.failed) receipts.push(f);
		} else if (
			!f.mine &&
			receipts.some(
				(r) =>
					r.method === f.method &&
					(r.orderPermlink === null ||
						f.orderPermlink === null ||
						r.orderPermlink === f.orderPermlink)
			)
		) {
			paid.add(f.seq);
		}
	}
	return paid;
}
