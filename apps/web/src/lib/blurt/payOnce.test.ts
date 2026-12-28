/**
 * A listing fee, a Featured spot and a first-message fee are paid once, however
 * often the connection drops. The real ops, with only the chain pretended.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import {
	BroadcastUnavailableError,
	ChainRejectedError,
	PaymentNotSentError,
	PaymentUnclearError
} from './broadcastTransport';

const send = vi.fn();
const settle = vi.fn();
vi.mock('./sendOnce', () => ({
	sendOnce: (...a: unknown[]) => send(...a),
	settle: (...a: unknown[]) => settle(...a)
}));
const prepare = vi.fn(async (_id: string, payload: unknown) => ({ payload }));
vi.mock('$blurt/sign', () => ({ prepareUnsignedOrderWithFee: prepare }));
let me = 'sam';
vi.mock('$blurt/ops/profile', () => ({
	getUserBlurtAccount: () => me,
	BroadcastError: class extends Error {}
}));
vi.mock('./accountBinding', () => ({
	resolveBroadcastAccount: async () => me,
	assertKeyControlsAccount: async () => {}
}));
vi.mock('$stores/instance', () => ({ getInstanceSnapshot: () => ({ operator_tag: null }) }));

const { paymentChecking, payOnce } = await import('./payOnce');
const { broadcastNewOrder } = await import('./ops/order');
const { broadcastFeatureBid } = await import('./ops/featureBid');
const { broadcastStrangerFee } = await import('./ops/strangerFee');

const sign = vi.fn(async (tx: object) => ({ ...tx, signatures: ['s'] }) as never);
const live = {} as never;
const order = (terms = 'cash only') =>
	broadcastNewOrder(
		live,
		sign,
		{
			side: 'sell',
			asset: 'BTC',
			fiatCurrency: 'USD',
			amountMin: null,
			amountMax: null,
			priceModel: { kind: 'fixed', price: 1 },
			locationRegion: '',
			paymentMethods: ['cash'],
			terms,
			expiresAt: null,
			feeMethod: 'blurt'
		} as never,
		1,
		10
	);
const bid = (hours = 24) =>
	broadcastFeatureBid(live, sign, {
		orderPermlink: 'my-order',
		hoursRequested: hours,
		feeBlurtPerHour: 5
	});
const hello = (to = 'rita') => broadcastStrangerFee(live, sign, to, 5);

let n = 0;
beforeEach(() => {
	me = `sam${++n}`; // nothing left over from the test before
	for (const f of [send, settle, prepare, sign]) f.mockClear();
	send.mockReset().mockResolvedValue({ kind: 'sent', trxId: 'first', block: 7 });
	settle.mockReset();
});

describe.each([
	['a paid listing', order as () => Promise<{ trx_id: string; block_num: number }>],
	['a Featured spot', bid as () => Promise<{ trx_id: string; block_num: number }>],
	['a first message', hello as () => Promise<{ trx_id: string; block_num: number }>]
])('%s', (_name, pay) => {
	it('goes through: the id and the block', async () => {
		expect(await pay()).toMatchObject({ trx_id: 'first', block_num: 7 });
	});
	it('unclear, then it had landed: the next try signs and pays nothing', async () => {
		send.mockResolvedValue({ kind: 'unclear' });
		await expect(pay()).rejects.toBeInstanceOf(PaymentUnclearError);
		const first = send.mock.calls[0]![0];
		settle.mockResolvedValue({ kind: 'sent', trxId: 'first', block: 9 });
		expect(await pay()).toMatchObject({ trx_id: 'first', block_num: 9 });
		expect(settle).toHaveBeenCalledWith(first);
		expect(sign).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledTimes(1);
		// Done with: paying for it again is a new payment.
		send.mockResolvedValue({ kind: 'sent', trxId: 'second', block: 11 });
		expect(await pay()).toMatchObject({ trx_id: 'second' });
	});
	it('unclear and still unclear: nothing new is signed', async () => {
		send.mockResolvedValue({ kind: 'unclear' });
		settle.mockResolvedValue({ kind: 'unclear' });
		for (let i = 0; i < 3; i++) await expect(pay()).rejects.toBeInstanceOf(PaymentUnclearError);
		expect(sign).toHaveBeenCalledTimes(1);
	});
	it.each([{ kind: 'not_sent' }, { kind: 'rejected', error: new ChainRejectedError('x') }])(
		'unclear, then it never landed ($kind): paid afresh',
		async (gone) => {
			send.mockResolvedValueOnce({ kind: 'unclear' });
			await expect(pay()).rejects.toBeInstanceOf(PaymentUnclearError);
			settle.mockResolvedValue(gone);
			send.mockResolvedValue({ kind: 'sent', trxId: 'second', block: 11 });
			expect(await pay()).toMatchObject({ trx_id: 'second', block_num: 11 });
		}
	);
	it('refused, or not sent for sure: said as such', async () => {
		const error = new ChainRejectedError('insufficient funds');
		send.mockResolvedValueOnce({ kind: 'rejected', error });
		await expect(pay()).rejects.toBe(error);
		send.mockResolvedValueOnce({ kind: 'not_sent' });
		await expect(pay()).rejects.toBeInstanceOf(PaymentNotSentError);
		expect(settle).not.toHaveBeenCalled();
	});
	it('another account is another payment', async () => {
		send.mockResolvedValueOnce({ kind: 'unclear' });
		await expect(pay()).rejects.toBeInstanceOf(PaymentUnclearError);
		me = `${me}x`;
		await pay();
		expect(settle).not.toHaveBeenCalled();
		expect(sign).toHaveBeenCalledTimes(2);
	});
});

describe('what is the same payment', () => {
	it('an order: its content, not its random permlink; the first one’s permlink comes back', async () => {
		send.mockResolvedValueOnce({ kind: 'unclear' });
		await expect(order()).rejects.toBeInstanceOf(PaymentUnclearError);
		const permlink = (prepare.mock.calls[0]![1] as { permlink: string }).permlink;
		settle.mockResolvedValue({ kind: 'sent', trxId: 'first' });
		const r = await order();
		expect(r.permlink).toBe(permlink);
		expect(r.payload.permlink).toBe(permlink);
		expect(r.block_num).toBe(0);
	});
	it('a changed order, other hours, another person: a payment of its own', async () => {
		send.mockResolvedValue({ kind: 'unclear' });
		for (const f of [order, bid, hello] as const)
			await expect((f as () => Promise<unknown>)()).rejects.toBeInstanceOf(PaymentUnclearError);
		send.mockResolvedValue({ kind: 'sent', trxId: 'other', block: 3 });
		expect((await order('bank transfer')).trx_id).toBe('other');
		expect((await bid(48)).trx_id).toBe('other');
		expect((await hello('bob')).trx_id).toBe('other');
		expect(settle).not.toHaveBeenCalled();
	});
});

describe('payOnce', () => {
	it('says when it is checking, and stops saying it on every way out', async () => {
		const seen: boolean[] = [];
		const stop = paymentChecking.subscribe((v) => seen.push(v));
		send.mockImplementation(async (_tx: unknown, onChecking: () => void) => {
			onChecking();
			expect(get(paymentChecking)).toBe(true);
			return { kind: 'unclear' };
		});
		const make = async () => ({ signed: {} as never, result: {} });
		await expect(payOnce('p', make)).rejects.toThrow();
		expect(get(paymentChecking)).toBe(false);
		settle.mockImplementation(async () => {
			expect(get(paymentChecking)).toBe(true);
			return { kind: 'sent', trxId: 'x' };
		});
		await payOnce('p', make);
		expect(seen).toEqual([false, true, false, true, false]);
		stop();
	});
	it('nothing signed (wrong password, offline): the reason, and nothing is kept', async () => {
		const err = new BroadcastUnavailableError('offline');
		await expect(payOnce('q', () => Promise.reject(err))).rejects.toBe(err);
		await payOnce('q', async () => ({ signed: {} as never, result: {} }));
		expect(settle).not.toHaveBeenCalled();
	});
});
