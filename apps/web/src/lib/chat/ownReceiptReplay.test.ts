/**
 * v1.24.10 — our own Payment Receipt, read back from the chain after a reload
 * (or sent from another device), counts again in the trade store.
 *
 * Before, only the send path recorded our own address / receipt payloads. After
 * a reload the payer's receipt was forgotten: the trade looked unpaid on their
 * side, and the chat never offered to rate the trade again (a member who
 * dismissed the card once could not get it back the same day).
 *
 * The real controller, the real trade store and the real payload codec; only
 * the network and the self-copy decryption are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));
vi.mock('$lib/chat/streamTicket', () => ({ withStreamTicket: (p: string) => `${p}?ticket=t` }));
vi.mock('$lib/chat/blurtVerify', () => ({
	verifyBlurtTransfer: async () => ({ kind: 'verified' })
}));

import { createConversationController, type ChatControllerDeps } from '$lib/chat/chatService';
import { encodeFundsSentPayload } from '$lib/chat/payload';
import * as ts from '$lib/trades/tradeStatus';
import { __resetOrderParties } from '$lib/trades/orderParties';
import type { ChatMessageRecord } from '@morphit/indexer-client';

const ORDER = 'khrom-sells-blurt-x';
const OTHER = 'khrom-sells-blurt-y';

const funds = (order: string) =>
	encodeFundsSentPayload({
		v: 1,
		kind: 'morphit_funds_sent',
		method: 'blurt',
		txid: 'f'.repeat(40),
		amount: '25',
		memo: 'memo12345',
		orderPermlink: order
	});

let seq = 0;
/** One of OUR messages as the indexer returns it: a v2 self-copy we can open. */
function ownRec(thread: string | null, text: string): ChatMessageRecord {
	seq++;
	return {
		id: 500 + seq,
		sender: 'buyer',
		recipient: 'khrom',
		ciphertext: btoa(`${seq}:${text}`),
		header: {
			v: 2,
			ephemeral_pub: `e${seq}`,
			nonce: `n${seq}`,
			self_ciphertext: btoa(text),
			self_nonce: `s${seq}`,
			client_tag: 'd'.repeat(32)
		},
		created_at: '2026-12-20T12:00:00.000Z',
		order_permlink: thread
	} as ChatMessageRecord;
}

function controller(thread: string | null, orderOwnerOf: ChatControllerDeps['orderOwnerOf']) {
	let snap: ((items: readonly ChatMessageRecord[]) => void) | null = null;
	const deps: ChatControllerDeps = {
		me: 'buyer',
		peer: 'khrom',
		orderPermlink: thread,
		getLiveIdentity: () => ({}) as never,
		now: () => new Date('2026-12-20T12:00:00Z'),
		visibilityState: () => 'visible',
		onVisibilityChange: () => () => undefined,
		generateClientTag: () => 'a'.repeat(32),
		fetchHistory: async () => ({ ok: true, items: [], nextCursor: null }),
		broadcast: async () => ({ block_num: null, trx_id: 'x' }),
		fetchPeerChatPub: async () => new Uint8Array(32).fill(7),
		deriveMyChatIdentity: async () => ({ priv: new Uint8Array(32), pub: new Uint8Array(32) }),
		fetchPostingPubs: async () => [new Uint8Array(33).fill(2)],
		encryptPosting: async () => ({ ciphertext: '', ephemeralPub: '', nonce: '' }),
		decrypt: async (env) => ({
			text: atob(env.ciphertext).replace(/^\d+:/, ''),
			authenticated: true
		}),
		decryptSelfCopy: async (env) => atob(env.selfCiphertext ?? ''),
		pinnedPeerPubs: () => [new Uint8Array(32).fill(7)],
		onChange: () => undefined,
		orderOwnerOf,
		subscribeStream: (h) => {
			snap = h.onSnapshot;
			return () => undefined;
		}
	};
	const c = createConversationController(deps);
	c.start();
	return {
		async deliver(items: ChatMessageRecord[]) {
			snap?.(items);
			await vi.advanceTimersByTimeAsync(0);
		},
		destroy: () => c.destroy()
	};
}

beforeEach(() => {
	vi.useFakeTimers();
	ts.clearAllTradeStates();
	__resetOrderParties();
});
afterEach(() => {
	vi.useRealTimers();
});

describe('our own Payment Receipt read back from the chain', () => {
	it('is recorded again after a reload, as ours', async () => {
		const c = controller(
			ORDER,
			vi.fn(async () => 'khrom')
		);
		await c.deliver([ownRec(ORDER, funds(ORDER))]);
		const st = ts.getTradeState('khrom', ORDER);
		expect(st?.phase).toBe('paid');
		expect(st?.receiptFromMe).toBe(true);
		expect(st?.receiptFromPeer).toBeUndefined();
		expect(st?.engagedPeer).toBe('khrom');
		c.destroy();
	});

	it('naming another order than its thread’s: nothing is recorded', async () => {
		const c = controller(
			OTHER,
			vi.fn(async () => 'khrom')
		);
		await c.deliver([ownRec(OTHER, funds(ORDER))]);
		expect(ts.getTradeState('khrom', ORDER)).toBeNull();
		expect(ts.getTradeState('khrom', OTHER)).toBeNull();
		c.destroy();
	});

	it('an order owned by neither of us: nothing is recorded', async () => {
		const c = controller(
			ORDER,
			vi.fn(async () => false as const)
		);
		await c.deliver([ownRec(ORDER, funds(ORDER))]);
		expect(ts.getTradeState('khrom', ORDER)).toBeNull();
		c.destroy();
	});
});
