/**
 * After a trade, on every page (v1.24.14): finish the owner's order by itself
 * and know which trades still wait for the reader's review.
 *
 * Asks the reader's own instance once a minute while the page is showing and
 * the session is unlocked (GET /v1/accounts/:account/reviews-due, public chain
 * data) and
 *  - keeps the answer in `reviewsDue`, for the "How did your trade with @bob
 *    go?" bar (components/RateTraderBar.svelte) and My orders;
 *  - completes the reader's own order when the chain shows he got what he was
 *    to get (finishOrders.ts), which is what the partner's review waits for.
 *
 * Kept small: it is part of every page. Everything it needs to act is loaded
 * when there is something to act on (finishRun.ts).
 */
import { writable } from 'svelte/store';
import type { ReviewDue } from '@morphit/indexer-client';
import type { LiveIdentity } from '$crypto/keygen';
import { getReviewsDue } from '$indexer/client';
import { tradeStates } from './tradeStatus';

export const FOLLOW_UP_EVERY_MS = 60_000;
/** A completion the indexers keep refusing is not posted for ever. */
export const FINISH_TRIES = 3;
/** Between two tries for one order: the indexer needs a minute to show it. */
export const FINISH_AGAIN_AFTER_MS = 5 * 60_000;

/** The reader's finished trades of the last two weeks, newest first. */
export const reviewsDue = writable<readonly ReviewDue[]>([]);

export interface FollowUpDeps {
	readonly live: () => LiveIdentity | null;
	/** Is this thread open on the page? It finishes the order itself. */
	readonly threadOpen: (peer: string, orderPermlink: string) => boolean;
	readonly onFinished: (peer: string) => void;
}

export function startTradeFollowUp(account: string, deps: FollowUpDeps): () => void {
	let stopped = false;
	let busy = false;
	const tried = new Map<string, { n: number; at: number }>();

	/** Look at one order, and complete it when it is done. False when it was
	 *  not looked at (tried lately, or this session cannot sign). */
	async function finish(permlink: string, due: ReviewDue | null): Promise<boolean> {
		const t = tried.get(permlink);
		if (t !== undefined && (t.n >= FINISH_TRIES || Date.now() - t.at < FINISH_AGAIN_AFTER_MS))
			return false;
		if (deps.live() === null) return false;
		const { finishOrder } = await import('./finishRun');
		if (stopped) return false;
		const peer = await finishOrder(account, permlink, due, () => (stopped ? null : deps.live()));
		if (peer === null) return true;
		tried.set(permlink, { n: (t?.n ?? 0) + 1, at: Date.now() });
		if (!stopped) deps.onFinished(peer);
		return true;
	}

	async function round(): Promise<void> {
		if (stopped || busy) return;
		if (typeof document !== 'undefined' && document.hidden) return;
		busy = true;
		try {
			const r = await getReviewsDue(account).catch(() => null);
			if (stopped) return;
			// An instance before v1.24.14 answers 404: nothing is known, and
			// nothing is shown.
			const items = r !== null && r.ok ? r.data.items : null;
			if (items !== null) reviewsDue.set(items);
			for (const d of items ?? []) {
				if (stopped) return;
				if (!d.nameable || d.order_owner !== account) continue;
				if (deps.threadOpen(d.peer, d.order_permlink)) continue;
				await finish(d.order_permlink, d).catch((err: unknown) =>
					console.warn('[trade] finish failed', err)
				);
			}
			// Payments this browser checked itself (another coin than BLURT).
			let mine: { permlink: string; peer: string }[] = [];
			tradeStates.subscribe((m) => {
				mine = [...m.values()]
					.filter(
						(s) =>
							s.orderOwner === account && s.phase === 'paid_verified' && s.amountConfirmed === true
					)
					.map((s) => ({ permlink: s.orderPermlink, peer: s.peer }));
			})();
			for (const s of mine) {
				if (stopped) return;
				if (looked.has(s.permlink) || deps.threadOpen(s.peer, s.permlink)) continue;
				await finish(s.permlink, null)
					.then((ran) => ran && looked.add(s.permlink))
					.catch((err: unknown) => console.warn('[trade] finish failed', err));
			}
		} finally {
			busy = false;
		}
	}
	/** Orders already read for this browser's own check (once is enough: its
	 *  verdict does not change). */
	const looked = new Set<string>();

	const t = setInterval(() => void round(), FOLLOW_UP_EVERY_MS);
	const onVisible = (): void => {
		if (!document.hidden) void round();
	};
	if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
	void round();
	return () => {
		stopped = true;
		clearInterval(t);
		if (typeof document !== 'undefined')
			document.removeEventListener('visibilitychange', onVisible);
		reviewsDue.set([]);
	};
}
