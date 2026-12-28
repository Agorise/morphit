// @vitest-environment jsdom
/**
 * PayBlurtModal ("Pay now" in chat): a payment without a clear answer is
 * looked up on chain, never called failed. "Try again" comes only when nothing
 * was sent for sure, so nobody pays twice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readable, writable } from 'svelte/store';
import { BroadcastUnavailableError, ChainRejectedError } from '$blurt/broadcastTransport';

vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
vi.mock('svelte-i18n', async (orig) => ({
	...((await orig()) as object),
	_: readable((k: string) => k),
	locale: readable('en')
}));
const identity = writable<unknown>(null);
vi.mock('$stores/identity', () => ({ liveIdentity: identity, isPairedReadOnly: readable(false) }));
vi.mock('$blurt/ops/profile', () => ({ getUserBlurtAccount: () => 'buyer' }));
const prepare = vi.fn();
vi.mock('$blurt/sign', () => ({
	prepareUnsignedTransfer: (...a: unknown[]) => prepare(...a),
	signTransferWithKey: (tx: object) => ({ ...tx, signatures: ['s'] })
}));
const send = vi.fn();
const settle = vi.fn();
vi.mock('$blurt/sendOnce', () => ({
	sendOnce: (...a: unknown[]) => send(...a),
	settle: (...a: unknown[]) => settle(...a)
}));
vi.mock('$crypto/runWithActiveKey', () => ({
	runWithActiveKey: async (_pw: string, fn: (k: Uint8Array) => Promise<unknown>) => ({
		ok: true,
		value: await fn(new Uint8Array(32))
	})
}));
const scalar = new Uint8Array(32);
vi.mock('$crypto/activeKeyUnlock', () => ({
	resolveActiveKey: async () => ({ ok: true, scalar })
}));
vi.mock('$blurt/accountKeys', () => ({ fetchAccountKeysForSigning: async () => ({}) }));

const { flushSync, mount, unmount } = await import('svelte');
const { unclearPayments } = await import('$blurt/unclearPayments');
const { default: PayBlurtModal } = await import('./PayBlurtModal.svelte');

let app: ReturnType<typeof mount> | null = null;
let t: HTMLElement;
const onPaid = vi.fn();
const onCancel = vi.fn();
beforeEach(() => {
	identity.set({ activePublicKey: new Uint8Array(33) });
	scalar.fill(7);
	for (const f of [send, settle, prepare, onPaid, onCancel]) f.mockReset();
	prepare.mockImplementation(async (...a: unknown[]) => ({ a }));
	unclearPayments.clear();
	open();
});
function open(more: { amount?: number; orderPermlink?: string; recipient?: string } = {}) {
	if (app) unmount(app);
	document.body.innerHTML = '';
	t = document.createElement('div');
	document.body.appendChild(t);
	app = mount(PayBlurtModal, {
		target: t,
		props: {
			recipient: 'seller',
			memo: 'm1',
			amount: 500,
			amountEditable: true,
			orderPermlink: 'order-1',
			onPaid,
			onCancel,
			...more
		}
	});
	flushSync();
}
afterEach(() => {
	if (app) unmount(app);
	app = null;
	document.body.innerHTML = '';
});
async function settled() {
	for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
	flushSync();
}
const button = (label: string) =>
	[...t.querySelectorAll('button')].find((b) => b.textContent!.trim() === label);
const byId = (id: string) => t.querySelector(`[data-testid="${id}"]`);
async function pay() {
	const i = t.querySelector('input[type="password"]') as HTMLInputElement;
	i.value = 'pw';
	i.dispatchEvent(new Event('input', { bubbles: true }));
	flushSync();
	button('chat.pay_blurt.confirm')!.click();
	await settled();
}
const PAID = { trxId: 'id1', blockNum: 7, amount: 500 };

describe('PayBlurtModal: sent once', () => {
	it('paid: the parent gets the id, the block and the amount', async () => {
		send.mockResolvedValue({ kind: 'sent', trxId: 'id1', block: 7 });
		await pay();
		expect(prepare.mock.calls).toEqual([['buyer', 'seller', '500.000 BLURT', 'm1']]);
		expect(onPaid.mock.calls).toEqual([[PAID]]);
	});
	it('while it is being checked it says so, offers nothing to press, and stays open', async () => {
		let finish!: (o: unknown) => void;
		send.mockImplementation((_tx: unknown, onChecking: () => void) => {
			onChecking();
			return new Promise((r) => (finish = r));
		});
		await pay();
		expect(byId('payment-checking')).not.toBeNull();
		expect([...t.querySelectorAll('button')].every((b) => b.disabled)).toBe(true);
		t.querySelector('[role="dialog"]')!.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
		);
		expect(onCancel).not.toHaveBeenCalled();
		finish({ kind: 'sent', trxId: 'id1', block: 7 });
		await settled();
		expect(onPaid.mock.calls).toEqual([[PAID]]);
	});
	it('not clear: only "check again", about the SAME payment, then the parent is told', async () => {
		send.mockResolvedValue({ kind: 'unclear' });
		settle.mockResolvedValue({ kind: 'sent', trxId: 'id1' });
		await pay();
		expect(byId('payment-unclear')).not.toBeNull();
		expect(button('common.retry')).toBeUndefined();
		expect(button('chat.pay_blurt.confirm')).toBeUndefined();
		expect((t.querySelector('input[inputmode="decimal"]') as HTMLInputElement).disabled).toBe(true);
		button('profile.send.check_again')!.click();
		await settled();
		expect(settle.mock.calls[0]![0]).toBe(send.mock.calls[0]![0]);
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(onPaid.mock.calls).toEqual([[{ ...PAID, blockNum: 0 }]]);
	});
	it('closed on "check again" and opened anew: the first payment is asked about, not paid twice', async () => {
		send.mockResolvedValue({ kind: 'unclear' });
		settle.mockResolvedValue({ kind: 'sent', trxId: 'id1', block: 7 });
		await pay();
		// The live price moved: another amount is suggested by now.
		open({ amount: 505 });
		expect(byId('payment-unclear')).not.toBeNull();
		expect(button('chat.pay_blurt.confirm')).toBeUndefined();
		button('profile.send.check_again')!.click();
		await settled();
		expect(settle.mock.calls[0]![0]).toBe(send.mock.calls[0]![0]);
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(onPaid.mock.calls).toEqual([[PAID]]);
		// Known now: the next one is a new payment.
		open();
		expect(byId('payment-unclear')).toBeNull();
	});
	it('...another order or another person is another payment', async () => {
		send.mockResolvedValue({ kind: 'unclear' });
		await pay();
		open({ orderPermlink: 'order-2' });
		expect(byId('payment-unclear')).toBeNull();
		open({ recipient: 'someone' });
		expect(byId('payment-unclear')).toBeNull();
		open();
		expect(byId('payment-unclear')).not.toBeNull();
	});
	it.each([
		['it ran out', { kind: 'not_sent' }, 'profile.send.error_not_sent'],
		[
			'the chain refused it',
			{ kind: 'rejected', error: new ChainRejectedError('missing required active authority') },
			'chat.pay_blurt.error.chain_rejected'
		]
	])(
		'nothing was sent (%s): the reason, and "try again" with the amount kept',
		async (_n, o, key) => {
			send.mockResolvedValue(o);
			await pay();
			expect(t.textContent).toContain(key);
			expect(onPaid).not.toHaveBeenCalled();
			button('common.retry')!.click();
			flushSync();
			expect((t.querySelector('input[inputmode="decimal"]') as HTMLInputElement).value).toBe('500');
			expect(button('chat.pay_blurt.confirm')).toBeDefined();
		}
	);
	it('offline before anything was signed: nothing is sent, "try again"', async () => {
		prepare.mockRejectedValue(new BroadcastUnavailableError('offline'));
		await pay();
		expect(send).not.toHaveBeenCalled();
		expect(t.textContent).toContain('chat.pay_blurt.error.instance_unreachable');
		expect(button('common.retry')).toBeDefined();
	});
	it('an Active key typed in for this payment goes the same way, and is wiped', async () => {
		identity.set({ activePublicKey: null });
		flushSync();
		send.mockResolvedValue({ kind: 'unclear' });
		const key = t.querySelector('input[type="password"]') as HTMLInputElement;
		key.value = '5Jxxxx';
		key.dispatchEvent(new Event('input', { bubbles: true }));
		flushSync();
		[...t.querySelectorAll('button')]
			.filter((b) => !b.disabled)
			.at(-1)!
			.click();
		await settled();
		expect(scalar.every((b) => b === 0)).toBe(true);
		expect(byId('payment-unclear')).not.toBeNull();
		expect(onPaid).not.toHaveBeenCalled();
	});
});
