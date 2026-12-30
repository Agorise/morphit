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
		sendMessage: async () => {},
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
	getReputationReceipt: async () => ({ ok: false, error: { code: 'x', message: 'x' } }),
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
