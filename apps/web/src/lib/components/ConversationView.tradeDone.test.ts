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
 * `_` is the identity (plus the values), so texts are asserted by key.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readable } from 'svelte/store';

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
vi.mock('$stores/identity', () => ({
	liveIdentity: readable(null),
	isUnlocked: readable(true),
	isPairedReadOnly: readable(false)
}));
vi.mock('$lib/chat/chatService', () => ({
	CHAT_CONSTANTS: { ENCRYPTED_PLACEHOLDER: '' },
	runtimeDeps: () => ({}),
	createConversationController: () => ({
		start: () => {},
		destroy: () => {},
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
	getFeedbackStatus: async () => ({ ok: true, data: { state: 'unknown' } }),
	getAccountTopup: async () => ({ ok: false, error: { code: 'x', message: 'x' } })
}));

afterEach(() => {
	for (const k of Object.keys(calls)) delete calls[k];
	document.body.innerHTML = '';
	served = null;
	aboutMe = [];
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
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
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
	receipt?: 'outgoing' | 'incoming';
}) {
	const me = opts.me ?? ME;
	served = { owner: opts.owner, item: order(opts.owner, opts.status, opts.completed ?? null) };
	const { mount, flushSync, unmount } = await import('svelte');
	const { clearAllTradeStates, recordFundsSent } = await import('$lib/trades/tradeStatus');
	clearAllTradeStates();
	if (opts.receipt) {
		recordFundsSent({
			orderOwner: opts.owner,
			orderPermlink: PERMLINK,
			peer: PEER,
			method: 'blurt',
			txid: 'a'.repeat(40),
			direction: opts.receipt
		});
	}
	const { default: ConversationView } = await import('./ConversationView.svelte');
	const target = document.createElement('div');
	document.body.appendChild(target);
	const app = mount(ConversationView, {
		target,
		props: { me, peer: PEER, orderPermlink: PERMLINK }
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

	it('the peer paid you: the card opens by itself', async () => {
		const v = await open({ owner: 'seller', me: 'seller', receipt: 'incoming' });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.heading()).toBe(
				`feedback.form.heading_complete_rate${JSON.stringify({ peer: PEER })}`
			);
		});
		v.close();
	});
});
