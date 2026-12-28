// @vitest-environment jsdom
/**
 * The first-message fee: a lost answer is not "payment failed". The window says
 * it is checking, says when it is not clear, and the Active key typed in for
 * it is gone the moment it has signed, not when the payment is through.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readable, writable } from 'svelte/store';
import { PaymentNotSentError, PaymentUnclearError } from '$blurt/broadcastTransport';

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
vi.mock('$stores/identity', () => ({
	liveIdentity: readable({ activePublicKey: null }),
	isPairedReadOnly: readable(false)
}));
vi.mock('$blurt/ops/profile', () => ({ getUserBlurtAccount: () => 'sam' }));
vi.mock('$stores/instance', () => ({ getInstanceSnapshot: () => ({ fee_recipient: 'fees' }) }));
vi.mock('$lib/indexer/client', () => ({
	getStrangerFeeQuote: async () => ({
		ok: true,
		data: { price_blurt: 5, multiplier: 1, recent_count: 0, base_blurt: 5 }
	})
}));
vi.mock('$lib/orders/listingFee', () => ({ fetchListingFee: async () => ({ kind: 'error' }) }));
vi.mock('$blurt/sign', () => ({ signOrderWithFeeWithKey: () => ({ signed: true }) }));
const checking = writable(false);
vi.mock('$blurt/payOnce', () => ({ paymentChecking: checking }));
const pay = vi.fn();
vi.mock('$blurt/ops/strangerFee', () => ({ broadcastStrangerFee: (...a: unknown[]) => pay(...a) }));
let unlocked: ((k: Uint8Array) => Promise<void>) | null = null;
vi.mock('$components/UnlockActiveKeyModal.svelte', () => ({
	default: (_a: unknown, p: { onUnlocked: typeof unlocked }) => void (unlocked = p.onUnlocked)
}));

const { flushSync, mount, unmount } = await import('svelte');
const { default: StrangerFeeModal } = await import('./StrangerFeeModal.svelte');

let app: ReturnType<typeof mount> | null = null;
afterEach(() => {
	if (app) unmount(app);
	app = null;
	document.body.innerHTML = '';
	checking.set(false);
});
const tick = async () => {
	for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
	flushSync();
};
async function open() {
	const target = document.createElement('div');
	document.body.appendChild(target);
	const onPaid = vi.fn();
	app = mount(StrangerFeeModal, {
		target,
		props: { live: {} as never, peer: 'rita', onPaid, onCancel: () => {} }
	});
	await tick();
	return { target, onPaid };
}

describe('StrangerFeeModal: paid once', () => {
	it('wipes the typed Active key right after signing, and says while it is checking', async () => {
		let finish!: () => void;
		pay.mockImplementation(async (_l: unknown, sign: (t: unknown) => Promise<unknown>) => {
			await sign({});
			checking.set(true);
			await new Promise<void>((r) => (finish = r));
		});
		const { target, onPaid } = await open();
		const key = new Uint8Array(32).fill(7);
		const done = unlocked!(key);
		await tick();
		expect(key.every((b) => b === 0)).toBe(true);
		expect(target.querySelector('[data-testid="payment-checking"]')).not.toBeNull();
		expect(onPaid).not.toHaveBeenCalled();
		finish();
		await done;
		expect(onPaid).toHaveBeenCalledTimes(1);
	});
	it.each([
		[new PaymentUnclearError(), 'common.broadcast_err.unclear'],
		[new PaymentNotSentError(), 'common.broadcast_err.not_sent'],
		[new Error('x'), 'chat.stranger_fee.error.broadcast_failed']
	])('%s', async (err, key) => {
		pay.mockRejectedValue(err);
		const { target, onPaid } = await open();
		await unlocked!(new Uint8Array(32));
		await tick();
		expect(target.textContent).toContain(key);
		expect(onPaid).not.toHaveBeenCalled();
	});
});
