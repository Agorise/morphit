// @vitest-environment jsdom
/**
 * v1.24.10 — the chat's "running low on BLURT" line, rendered by the REAL
 * ConversationView (lowBlurt.test.ts proves the rules). Every message costs
 * about 0.2 BLURT; a member on 2026-12-20 watched 4 BLURT fall to about 1.5
 * with no idea how many messages were left. The line says about how many are
 * left, and promises the free top-up only when /v1/account/:account/topup says
 * this site would send it. (The read-receipt saving below 1 BLURT is tested in
 * ConversationView.auditFlows.test.ts, which drives the message list.)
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
// v1.24.13: the signed-in account, for the circle of trust (TrustMarker).
vi.mock('$blurt/ops/profile', async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	getUserBlurtAccount: () => 'buyer'
}));
let liquid = 4;
vi.mock('$lib/balance/liquidBlurt', () => ({
	watchLiquidBlurt: () => readable({ kind: 'ok', liquidBlurt: liquid })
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
let topUpEligible = true;
/** The peer's independent partners on the receipt (null: no receipt). */
let partners: number | null = null;
/** v1.24.13: the rating I (ME) gave the peer, for my circle of trust. */
let myRatingOfPeer: number | null = null;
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
	getReputationReceipt: async () => {
		called('getReputationReceipt');
		return partners === null
			? { ok: false, error: { code: 'x', message: 'x' } }
			: {
					ok: true,
					data: {
						summary: {
							reputation_score: 4.2,
							count_included: 6,
							trade_count: 9,
							independent_partners: partners
						}
					}
				};
	},
	getFeedbackGiven: async () => {
		called('getFeedbackGiven');
		return { ok: true, data: { items: [] } };
	},
	getFeedback: async () => {
		called('getFeedback');
		return { ok: true, data: { items: aboutMe } };
	},
	getFeedbackStatus: async () => ({ ok: true, data: { state: 'unknown' } }),
	getPartners: async (a: string) => {
		called('getPartners');
		return {
			ok: true,
			data: {
				account: a,
				partners:
					a === 'buyer'
						? [
								{
									account: 'khrom',
									rating_given: myRatingOfPeer,
									rating_received: null,
									last_at: null
								}
							]
						: []
			}
		};
	},
	getAccountTopup: async (account: string) => ({
		ok: true,
		data: {
			account,
			eligible: topUpEligible,
			threshold_blurt: 1.5,
			amount_blurt: 2,
			cooldown_until: null,
			scan_every_minutes: 60
		}
	})
}));

afterEach(() => {
	for (const k of Object.keys(calls)) delete calls[k];
	document.body.innerHTML = '';
	served = null;
	aboutMe = [];
	liquid = 4;
	topUpEligible = true;
	partners = null;
	myRatingOfPeer = null;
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

describe('running low on BLURT (v1.24.10)', () => {
	it('nothing while the balance is healthy', async () => {
		const v = await open({ owner: PEER });
		expect(v.q('chat-low-blurt')).toBeNull();
		v.close();
	});

	it('about 1.5 BLURT: about 7 messages left, and the free top-up is on its way', async () => {
		liquid = 1.5;
		const v = await open({ owner: PEER });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('chat-low-blurt')?.textContent).toContain('chat.low_blurt.topup_coming');
		});
		expect(v.q('chat-low-blurt')!.textContent).toContain(
			`chat.low_blurt.left${JSON.stringify({ n: 7 })}`
		);
		v.close();
	});

	it('no top-up promised when this site would not refill: "Get more BLURT" instead', async () => {
		liquid = 0.5;
		topUpEligible = false;
		const v = await open({ owner: PEER });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('chat-low-blurt')?.textContent).toContain('chat.low_blurt.get_more');
		});
		expect(v.q('chat-low-blurt')!.textContent).not.toContain('chat.low_blurt.topup_coming');
		v.close();
	});
});

describe('"N different trading partners" in the chat header (ADR-0055 M1)', () => {
	it('shows the independent-partner count from the receipt', async () => {
		partners = 3;
		const v = await open({ owner: PEER });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('chat-peer-partners')?.textContent).toContain(
				`reputation.partners_line${JSON.stringify({ n: 3 })}`
			);
		});
		// v1.24.13: a tooltip says what it counts, naming the trader. A screen
		// reader hears the number too, not only what it means.
		expect(v.q('chat-peer-partners')?.querySelector('button')?.getAttribute('aria-label')).toBe(
			`reputation.partners_line${JSON.stringify({ n: 3 })}. ` +
				`reputation.partners_tip${JSON.stringify({ account: PEER })}`
		);
		v.close();
	});

	it('says nothing when there are none (a closed ring shows no line)', async () => {
		partners = 0;
		const v = await open({ owner: PEER });
		await settledAfter('getReputationReceipt', v.flushSync);
		expect(v.q('chat-peer-partners')).toBeNull();
		v.close();
	});
});

describe('"You rated them" in the chat header (v1.24.13)', () => {
	it('a poor rating I gave still warns, in amber', async () => {
		const { _resetTrustCircle } = await import('$lib/trust/trustCircle');
		_resetTrustCircle();
		myRatingOfPeer = 1;
		const v = await open({ owner: PEER });
		await vi.waitFor(() => {
			v.flushSync();
			expect(v.q('trust-marker')?.className).toContain('amber');
		});
		v.close();
	});

	it('a good rating I gave is not shown: an earlier good trade says nothing about this one', async () => {
		const { _resetTrustCircle, trustCircle } = await import('$lib/trust/trustCircle');
		const { get } = await import('svelte/store');
		_resetTrustCircle();
		myRatingOfPeer = 5;
		const v = await open({ owner: PEER });
		// Wait until my circle is read (it holds the 5★), so "no line" is the answer, not "not yet".
		await vi.waitFor(() => expect(get(trustCircle)?.mine.get(PEER)).toBe(5));
		await settledAfter('getPartners', v.flushSync);
		expect(v.q('trust-marker')).toBeNull();
		v.close();
	});
});
