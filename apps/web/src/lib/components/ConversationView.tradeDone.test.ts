// @vitest-environment jsdom
/**
 * v1.24.10 — finishing a trade from either side, rendered by the REAL
 * ConversationView (tradeDone.test.ts proves the pure rules; this proves the
 * view wires them).
 *
 * The case two members hit on 2026-12-20: the buyer paid, was asked to "Mark
 * this trade complete" before the seller had sent anything, said no — and when
 * the seller finished and rated him, nothing in the chat let him rate back.
 *
 *  - your own Payment Receipt opens no card by itself;
 *  - "Trade complete" is in the chat menu, and opens "Rate @peer";
 *  - when the peer finished first, a "Trade complete" line offers "Rate @peer";
 *  - the order's owner, rated by the peer on an open order, is asked "Do you
 *    agree?" — "Not yet" puts a sentence in the message box, sends nothing;
 *  - the peer paid you: the card opens by itself, headed for what it does.
 *
 * v1.24.11 — the chain finishes a BLURT trade: the seller sent the BLURT from
 * his own wallet and the buyer's chat showed nothing. Now the chat reads the
 * viewer's own history (stubbed here):
 *  - the buyer sees "@peer sent you … It has arrived", pinned under the
 *    header (above the message list), and the card opens;
 *  - a transfer from before the trade began does not count;
 *  - the seller's card waits for his own BLURT, even after the buyer's receipt.
 *
 * `_` is the identity (plus the values), so texts are asserted by key.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readable } from 'svelte/store';
import * as sentReviews from '$lib/feedback/sentReviews';

vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
/** What the view does when he walks away from the chat (v1.24.19). */
const nav = vi.hoisted(() => ({ before: [] as ((n: unknown) => void)[], gone: [] as string[] }));
vi.mock('$app/navigation', () => ({
	beforeNavigate: (f: (n: unknown) => void) => void nav.before.push(f),
	afterNavigate: () => {},
	goto: async (u: URL) => void nav.gone.push(u.pathname),
	invalidateAll: async () => {}
}));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));
vi.mock('$app/stores', () => ({
	page: readable({ url: new URL('http://localhost/en/chat/bob'), params: { lang: 'en' } })
}));
vi.mock('svelte-i18n', async (orig) => ({
	...((await orig()) as object),
	_: readable((k: string, o?: { values?: Record<string, unknown> }) =>
		o?.values ? `${k}${JSON.stringify(o.values)}` : k
	),
	locale: readable('en')
}));
/** What the owner's app broadcast to complete an order (v1.24.11). */
const completions = vi.hoisted(() => [] as { permlink: string; counterparty?: string }[]);
/** What the owner's app broadcast to take an order off the book (v1.24.18). */
const offBook = vi.hoisted(() => ({ sent: [] as [string, boolean][], fail: false }));
vi.mock('$blurt/ops/order', async (orig) => ({
	...((await orig()) as object),
	broadcastOrderComplete: async (_live: unknown, permlink: string, counterparty?: string) => {
		completions.push({ permlink, counterparty });
		return { block_num: 1, trx_id: 'c'.repeat(40), permlink };
	},
	broadcastOrderInTrade: async (_live: unknown, permlink: string, inTrade: boolean) => {
		offBook.sent.push([permlink, inTrade]);
		if (offBook.fail) throw new Error('no network');
		return { block_num: 1, trx_id: 'd'.repeat(40), permlink };
	}
}));
vi.mock('$stores/identity', () => ({
	liveIdentity: readable({ account: 'session' }),
	isUnlocked: readable(true),
	isPairedReadOnly: readable(false)
}));
/** Trades per account, for who goes first (v1.24.19). */
const records: Record<string, number> = {};
/** What the view sent (v1.24.19). */
const sentTexts: string[] = [];
/** What the view gave the chat controller, to play messages in with. */
let chat: {
	onChange: (m: unknown[]) => void;
	onHistoryChange: (h: object) => void;
} | null = null;
vi.mock('$lib/chat/chatService', async (orig) => ({
	...((await orig()) as object),
	runtimeDeps: () => ({}),
	createConversationController: (deps: never) => ({
		start: () => void (chat = deps),
		destroy: () => {},
		loadOlder: async () => {},
		sendMessage: async (t: string) => {
			sentTexts.push(t);
			return { ok: true };
		},
		retryMessage: async () => {}
	})
}));
vi.mock('$blurt/accountKeys', () => ({ fetchAccountKeys: async () => null }));
vi.mock('$lib/balance/liquidBlurt', () => ({
	watchLiquidBlurt: () => readable({ kind: 'ok', liquidBlurt: 4 })
}));
vi.mock('$lib/indexer/profileCache', async (orig) => ({
	...((await orig()) as object),
	getProfileCached: async () => null
}));
vi.mock('$lib/chat/blocks', () => ({
	blockedAccounts: readable(new Set<string>()),
	loadBlocks: async () => {},
	markBlocked: () => {},
	markUnblocked: () => {}
}));

const ME = 'buyer';
const PEER = 'khrom';
const PERMLINK = 'khrom-sells-blurt';

let served: { owner: string; item: Record<string, unknown> } | null = null;
/** Reviews ABOUT me the stubbed indexer serves. */
let aboutMe: Record<string, unknown>[] = [];
/** What became of my own review (v1.24.14). */
let status: Record<string, unknown> = { state: 'unknown' };
let counterparties: { peer: string; reviewable: boolean }[] = [];
/** How many times each stubbed indexer read was called (a wait that ends when
 *  a read has happened, not after a fixed time). */
const calls: Record<string, number> = {};
const called = (name: string) => {
	calls[name] = (calls[name] ?? 0) + 1;
};
/** Let resolved stubs and the view's follow-up work run: event-loop turns, no
 *  real-time wait. */
async function drain(): Promise<void> {
	for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}
/** Wait until the view has made `name`'s read, then let its answer land. */
async function settledAfter(name: string, flush: () => void): Promise<void> {
	await vi.waitFor(() => expect(calls[name] ?? 0).toBeGreaterThan(0));
	await drain();
	flush();
}

/** The viewer's own chain history the stubbed indexer serves (v1.24.11). */
let history: unknown[] = [];
vi.mock('$lib/blurt/accountHistory', () => ({
	fetchAccountHistory: async () => {
		called('fetchAccountHistory');
		return { kind: 'ok', entries: history };
	}
}));
let seq = 0;
const orderPostedAt = Date.now();
/** A BLURT transfer `secondsAfter` the order was posted (negative: before). */
function transfer(from: string, to: string, blurt: number, secondsAfter = 30) {
	seq++;
	const at = new Date(orderPostedAt + secondsAfter * 1000).toISOString().slice(0, 19);
	return [
		seq,
		{
			block: seq,
			trx_id: `trx${seq}`,
			timestamp: at,
			op: ['transfer', { from, to, amount: `${blurt.toFixed(3)} BLURT`, memo: '' }]
		}
	];
}

vi.mock('$lib/indexer/client', () => ({
	getChatAdmission: async (me: string, peer: string) => ({
		ok: true,
		data: { me, peer, admitted: true, reason: 'prior_contact' }
	}),
	getOrder: async (owner: string) =>
		served !== null && owner === served.owner
			? { ok: true, data: { item: served.item } }
			: { ok: false, code: 'not_found', message: 'x' },
	getReputationReceipt: async (a: string) =>
		records[a] === undefined
			? { ok: false, error: { code: 'x', message: 'x' } }
			: {
					ok: true,
					data: {
						summary: { trade_count: records[a], reputation_score: 5, count_included: records[a] }
					}
				},
	getFeedbackGiven: async () => {
		called('getFeedbackGiven');
		return { ok: true, data: { items: [] } };
	},
	getFeedback: async () => {
		called('getFeedback');
		return { ok: true, data: { items: aboutMe } };
	},
	getFeedbackStatus: async () => ({ ok: true, data: status }),
	getOrderCounterparties: async () => {
		called('getOrderCounterparties');
		return { ok: true, data: { items: counterparties } };
	},
	getAccountTopup: async () => ({ ok: false, error: { code: 'x', message: 'x' } })
}));

afterEach(() => {
	for (const k of Object.keys(calls)) delete calls[k];
	document.body.innerHTML = '';
	served = null;
	aboutMe = [];
	history = [];
	status = { state: 'unknown' };
	counterparties = [];
	localStorage.clear();
	sentReviews._resetSentReviewsForTests();
	completions.length = 0;
	offBook.sent.length = 0;
	sentTexts.length = 0;
	for (const k of Object.keys(records)) delete records[k];
	offBook.fail = false;
	sessionStorage.clear();
});

function order(owner: string, status = 'live', completed: string | null = null) {
	return {
		account: owner,
		permlink: PERMLINK,
		side: 'sell',
		asset: 'BLURT',
		fiat_currency: 'USD',
		amount_min: 10,
		amount_max: 50,
		price_model: { kind: 'fixed', price: 1 },
		payment_methods: ['zelle'],
		location_region: null,
		accepted_assets: null,
		specific_barter_title: null,
		terms: null,
		created_at: new Date(orderPostedAt).toISOString(),
		updated_at: new Date(orderPostedAt).toISOString(),
		expires_at: null,
		status,
		completed_counterparty: completed
	};
}

const review = (rating: number) => ({
	id: 1,
	reviewer: PEER,
	subject: ME,
	rating,
	comment: null,
	order_permlink: PERMLINK,
	created_at: new Date().toISOString(),
	source_trx_id: 't'
});

async function open(opts: {
	owner: string;
	me?: string;
	status?: string;
	completed?: string | null;
	receipt?: 'outgoing' | 'incoming' | 'both';
	side?: 'buy' | 'sell';
	rate?: boolean;
	rateStars?: 1 | 2 | 3 | 4 | 5 | null;
	mark?: { in_trade: boolean; in_trade_at?: string };
}) {
	const me = opts.me ?? ME;
	served = {
		owner: opts.owner,
		item: {
			...order(opts.owner, opts.status, opts.completed ?? null),
			side: opts.side ?? 'sell',
			...opts.mark
		}
	};
	const { mount, flushSync, unmount } = await import('svelte');
	const { clearAllTradeStates, recordFundsSent } = await import('$lib/trades/tradeStatus');
	clearAllTradeStates();
	const directions =
		opts.receipt === 'both'
			? (['incoming', 'outgoing'] as const)
			: opts.receipt
				? [opts.receipt]
				: [];
	for (const direction of directions) {
		recordFundsSent({
			orderOwner: opts.owner,
			orderPermlink: PERMLINK,
			peer: PEER,
			method: 'blurt',
			txid: (direction === 'incoming' ? 'b' : 'a').repeat(40),
			direction
		});
	}
	const { default: ConversationView } = await import('./ConversationView.svelte');
	const target = document.createElement('div');
	document.body.appendChild(target);
	const app = mount(ConversationView, {
		target,
		props: {
			me,
			peer: PEER,
			orderPermlink: PERMLINK,
			rate: opts.rate ?? false,
			rateStars: opts.rateStars ?? null
		}
	});
	await vi.waitFor(() => {
		flushSync();
		expect(target.querySelector('textarea')).not.toBeNull();
		expect(target.textContent).toMatch(/order_title(_3p)?\./);
	});
	// The trade-done reads (feedback about me, the order) land asynchronously.
	await settledAfter('getFeedback', flushSync);
	const q = (id: string) => target.querySelector<HTMLElement>(`[data-testid="${id}"]`);
	return {
		target,
		q,
		flushSync,
		heading: () => q('feedback-form-heading')?.textContent?.trim() ?? null,
		close: () => unmount(app)
	};
}

beforeAll(async () => {
	// jsdom has no dialogs.
	HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
		this.setAttribute('open', '');
	};
	HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
		this.removeAttribute('open');
	};
	await import('svelte');
	await import('$lib/trades/tradeStatus');
	await import('./ConversationView.svelte');
}, 120_000);

describe('finishing a trade (v1.24.10)', () => {
	it('your own Payment Receipt opens no card by itself', async () => {
		const v = await open({ owner: PEER, receipt: 'outgoing' });
		// Let the sent-review check answer (it gates the old auto-card too).
		await settledAfter('getFeedbackGiven', v.flushSync);
		expect(v.target.textContent).not.toContain('feedback.form.subheading');
		expect(v.q('chat-trade-done')).toBeNull();
		v.close();
	});

	it('"Trade complete" in the menu opens "Rate @peer" for the other side', async () => {
		const v = await open({ owner: PEER, receipt: 'outgoing' });
		v.target.querySelector<HTMLButtonElement>('button[aria-label="chat.menu.aria_open"]')?.click();
		v.flushSync();
		const item = v.q('chat-menu-trade-complete');
		expect(item).not.toBeNull();
		item!.click();
		v.flushSync();
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.heading()).toBe(`feedback.form.heading_rate${JSON.stringify({ peer: PEER })}`);
		});
		v.close();
	});

	describe('"Trade complete" in the menu, only once there can be a trade (v1.24.17)', () => {
		const talk = (senders: string[], state = 'confirmed') =>
			chat!.onChange(
				senders.map((sender, i) => ({
					id: i + 1,
					localSeq: i + 1,
					clientTag: null,
					text: 'hi',
					sender,
					state,
					createdAt: new Date(),
					orderPermlink: PERMLINK,
					trxId: null,
					error: null
				}))
			);
		async function menu(opts: Partial<Parameters<typeof open>[0]>, then?: () => void) {
			const v = await open({ owner: PEER, ...opts });
			then?.();
			v.flushSync();
			v.target
				.querySelector<HTMLButtonElement>('button[aria-label="chat.menu.aria_open"]')
				?.click();
			v.flushSync();
			expect(v.target.textContent).toContain('chat.menu.verify_peer');
			const there = v.q('chat-menu-trade-complete') !== null;
			v.close();
			return there;
		}
		it('not in a chat without a message, for either side', async () => {
			expect(await menu({})).toBe(false);
			expect(await menu({ owner: ME })).toBe(false);
		});
		it('not after a hello or two; once both have written twice', async () => {
			expect(await menu({}, () => talk([ME, ME, ME]))).toBe(false);
			expect(await menu({}, () => talk([ME, PEER, PEER]))).toBe(false);
			expect(await menu({}, () => talk([ME, PEER, ME, PEER]))).toBe(true);
			expect(await menu({}, () => talk([ME, PEER, ME, PEER], 'failed'))).toBe(false);
		});
		it('without that talk: a receipt, BLURT that moved, or a finished order bring it', async () => {
			expect(await menu({ receipt: 'incoming' })).toBe(true);
			expect(await menu({ status: 'completed', completed: ME })).toBe(true);
			aboutMe = [review(4)];
			expect(await menu({})).toBe(true);
		});
		it('messages that could not be read: offered, a finished trade must not lack it', async () => {
			expect(
				await menu({}, () =>
					chat!.onHistoryChange({ ready: true, loading: false, complete: false, failed: true })
				)
			).toBe(true);
		});
		it('a long chat, one side only on the page that is read so far: offered until the rest is read', async () => {
			const page = (complete: boolean, senders: string[]) =>
				menu({}, () => {
					chat!.onHistoryChange({ ready: true, loading: false, complete, failed: false });
					if (senders.length > 0) talk(senders);
				});
			expect(await page(false, Array(12).fill(ME))).toBe(true);
			expect(await page(true, Array(12).fill(ME))).toBe(false);
			// Nothing of this order found yet: an empty chat, still being checked.
			expect(await page(false, [])).toBe(false);
		});
		it('both paid and I have rated: gone, for either side (v1.24.18)', async () => {
			const paidAndTalked = (): void => talk([ME, PEER, ME, PEER]);
			for (const owner of [PEER, ME]) {
				expect(await menu({ owner, receipt: 'incoming' }, paidAndTalked)).toBe(true);
				sentReviews.rememberSentReview({
					reviewer: ME,
					subject: PEER,
					order_permlink: PERMLINK,
					rating: 5,
					comment: null,
					trx_id: 'b'.repeat(40),
					sent_at: new Date().toISOString()
				});
				expect(await menu({ owner, receipt: 'incoming' }, paidAndTalked)).toBe(false);
				sentReviews._resetSentReviewsForTests();
			}
		});
	});

	it('the header stops saying Live once both receipts are in the chat (v1.24.18)', async () => {
		for (const [receipt, label] of [
			['outgoing', 'order_detail.status_live'],
			['both', 'order_detail.status_in_trade']
		] as const) {
			const v = await open({ owner: PEER, receipt });
			expect(v.target.textContent).toContain(`(${label})`);
			v.close();
		}
	});

	it('the seller completed and rated the buyer: "Trade complete" line, then "Rate @peer"', async () => {
		aboutMe = [review(5)];
		const v = await open({ owner: PEER, status: 'completed', completed: ME, receipt: 'outgoing' });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('chat-trade-done')).not.toBeNull();
		});
		expect(v.q('chat-trade-done')!.textContent).toContain(
			'chat.trade_done.peer_completed_and_rated'
		);
		expect(v.q('chat-trade-done')!.textContent).toContain('★★★★★');
		v.q('chat-trade-done-rate')!.click();
		v.flushSync();
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.heading()).toBe(`feedback.form.heading_rate${JSON.stringify({ peer: PEER })}`);
		});
		expect(v.q('chat-trade-done')).toBeNull();
		v.close();
	});

	it('order owner rated on an open order: "Do you agree?"; "Not yet" fills the box, sends nothing', async () => {
		aboutMe = [review(4)].map((r) => ({ ...r, reviewer: PEER, subject: 'seller' }));
		const v = await open({ owner: 'seller', me: 'seller' });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('chat-trade-done-not-yet')).not.toBeNull();
		});
		expect(v.q('chat-trade-done')!.textContent).toContain('chat.trade_done.owner_says_done');
		v.q('chat-trade-done-not-yet')!.click();
		v.flushSync();
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.target.querySelector('textarea')!.value).toBe('chat.trade_done.not_yet_prefill');
		});
		expect(v.q('chat-trade-done')).toBeNull();
		v.close();
	});

	it('order owner, "Yes": the card says "Complete & rate @peer"', async () => {
		aboutMe = [review(4)].map((r) => ({ ...r, subject: 'seller' }));
		const v = await open({ owner: 'seller', me: 'seller' });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('chat-trade-done-yes')).not.toBeNull();
		});
		v.q('chat-trade-done-yes')!.click();
		v.flushSync();
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.heading()).toBe(
				`feedback.form.heading_complete_rate${JSON.stringify({ peer: PEER })}`
			);
		});
		v.close();
	});

	it('the peer paid you (and, v1.24.11, your BLURT has left): the card opens by itself', async () => {
		history = [transfer('seller', PEER, 2000)];
		const v = await open({ owner: 'seller', me: 'seller', receipt: 'incoming' });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.heading()).toBe(
				`feedback.form.heading_complete_rate${JSON.stringify({ peer: PEER })}`
			);
		});
		// v1.24.11: the card is part of the scrolling message list (one frame
		// with the history), not a fixed panel that squeezes it.
		expect(v.target.querySelector('.chat-scroll')!.contains(v.q('feedback-form-heading'))).toBe(
			true
		);
		v.close();
	});
});

describe('the chain finishes a BLURT trade (v1.24.11)', () => {
	it('the BLURT arrived from the seller’s own wallet: the line, pinned under the header, and the card', async () => {
		history = [transfer(PEER, ME, 2000)];
		const v = await open({ owner: PEER });
		await settledAfter('fetchAccountHistory', v.flushSync);
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('chat-trade-done-chain')).not.toBeNull();
		});
		expect(v.q('chat-trade-done-chain')!.textContent).toContain('chat.trade_done.blurt_arrived');
		expect(v.q('chat-trade-done-chain')!.textContent).toContain('2000.000 BLURT');
		// pinned: above the message list, not after it
		const list = v.target.querySelector('.chat-scroll')!;
		expect(
			v.q('chat-trade-done')!.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING
		).toBeTruthy();
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.heading()).toBe(`feedback.form.heading_rate${JSON.stringify({ peer: PEER })}`);
		});
		v.close();
	});

	it('a transfer from before the trade began does not count', async () => {
		history = [transfer(PEER, ME, 2000, -3600)];
		const v = await open({ owner: PEER });
		await settledAfter('fetchAccountHistory', v.flushSync);
		await settledAfter('getFeedbackGiven', v.flushSync);
		expect(v.q('chat-trade-done')).toBeNull();
		expect(v.heading()).toBeNull();
		v.close();
	});

	it('the seller: the buyer’s receipt opens no card before his own BLURT has left', async () => {
		const v = await open({ owner: 'seller', me: 'seller', receipt: 'incoming' });
		await settledAfter('fetchAccountHistory', v.flushSync);
		await settledAfter('getFeedbackGiven', v.flushSync);
		expect(v.heading()).toBeNull();
		expect(v.q('chat-trade-done')).toBeNull();
		v.close();
	});

	it('the seller, once his BLURT has left (no receipt): a line and "Rate @peer", no card by itself', async () => {
		history = [transfer('seller', PEER, 1500)];
		const v = await open({ owner: 'seller', me: 'seller' });
		await settledAfter('fetchAccountHistory', v.flushSync);
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('chat-trade-done-chain')).not.toBeNull();
		});
		expect(v.q('chat-trade-done-chain')!.textContent).toContain('chat.trade_done.blurt_sent');
		expect(v.heading()).toBeNull();
		v.q('chat-trade-done-rate')!.click();
		v.flushSync();
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.heading()).toBe(
				`feedback.form.heading_complete_rate${JSON.stringify({ peer: PEER })}`
			);
		});
		v.close();
	});

	it('a BLURT order reads the chain; another coin’s order does not', async () => {
		const v = await open({ owner: PEER });
		await settledAfter('fetchAccountHistory', v.flushSync);
		v.close();
		for (const k of Object.keys(calls)) delete calls[k];
		served = null;
		const xmr = { ...order(PEER), asset: 'XMR' };
		served = { owner: PEER, item: xmr };
		const { mount, flushSync, unmount } = await import('svelte');
		const { default: ConversationView } = await import('./ConversationView.svelte');
		const target = document.createElement('div');
		document.body.appendChild(target);
		const app = mount(ConversationView, {
			target,
			props: { me: ME, peer: PEER, orderPermlink: PERMLINK }
		});
		await vi.waitFor(() => {
			flushSync();
			expect(target.textContent).toMatch(/order_title(_3p)?\./);
		});
		await settledAfter('getFeedback', flushSync);
		await settledAfter('getFeedbackGiven', flushSync);
		expect(calls.fetchAccountHistory ?? 0).toBe(0);
		unmount(app);
	});
});

describe('the owner’s app completes the order on the chain’s proof (v1.24.11)', () => {
	// The owner BUYS BLURT (10–50 USD at 1 USD a BLURT: at least 10 BLURT).
	it('the BLURT he bought is on the chain, at least the order minimum: completed naming the peer, once', async () => {
		history = [transfer(PEER, 'owner', 10)];
		const v = await open({ owner: 'owner', me: 'owner', side: 'buy' });
		await settledAfter('fetchAccountHistory', v.flushSync);
		// v1.24.19: not before the talk is read (it may say: the coin first).
		await drain();
		expect(completions).toEqual([]);
		chat!.onHistoryChange({ ready: true, loading: false, complete: true, failed: false });
		await vi.waitFor(() =>
			expect(completions).toEqual([{ permlink: PERMLINK, counterparty: PEER }])
		);
		await drain();
		expect(completions.length).toBe(1);
		v.close();
	});
	it('a little dust is not the trade: nothing is completed', async () => {
		history = [transfer(PEER, 'owner', 0.5)];
		const v = await open({ owner: 'owner', me: 'owner', side: 'buy' });
		await settledAfter('fetchAccountHistory', v.flushSync);
		await settledAfter('getFeedbackGiven', v.flushSync);
		expect(completions).toEqual([]);
		v.close();
	});
	it('an owner who is paid in fiat (he sells BLURT) is never completed for: only he sees his bank', async () => {
		// (even with BLURT from the peer on the chain: it is not what he sells for)
		history = [transfer('owner', PEER, 50), transfer(PEER, 'owner', 50)];
		const v = await open({ owner: 'owner', me: 'owner', side: 'sell', receipt: 'incoming' });
		await settledAfter('fetchAccountHistory', v.flushSync);
		await settledAfter('getFeedbackGiven', v.flushSync);
		expect(completions).toEqual([]);
		v.close();
	});
	it('not his order: never', async () => {
		history = [transfer(PEER, ME, 50)];
		const v = await open({ owner: PEER, side: 'sell' });
		await settledAfter('fetchAccountHistory', v.flushSync);
		await settledAfter('getFeedbackGiven', v.flushSync);
		expect(completions).toEqual([]);
		v.close();
	});
});

/** The trade of 2026-12-25 (v1.24.14): a newcomer buys BLURT with XMR; the
 *  seller sends it, leaves five stars, and was told his review "was not
 *  counted" and that he would have to send it again. */
describe('BLURT for XMR, finished from both sides (v1.24.14)', () => {
	const REFUSED = {
		state: 'refused',
		reason: 'order_permlink_not_found_or_unverified',
		block_time: new Date().toISOString(),
		trx_id: 'd'.repeat(40),
		rating: 5,
		comment: 'Awesome fast trade'
	};
	async function openXmr(opts: {
		me: string;
		owner: string;
		item?: Record<string, unknown>;
		xmr?: 'incoming' | 'outgoing';
		blurt?: { direction: 'incoming' | 'outgoing'; amount: number };
	}) {
		const tag = 'order-xmr';
		served = {
			owner: opts.owner,
			item: {
				...order(opts.owner),
				side: 'buy',
				payment_methods: ['pay_xmr', 'pay_bch'],
				...(opts.item ?? {})
			}
		};
		const { mount, flushSync, unmount } = await import('svelte');
		const ts = await import('$lib/trades/tradeStatus');
		ts.clearAllTradeStates();
		const base = { orderOwner: opts.owner, orderPermlink: PERMLINK, peer: PEER };
		const other = opts.xmr === 'incoming' ? 'outgoing' : 'incoming';
		ts.recordAddressShared({ ...base, method: 'xmr', address: tag, direction: other });
		ts.recordAddressShared({ ...base, method: 'xmr', address: tag, direction: 'outgoing' });
		if (opts.xmr) ts.recordFundsSent({ ...base, method: 'xmr', txid: 'x1', direction: opts.xmr });
		if (opts.blurt) {
			const { direction, amount } = opts.blurt;
			ts.recordFundsSent({ ...base, method: 'blurt', txid: 'b1', amount, direction });
			ts.recordVerification({
				orderOwner: opts.owner,
				orderPermlink: PERMLINK,
				verifyResult: { kind: 'verified' },
				counterparty: PEER,
				amountConfirmed: false,
				txid: 'b1',
				amount,
				incoming: direction === 'incoming'
			});
		}
		const { default: ConversationView } = await import('./ConversationView.svelte');
		const target = document.createElement('div');
		document.body.appendChild(target);
		const app = mount(ConversationView, {
			target,
			props: { me: opts.me, peer: PEER, orderPermlink: PERMLINK }
		});
		await vi.waitFor(() => {
			flushSync();
			expect(target.textContent).toMatch(/order_title(_3p)?\./);
		});
		await settledAfter('getFeedbackGiven', flushSync);
		const q = (id: string) => target.querySelector<HTMLElement>(`[data-testid="${id}"]`);
		return {
			q,
			flushSync,
			heading: () => q('feedback-form-heading')?.textContent?.trim() ?? null,
			close: () => unmount(app)
		};
	}

	it('the seller is asked to rate the moment his BLURT is confirmed, before the history shows it', async () => {
		const before = await openXmr({ me: 'seller', owner: PEER, xmr: 'incoming' });
		expect(before.heading()).toBeNull(); // he has not sent his part yet
		before.close();
		document.body.innerHTML = '';
		const v = await openXmr({
			me: 'seller',
			owner: PEER,
			xmr: 'incoming',
			blurt: { direction: 'outgoing', amount: 20000 }
		});
		expect(v.q('chat-trade-done-chain')?.textContent).toContain('chat.trade_done.blurt_sent');
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.heading()).toContain('feedback.form.heading_rate');
		});
		v.close();
	});

	it('the buyer is told his BLURT has arrived and is asked to rate at once', async () => {
		const v = await openXmr({
			me: 'newcomer',
			owner: 'newcomer',
			xmr: 'outgoing',
			blurt: { direction: 'incoming', amount: 20000 }
		});
		expect(v.q('chat-trade-done-chain')?.textContent).toContain('chat.trade_done.blurt_arrived');
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.heading()).not.toBeNull();
		});
		v.close();
	});

	it('a review refused because the order is still open is "saved": no form, no failure', async () => {
		status = REFUSED;
		const v = await openXmr({
			me: 'seller',
			owner: PEER,
			xmr: 'incoming',
			blurt: { direction: 'outgoing', amount: 20000 }
		});
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('chat-review-saved')).not.toBeNull();
		});
		const said = v.q('chat-review-saved')!.textContent!;
		expect(said).toContain('★★★★★');
		expect(said).toContain('chat.feedback.saved{');
		expect(said).toContain('chat.feedback.saved_needs_peer');
		expect(v.q('chat-review-not-counted')).toBeNull();
		expect(v.heading()).toBeNull();
		// v1.24.15: with the date it counts on at the latest, that is said too.
		v.close();
		document.body.innerHTML = '';
		sentReviews._resetSentReviewsForTests();
		status = { ...REFUSED, resend_from: new Date(Date.now() + 20 * 86_400_000).toISOString() };
		const l = await openXmr({ me: 'seller', owner: PEER, xmr: 'incoming' });
		await vi.waitFor(() => {
			l.flushSync();
			expect(l.q('chat-review-saved')?.textContent).toContain('chat.feedback.saved_later{');
		});
		l.close();
		document.body.innerHTML = '';
		sentReviews._resetSentReviewsForTests();
		// …and when it would count, it is still not asked for: the app sends it.
		status = { ...REFUSED, resend_from: new Date().toISOString() };
		const w = await openXmr({ me: 'seller', owner: PEER, xmr: 'incoming' });
		await vi.waitFor(() => {
			w.flushSync();
			expect(w.q('chat-review-saved')).not.toBeNull();
		});
		expect(w.heading()).toBeNull();
		expect(w.q('chat-review-resend')).toBeNull();
		w.close();
	});

	it('the owner’s order completed naming nobody gets its partner named once he can be', async () => {
		history = [transfer(PEER, 'newcomer', 20)];
		counterparties = [{ peer: PEER, reviewable: true }];
		const v = await openXmr({
			me: 'newcomer',
			owner: 'newcomer',
			xmr: 'outgoing',
			item: { status: 'completed', completed_counterparty: null }
		});
		await vi.waitFor(() => {
			v.flushSync();
			expect(completions).toEqual([{ permlink: PERMLINK, counterparty: PEER }]);
		});
		v.close();
		document.body.innerHTML = '';
		completions.length = 0;
		counterparties = [{ peer: PEER, reviewable: false }];
		const w = await openXmr({
			me: 'newcomer',
			owner: 'newcomer',
			xmr: 'outgoing',
			item: { status: 'completed', completed_counterparty: null }
		});
		await settledAfter('getOrderCounterparties', w.flushSync);
		expect(completions).toEqual([]);
		w.close();
	});
});

describe('opened from a review reminder (v1.24.14)', () => {
	it('shows the rating card at once, with the star that was tapped', async () => {
		const v = await open({ owner: PEER, rate: true, rateStars: 4 });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.heading()).toBe(`feedback.form.heading_rate${JSON.stringify({ peer: PEER })}`);
		});
		const picked = [...v.target.querySelectorAll('button[aria-pressed]')].filter(
			(b) => b.getAttribute('aria-pressed') === 'true'
		);
		expect(picked).toHaveLength(1);
		expect(picked[0]!.getAttribute('aria-label')).toContain('4');
		v.close();
	});

	it('rated meanwhile: no card', async () => {
		sentReviews.rememberSentReview({
			reviewer: ME,
			subject: PEER,
			order_permlink: PERMLINK,
			rating: 5,
			comment: null,
			trx_id: 'b'.repeat(40),
			sent_at: new Date().toISOString()
		});
		const v = await open({ owner: PEER, rate: true });
		await settledAfter('getFeedbackGiven', v.flushSync);
		expect(v.heading()).toBeNull();
		v.close();
	});
});

describe('an order leaves the orderbook as its owner posts his receipt (v1.24.18)', () => {
	const receipt = async (sender: string, minutesAgo = 0) => {
		const { encodeFundsSentPayload } = await import('$lib/chat/payload');
		chat!.onChange([
			{
				id: 1,
				localSeq: 1,
				clientTag: null,
				text: encodeFundsSentPayload({
					v: 1,
					kind: 'morphit_funds_sent',
					method: 'xmr',
					txid: 'e'.repeat(64),
					orderPermlink: PERMLINK
				} as never),
				sender,
				state: 'confirmed',
				createdAt: new Date(Date.now() - minutesAgo * 60_000),
				trxId: null,
				error: null,
				orderPermlink: PERMLINK,
				decryptFailed: false
			}
		]);
		await drain();
	};
	const label = (v: { target: HTMLElement }) =>
		/\((order_detail\.status_\w+)\)/.exec(v.target.textContent ?? '')?.[1];
	const onBook = { in_trade: false };

	it('once, and the header says so', async () => {
		const v = await open({ owner: 'seller', me: 'seller', mark: onBook });
		expect(label(v)).toBe('order_detail.status_live');
		await receipt('seller');
		v.flushSync();
		await receipt('seller');
		v.flushSync();
		expect(offBook.sent).toEqual([[PERMLINK, true]]);
		expect(label(v)).toBe('order_detail.status_in_trade');
		expect(completions).toEqual([]);
		v.close();
	});

	it('not by the other side’s receipt, nor by mine on another trader’s order', async () => {
		const mine = await open({ owner: 'seller', me: 'seller', mark: onBook });
		await receipt(PEER);
		mine.close();
		const theirs = await open({ owner: PEER, mark: onBook });
		await receipt(ME);
		theirs.close();
		expect(offBook.sent).toEqual([]);
	});

	it('not again once he put it back after that receipt', async () => {
		const v = await open({
			owner: 'seller',
			me: 'seller',
			mark: { in_trade: false, in_trade_at: new Date(Date.now() - 60_000).toISOString() }
		});
		await receipt('seller', 5);
		expect(offBook.sent).toEqual([]);
		await receipt('seller');
		expect(offBook.sent).toEqual([[PERMLINK, true]]);
		v.close();
	});

	it('not when he put it back, or ended it, on another device while this chat was open', async () => {
		const later = new Date(Date.now() + 1000).toISOString();
		for (const [now, says] of [
			[{ in_trade: false, in_trade_at: later }, 'order_detail.status_live'],
			[{ in_trade: false, status: 'cancelled' }, 'order_detail.status_cancelled']
		] as const) {
			const v = await open({ owner: 'seller', me: 'seller', mark: onBook });
			served!.item = { ...served!.item, ...now };
			await receipt('seller');
			v.flushSync();
			expect(offBook.sent).toEqual([]);
			expect(label(v)).toBe(says);
			v.close();
		}
	});

	it('a failed one is tried again, and nothing claims it left', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		offBook.fail = true;
		const v = await open({ owner: 'seller', me: 'seller', mark: onBook });
		await receipt('seller');
		v.flushSync();
		expect(label(v)).toBe('order_detail.status_live');
		offBook.fail = false;
		await receipt('seller');
		v.flushSync();
		expect(offBook.sent).toHaveLength(2);
		expect(label(v)).toBe('order_detail.status_in_trade');
		warn.mockRestore();
		v.close();
	});
});

describe('the seller who has not sent the BLURT yet (v1.24.19)', () => {
	// He sells BLURT to the owner of a buy order, for Monero. On 2026-12-30 the
	// buyer paid and only wrote "Done"; the seller rated him and never sent it.
	const FOR_XMR = { side: 'buy' as const, mark: { payment_methods: ['pay_xmr'] } as never };
	const say = async (rows: { from: string; text: string; about?: string }[]) => {
		chat!.onChange(
			rows.map((r, i) => ({
				id: i + 1,
				localSeq: i + 1,
				clientTag: null,
				text: r.text,
				sender: r.from,
				state: 'confirmed',
				createdAt: new Date(orderPostedAt + 1000 * (i + 1)),
				trxId: null,
				error: null,
				orderPermlink: r.about ?? PERMLINK,
				decryptFailed: false
			}))
		);
		await drain();
	};
	const xmrAsk = async (amount = '0.005') => {
		const { encodeAddressPayload } = await import('$lib/chat/payload');
		return encodeAddressPayload({
			v: 1,
			kind: 'morphit_addr',
			method: 'xmr',
			address: '8'.repeat(95),
			amount,
			orderPermlink: PERMLINK
		} as never);
	};
	/** An entry from before the trade: the history read reaches back to it. */
	const older = () => transfer('someone', ME, 1, -3600);
	const button = (v: { target: HTMLElement }, text: string) =>
		[...v.target.querySelectorAll('button')].find((b) => b.textContent!.includes(text));

	it('asked whether the Monero arrived; his yes brings "Send BLURT"', async () => {
		const v = await open({ owner: PEER, ...FOR_XMR });
		const ask = await xmrAsk();
		// What he wrote before the address says nothing about a payment.
		await say([
			{ from: PEER, text: 'Hello' },
			{ from: ME, text: ask }
		]);
		v.flushSync();
		expect(v.q('chat-leg-wallet-confirm')).toBeNull();
		await say([
			{ from: ME, text: ask },
			{ from: PEER, text: 'Done', about: 'another-order' }
		]);
		v.flushSync();
		expect(v.target.textContent).not.toContain('chat.legs.ask_arrived');
		await say([
			{ from: ME, text: ask },
			{ from: PEER, text: 'Done' }
		]);
		v.flushSync();
		expect(v.q('chat-leg-hint')!.textContent).toContain(
			`chat.legs.ask_arrived${JSON.stringify({ asset: 'Monero' })}`
		);
		expect(button(v, 'chat.funds_sent.button_asset')).toBeUndefined();
		v.q('chat-leg-wallet-confirm')!.click();
		v.flushSync();
		// The button says how much: 10 USD at 1 USD a BLURT.
		expect(button(v, 'chat.funds_sent.button_asset{"asset":"10 BLURT"}')).toBeDefined();
		v.close();
	});

	it('"Trade complete": told that no BLURT has left, before any stars', async () => {
		history = [older()];
		const v = await open({ owner: PEER, ...FOR_XMR, rate: true });
		await settledAfter('fetchAccountHistory', v.flushSync);
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('chat-blurt-owed')).not.toBeNull();
		});
		expect(v.heading()).toBeNull();
		expect(button(v, 'chat.funds_sent.button_asset{"asset":"BLURT"}')).toBeDefined();
		v.close();
	});

	it('"Trade complete" is not in the menu until his BLURT has left (owner)', async () => {
		const talk = [ME, PEER, ME, PEER].map((from) => ({ from, text: 'hi' }));
		const offered = async (entries: unknown[], owner = PEER) => {
			history = entries;
			delete calls.fetchAccountHistory;
			const v = await open({ owner, ...FOR_XMR });
			await say(talk);
			await settledAfter('fetchAccountHistory', v.flushSync);
			v.target
				.querySelector<HTMLButtonElement>('button[aria-label="chat.menu.aria_open"]')!
				.click();
			v.flushSync();
			expect(v.target.textContent).toContain('chat.menu.verify_peer');
			const there = v.q('chat-menu-trade-complete') !== null;
			v.close();
			return there;
		};
		expect(await offered([older()])).toBe(false);
		expect(await offered([older(), transfer(ME, PEER, 2000)])).toBe(true);
		// Sent before the first message, but for this order.
		expect(await offered([older(), transfer(ME, PEER, 2000, 1)])).toBe(true);
		// To someone else, or before the order: not this trade's.
		expect(await offered([older(), transfer(ME, 'carol', 2000)])).toBe(false);
		expect(await offered([older(), transfer(ME, PEER, 2000, -3600)])).toBe(false);
		// The buyer has none to send.
		expect(await offered([older()], ME)).toBe(true);
	});

	it('told that none has left, he sends it from his wallet: the stars come by themselves', async () => {
		history = [older()];
		const v = await open({ owner: PEER, ...FOR_XMR, rate: true });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('chat-blurt-owed')).not.toBeNull();
		});
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
		v.close();
		try {
			const w = await open({ owner: PEER, ...FOR_XMR, rate: true });
			await vi.waitFor(() => {
				w.flushSync();
				expect(w.q('chat-blurt-owed')).not.toBeNull();
			});
			history = [older(), transfer(ME, PEER, 2000)];
			vi.advanceTimersByTime(10_000);
			await drain();
			w.flushSync();
			expect(w.q('chat-blurt-owed')).toBeNull();
			expect(w.heading()).not.toBeNull();
			w.close();
		} finally {
			vi.useRealTimers();
		}
	});

	it('nothing of the kind once it has left, when the history does not reach back, or for the buyer', async () => {
		for (const c of [
			{ entries: [older(), transfer(ME, PEER, 2000)], owner: PEER },
			{ entries: [transfer('someone', ME, 1)], owner: PEER },
			{ entries: [older()], owner: ME }
		]) {
			history = c.entries;
			const v = await open({ owner: c.owner, ...FOR_XMR, rate: true });
			await settledAfter('fetchAccountHistory', v.flushSync);
			await vi.waitFor(() => {
				v.flushSync();
				expect(v.heading()).not.toBeNull();
			});
			expect(v.q('chat-blurt-owed')).toBeNull();
			v.close();
			delete calls.fetchAccountHistory;
		}
	});

	it('the buyer is asked, and his order completed, once the seller rated him and the BLURT is there', async () => {
		const { reviewsDue } = await import('$lib/trades/tradeFollowUp');
		history = [older(), transfer(PEER, 'owner', 10)];
		const v = await open({ owner: 'owner', me: 'owner', ...FOR_XMR });
		await settledAfter('fetchAccountHistory', v.flushSync);
		await drain();
		// He posted no receipt for his Monero: not done, as far as his app knows.
		expect(completions).toEqual([]);
		reviewsDue.set([{ peer: PEER, order_permlink: PERMLINK, peer_reviewed: true } as never]);
		await vi.waitFor(() => {
			v.flushSync();
			expect(completions).toEqual([{ permlink: PERMLINK, counterparty: PEER }]);
		});
		reviewsDue.set([]);
		v.close();
	});

	// ── one step at a time (v1.24.19) ──
	const step = (v: { q: (id: string) => HTMLElement | null }) => {
		const c = v.q('trade-step');
		return c === null ? null : `${c.dataset.step} ${c.querySelector('p')!.textContent!.trim()}`;
	};
	const theirAsk = async () => ({ from: PEER, text: await xmrAsk() });

	it('the buyer, step by step: wait, pay, "I sent it", wait, rate', async () => {
		const copied: string[] = [];
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText: async (t: string) => void copied.push(t) }
		});
		const v = await open({ owner: 'owner', me: 'owner', ...FOR_XMR });
		const show = async (rows: { from: string; text: string }[]) => {
			await say(rows);
			v.flushSync();
			return step(v);
		};
		expect(step(v)).toBe('1 chat.step.wait_title');
		const ask = await theirAsk();
		expect(await show([ask])).toBe(
			`2 chat.step.pay_title${JSON.stringify({ peer: PEER, amount: '0.005 XMR' })}`
		);
		// Coming back to the page says nothing before he went to pay.
		window.dispatchEvent(new Event('focus'));
		v.flushSync();
		const asking = () =>
			[...v.target.querySelectorAll('dialog')].find((d) =>
				d.textContent!.includes('chat.step.ask_sent_title')
			)!;
		expect(asking().hasAttribute('open')).toBe(false);
		v.q('step-pay')!.click();
		await drain();
		v.flushSync();
		expect(copied).toEqual(['8'.repeat(95)]);
		window.dispatchEvent(new Event('focus'));
		v.flushSync();
		expect(asking().hasAttribute('open')).toBe(true);
		const yes = [...asking().querySelectorAll('button')].find((b) =>
			b.textContent!.includes('chat.step.ask_sent_yes')
		)!;
		yes.click();
		await drain();
		v.flushSync();
		expect(sentTexts).toEqual(['chat.step.sent_word 0.005 XMR ✓']);
		expect(asking().hasAttribute('open')).toBe(false);
		const told = { from: 'owner', text: sentTexts[0]! };
		expect(await show([ask, told])).toBe('3 chat.step.wait_asset_title');
		// The transaction ID, for whoever has it, stays one link away.
		expect(v.q('step-add-txid')).not.toBeNull();
		v.close();
	});

	it('the buyer writes "Done 0.005": asked whether he sent it', async () => {
		const v = await open({ owner: 'owner', me: 'owner', ...FOR_XMR });
		await say([await theirAsk()]);
		v.flushSync();
		const asked = () =>
			[...v.target.querySelectorAll('dialog')].some(
				(d) => d.hasAttribute('open') && d.textContent!.includes('chat.step.ask_sent_title')
			);
		const write = async (text: string) => {
			const box = v.target.querySelector('textarea')!;
			box.value = text;
			box.dispatchEvent(new Event('input', { bubbles: true }));
			v.flushSync();
			box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
			await drain();
			v.flushSync();
		};
		await write('How long does it take?');
		expect(sentTexts).toEqual(['How long does it take?']);
		expect(asked()).toBe(false);
		await write('Done 0.005');
		expect(sentTexts.length).toBe(2);
		expect(asked()).toBe(true);
		v.close();
	});

	it('the seller rating him is no sign that his BLURT arrived: the buyer still waits', async () => {
		aboutMe = [{ ...review(5), subject: 'owner' }];
		const v = await open({ owner: 'owner', me: 'owner', ...FOR_XMR });
		await settledAfter('getFeedback', v.flushSync);
		await say([await theirAsk(), { from: 'owner', text: 'Sent: 0.005 XMR ✓' }]);
		v.flushSync();
		expect(step(v)).toBe('3 chat.step.wait_asset_title');
		v.close();
	});

	it('the seller, paid, walks away without sending: asked once; "Later" lets him go', async () => {
		nav.before.length = 0;
		nav.gone.length = 0;
		const v = await open({ owner: PEER, ...FOR_XMR });
		const leave = () => {
			let stopped = false;
			for (const f of nav.before)
				f({
					cancel: () => (stopped = true),
					willUnload: false,
					from: { url: new URL('http://localhost/en/chat/bob') },
					to: { url: new URL('http://localhost/en/inbox') }
				});
			v.flushSync();
			return stopped;
		};
		const ask = await xmrAsk();
		await say([{ from: ME, text: ask }]);
		v.flushSync();
		expect(step(v)).toBe('2 chat.step.wait_title');
		// Nothing to do yet: he may go.
		expect(leave()).toBe(false);
		await say([
			{ from: ME, text: ask },
			{ from: PEER, text: 'Done' }
		]);
		v.flushSync();
		v.q('chat-leg-wallet-confirm')!.click();
		v.flushSync();
		expect(step(v)).toContain('3 chat.step.send_title');
		expect(leave()).toBe(true);
		button(v, 'chat.step.leave_later')!.click();
		v.flushSync();
		expect(nav.gone).toEqual(['/en/inbox']);
		expect(leave()).toBe(false);
		v.close();
	});

	it('the BLURT has left: the last step is a star, and the form opens with it', async () => {
		history = [older(), transfer(ME, PEER, 2000)];
		const v = await open({ owner: PEER, ...FOR_XMR });
		await settledAfter('fetchAccountHistory', v.flushSync);
		await vi.waitFor(() => {
			v.flushSync();
			expect(step(v)).toContain('4 chat.step.rate_title');
		});
		v.target.querySelectorAll<HTMLElement>('[data-testid="step-star"]')[3]!.click();
		v.flushSync();
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.heading()).not.toBeNull();
		});
		expect(v.q('step-star')).toBeNull();
		expect(
			[...v.target.querySelectorAll('[aria-pressed]')].map((b) => b.getAttribute('aria-pressed'))
		).toEqual(['false', 'false', 'false', 'true', 'false']);
		v.close();
	});

	// ── a coin for money (v1.24.19, chat/moneyGuide) ──
	const FOR_MONEY = { side: 'buy' as const, mark: { payment_methods: ['paypal'] } as never };
	const FOR_CASH = { side: 'buy' as const, mark: { payment_methods: ['cash_in_person'] } as never };
	/** Fills the window in and sends it. */
	const fill = async (
		v: { q: (id: string) => HTMLElement | null; flushSync: () => void },
		text: string,
		sum?: string
	) => {
		const box = document.querySelector<HTMLInputElement>('#money-details-text')!;
		box.value = text;
		box.dispatchEvent(new Event('input', { bubbles: true }));
		if (sum !== undefined) {
			const a = document.querySelector<HTMLInputElement>('#money-details-amount')!;
			a.value = sum;
			a.dispatchEvent(new Event('input', { bubbles: true }));
		}
		v.flushSync();
		v.q('money-details-send')!.click();
		await drain();
		v.flushSync();
	};
	const last = () => sentTexts[sentTexts.length - 1]!;

	it('selling for PayPal: details, "did it arrive?", then the BLURT the money is worth', async () => {
		const v = await open({ owner: PEER, ...FOR_MONEY });
		const rows: { from: string; text: string }[] = [];
		const add = async (from: string, text: string) => {
			rows.push({ from, text });
			await say(rows);
			v.flushSync();
		};
		expect(step(v)).toContain('1 chat.step.share_payment_title');
		// Money agreed on outside the guide: he can still send right away.
		expect(v.q('money-send-now')).not.toBeNull();
		v.q('money-share')!.click();
		v.flushSync();
		// A private key never leaves.
		const box = document.querySelector<HTMLTextAreaElement>('#money-details-text')!;
		box.value = 'pay 5KQwrPbwdL6PhXujxW37FSSQZ1JiwsST4cqQzDeyXtP79zkvFD3';
		box.dispatchEvent(new Event('input', { bubbles: true }));
		v.flushSync();
		expect(v.q('money-details-send')!.hasAttribute('disabled')).toBe(true);
		await fill(v, 'me@example.com', '25');
		expect(v.q('money-details')).toBeNull();
		expect(last()).toBe(
			`🏦 chat.money_guide.details_words${JSON.stringify({ peer: PEER, coin: 'BLURT', amount: 'USD' })}\nme@example.com\n\n25 USD\n1️⃣ @${PEER} · 2️⃣ @${ME}`
		);
		await add(ME, last());
		expect(step(v)).toContain('2 chat.step.wait_title');
		await add(PEER, 'Sent: 25 USD ✓');
		expect(step(v)).toContain('2 chat.money_guide.arrived_title');
		v.q('money-here')!.click();
		await drain();
		await add(ME, last());
		expect(last().startsWith('✅ ')).toBe(true);
		expect(step(v)).toContain('3 chat.step.send_title');
		// 25 USD at 1 USD a BLURT, not the order's minimum of 10.
		expect(button(v, 'chat.funds_sent.button_asset{"asset":"25 BLURT"}')).toBeDefined();
		v.close();
	});

	it('buying with PayPal: copy the details, "did you send it?", wait, rate when the BLURT is there', async () => {
		const copied: string[] = [];
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText: async (t: string) => void copied.push(t) }
		});
		history = [older()];
		const v = await open({ owner: 'owner', me: 'owner', ...FOR_MONEY });
		expect(step(v)).toContain('1 chat.step.wait_title');
		const d = `🏦 Pay here:\nme@example.com\n\n25 USD\n1️⃣ @owner · 2️⃣ @${PEER}`;
		await say([{ from: PEER, text: d }]);
		v.flushSync();
		expect(step(v)).toContain('2 chat.step.pay_title');
		v.q('money-pay')!.click();
		await drain();
		expect(copied).toEqual(['me@example.com']);
		window.dispatchEvent(new Event('focus'));
		v.flushSync();
		const asking = [...v.target.querySelectorAll('dialog')].find(
			(x) => x.hasAttribute('open') && x.textContent!.includes('chat.step.ask_sent_title')
		)!;
		[...asking.querySelectorAll('button')]
			.find((b) => b.textContent!.includes('ask_sent_yes'))!
			.click();
		await drain();
		expect(last()).toBe('chat.step.sent_word 25 USD ✓');
		const rows = [
			{ from: PEER, text: d },
			{ from: 'owner', text: last() }
		];
		await say(rows);
		v.flushSync();
		expect(step(v)).toContain('2 chat.step.wait_asset_title');
		// The BLURT comes: the chain says so.
		history = [older(), transfer(PEER, 'owner', 25)];
		await say([...rows, { from: PEER, text: '✅ It arrived: 25 USD' }]);
		await vi.waitFor(() => {
			v.flushSync();
			expect(step(v)).toContain('4 chat.step.rate_title');
		});
		v.close();
	});

	it('a receipt for BLURT is no BLURT: the buyer’s last step waits for the chain', async () => {
		const { encodeFundsSentPayload } = await import('$lib/chat/payload');
		history = [older()];
		const v = await open({ owner: 'owner', me: 'owner', ...FOR_MONEY });
		await say([
			{ from: PEER, text: '✅ It arrived: 25 USD' },
			{
				from: PEER,
				text: encodeFundsSentPayload({
					v: 1,
					kind: 'morphit_funds_sent',
					method: 'blurt',
					txid: 'a'.repeat(40),
					amount: '25',
					orderPermlink: PERMLINK
				} as never)
			}
		]);
		v.flushSync();
		expect(step(v)).toContain('3 chat.money_guide.money_there_title');
		v.close();
	});

	it('the coin first, by consent: the BLURT arrived, but nothing is "done" until he has paid', async () => {
		history = [older(), transfer(PEER, 'owner', 10)];
		const v = await open({ owner: 'owner', me: 'owner', ...FOR_MONEY });
		const rows = [
			{ from: 'owner', text: '🔁 May you go first?' },
			{ from: PEER, text: `1️⃣ @${PEER} · 2️⃣ @owner` },
			{ from: PEER, text: `🏦 Pay here:\nme@example.com\n\n10 USD\n1️⃣ @${PEER} · 2️⃣ @owner` }
		];
		await say(rows);
		await settledAfter('fetchAccountHistory', v.flushSync);
		await vi.waitFor(() => {
			v.flushSync();
			expect(step(v)).toContain('3 chat.money_guide.pay_title_after');
		});
		expect(v.heading()).toBeNull();
		expect(v.q('chat-trade-done-chain')).toBeNull();
		expect(completions).toEqual([]);
		// Walking away now leaves the seller unpaid: said once.
		let stopped = false;
		for (const f of nav.before)
			f({
				cancel: () => (stopped = true),
				willUnload: false,
				from: { url: new URL('http://localhost/en/chat/bob') },
				to: { url: new URL('http://localhost/en/inbox') }
			});
		v.flushSync();
		expect(stopped).toBe(true);
		expect(v.target.textContent).toContain('chat.money_guide.owed_text');
		// He paid, and the seller has it: now the order completes and both rate.
		await say([
			...rows,
			{ from: 'owner', text: 'Sent: 10 USD ✓' },
			{ from: PEER, text: '✅ It arrived: 10 USD' }
		]);
		await vi.waitFor(() => {
			v.flushSync();
			expect(completions).toEqual([{ permlink: PERMLINK, counterparty: PEER }]);
		});
		v.close();
	});

	it('…nor for the seller who went first: a rating is no money, and no "Trade complete"', async () => {
		history = [older(), transfer(ME, PEER, 10)];
		aboutMe = [review(5)];
		const v = await open({ owner: PEER, ...FOR_MONEY });
		await say([
			{ from: PEER, text: 'Hi' },
			{ from: ME, text: `1️⃣ @${ME} · 2️⃣ @${PEER}` },
			{ from: PEER, text: 'ok' },
			{ from: ME, text: `🏦 Pay here:\nme@example.com\n\n10 USD\n1️⃣ @${ME} · 2️⃣ @${PEER}` }
		]);
		await settledAfter('fetchAccountHistory', v.flushSync);
		await vi.waitFor(() => {
			v.flushSync();
			expect(step(v)).toContain('3 chat.money_guide.wait_money_title_after');
		});
		v.target.querySelector<HTMLButtonElement>('button[aria-label="chat.menu.aria_open"]')!.click();
		v.flushSync();
		expect(v.target.textContent).toContain('chat.menu.verify_peer');
		expect(v.q('chat-menu-trade-complete')).toBeNull();
		v.close();
	});

	it('his order leaves the orderbook as he says in the steps that he did his part', async () => {
		const mark = (m: string) => ({ payment_methods: [m], in_trade: false }) as never;
		const about = `🏦 Pay here:\nme@example.com\n\n10 USD\n1️⃣ @x-buyer · 2️⃣ @y-seller`;
		type Side = 'buy' | 'sell';
		for (const [side, method, by, text, off, order] of [
			['buy', 'paypal', 'owner', 'Sent: 10 USD ✓', true],
			['sell', 'paypal', 'owner', '✅ It arrived: 10 USD', true],
			['buy', 'cash_in_person', 'owner', '👍 Yes, see you there', true],
			['buy', 'pay_xmr', 'owner', 'Sent: 0.005 XMR ✓', true],
			// The other side's word, or anything else of his, does not.
			['sell', 'paypal', PEER, 'Sent: 10 USD ✓', false],
			['sell', 'paypal', 'owner', about, false],
			['buy', 'paypal', 'owner', 'ok ✓', false],
			// Nor what he said about another order of these two.
			['buy', 'paypal', 'owner', 'Sent: 10 USD ✓', false, 'another-order'],
			['buy', 'pay_xmr', 'owner', 'Sent: 0.005 XMR ✓', false, 'another-order']
		] as [Side, string, string, string, boolean, string?][]) {
			offBook.sent.length = 0;
			sessionStorage.removeItem('morphit.recent_in_trade_v1'); // each round is a new order
			const v = await open({ owner: 'owner', me: 'owner', side, mark: mark(method) });
			await say([{ from: by, text, about: order }]);
			await drain();
			v.flushSync();
			expect([text, offBook.sent.length]).toEqual([text, off ? 1 : 0]);
			v.close();
		}
	});

	it('cancelled with something owed: the seller keeps his step; nothing owed: no step', async () => {
		const paidXmr = [
			{ from: ME, text: await xmrAsk() },
			{ from: PEER, text: 'Sent: 0.005 XMR ✓' }
		];
		const paidMoney = [
			{ from: ME, text: `🏦 Pay here:\nme@example.com\n\n25 USD\n1️⃣ @${PEER} · 2️⃣ @${ME}` },
			{ from: PEER, text: 'Sent: 25 USD ✓' }
		];
		for (const [kind, rows, what] of [
			[FOR_XMR, paidXmr, '2 chat.step.arrived_title'],
			[FOR_MONEY, paidMoney, '2 chat.money_guide.arrived_title']
		] as const) {
			const v = await open({ owner: PEER, status: 'cancelled', ...kind });
			await say([rows[0]!]);
			v.flushSync();
			expect(step(v)).toBeNull();
			// Paid for another order of these two: nothing is owed on this one.
			await say([rows[0]!, { ...rows[1]!, about: 'another-order' }]);
			v.flushSync();
			expect(step(v)).toBeNull();
			await say([...rows]);
			v.flushSync();
			expect(step(v)).toContain(what);
			v.close();
		}
	});

	it('who goes first: the shorter record, said in the card; he may ask, and "no" is the big button', async () => {
		records.owner = 0;
		records[PEER] = 12;
		const v = await open({ owner: 'owner', me: 'owner', ...FOR_MONEY });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('money-first')?.textContent).toContain('chat.money_guide.note_me_newer');
		});
		v.q('money-ask-first')!.click();
		await drain();
		expect(last().startsWith('🔁 ')).toBe(true);
		await say([{ from: 'owner', text: last() }]);
		v.flushSync();
		expect(v.q('money-ask-first')).toBeNull();
		v.close();
		// The seller is asked, once, in a window; closing it answers nothing.
		const w = await open({ owner: PEER, ...FOR_MONEY });
		const asked = { from: PEER, text: '🔁 May you go first?' };
		await say([asked]);
		w.flushSync();
		const box = [...w.target.querySelectorAll('dialog')].find((x) => x.hasAttribute('open'))!;
		expect(box.textContent).toContain('chat.money_guide.answer_text_seller');
		const [yes, no] = [...box.querySelectorAll('button')];
		expect(yes!.textContent).toContain('answer_yes');
		expect(no!.textContent).toContain('answer_no_money');
		// A stray Enter must not say yes to a risk.
		await drain();
		expect(document.activeElement).toBe(no);
		no!.click();
		await drain();
		expect(last()).toBe(`1️⃣ @${PEER} · 2️⃣ @${ME}`);
		await say([asked, { from: ME, text: last() }]);
		w.flushSync();
		expect(step(w)).toContain('1 chat.step.share_payment_title');
		expect(w.q('money-first')?.textContent).toContain('chat.money_guide.note_peer{');
		w.close();
	});

	it('cash: a place and a time, "I have the cash", then the BLURT', async () => {
		const v = await open({ owner: PEER, ...FOR_CASH });
		expect(step(v)).toContain('1 chat.money_guide.suggest_title');
		v.q('money-meet')!.click();
		v.flushSync();
		await fill(v, 'Café Central,\n Saturday 11:00');
		expect(last()).toBe('📍 Café Central, Saturday 11:00\n10 USD');
		const rows = [{ from: ME, text: last() }];
		await say(rows);
		v.flushSync();
		expect(step(v)).toContain('1 chat.step.wait_title');
		rows.push({ from: PEER, text: '👍 Yes, see you there' });
		await say(rows);
		v.flushSync();
		expect(step(v)).toContain('2 Café Central, Saturday 11:00');
		v.q('money-here')!.click();
		await drain();
		rows.push({ from: ME, text: last() });
		await say(rows);
		v.flushSync();
		expect(step(v)).toContain('3 chat.step.send_title');
		expect(v.target.textContent).toContain('chat.money_guide.send_cash_text');
		v.close();
	});
});
