// @vitest-environment jsdom
/**
 * SendBlurtModal, scan to pay: a shop's code fills the screen, both accounts
 * are checked, and what is signed is exactly what is shown, with either way of
 * signing. After an unclear answer there is no "try again".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readable, writable } from 'svelte/store';

vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
vi.mock('svelte-i18n', async (orig) => ({
	...((await orig()) as object),
	_: readable((k: string, o?: { values?: Record<string, unknown> }) =>
		o?.values ? `${k} ${JSON.stringify(o.values)}` : k
	),
	locale: readable('en')
}));
const identity = writable<unknown>({ activePublicKey: new Uint8Array(33) });
vi.mock('$stores/identity', () => ({ liveIdentity: identity, isPairedReadOnly: readable(false) }));
vi.mock('$stores/chainFee', () => ({
	chainFee: readable({ operationFlatFeeBlurt: 0.05, bandwidthKbytesFeeBlurt: 0.2 })
}));
const lookup = vi.fn();
vi.mock('$blurt/accountBalance', () => ({
	fetchAccountBalance: (_o: string, a: string) => lookup(a)
}));
const chainTime = vi.fn();
vi.mock('$blurt/broadcastTransport', async (orig) => ({
	...((await orig()) as object),
	fetchChainTime: () => chainTime()
}));
class PriceEndedError extends Error {}
const prepare = vi.fn();
vi.mock('$blurt/sign', () => ({
	PriceEndedError,
	PRICE_END_MARGIN_MS: 5_000,
	prepareUnsignedTransfers: (...a: unknown[]) => prepare(...a),
	signTransferWithKey: (tx: object) => ({ ...tx, signatures: ['s'] }),
	signedTransactionId: () => 'id1'
}));
const send = vi.fn();
const settle = vi.fn();
vi.mock('$blurt/sendOnce', () => ({
	sendOnce: (...a: unknown[]) => send(...a),
	settle: (...a: unknown[]) => settle(...a)
}));
vi.mock('$crypto/runWithActiveKey', () => ({
	runWithActiveKey: async (pw: string, fn: (k: Uint8Array) => Promise<unknown>) =>
		pw === 'right'
			? { ok: true, value: await fn(new Uint8Array(32)) }
			: { ok: false, kind: 'bad_password' }
}));
const scalar = new Uint8Array(32).fill(7);
vi.mock('$crypto/activeKeyUnlock', () => ({
	resolveActiveKey: async () => ({ ok: true, scalar })
}));
vi.mock('$blurt/accountKeys', () => ({ fetchAccountKeysForSigning: async () => ({}) }));

/** The camera overlay: only what it hands back matters here. */
let scanner: { onPayment: (r: unknown) => void; onShopOpened: () => void } | null = null;
vi.mock('$components/RecipientQrScanner.svelte', () => ({
	default: (_anchor: unknown, props: typeof scanner) => void (scanner = props)
}));

const { flushSync, mount, unmount } = await import('svelte');
const { readPaymentQr } = await import('$blurt/paymentQr');
const { billKey, unclearPayments } = await import('$blurt/unclearPayments');
const { default: SendBlurtModal } = await import('./SendBlurtModal.svelte');

const CODE = 'blurt:green-fork?amount=12100.007&memo=482915037&tip=sally-purse:2000';
const BILL = { to: 'green-fork', amount: '10100.007 BLURT', memo: '482915037' };
const TIP = { to: 'sally-purse', amount: '2000.000 BLURT', memo: '482915037' };
const ALL = { to: 'green-fork', amount: '12100.007 BLURT', memo: '482915037' };

let app: ReturnType<typeof mount> | null = null;
const onDone = vi.fn();
const onCancel = vi.fn();
beforeEach(() => {
	vi.useFakeTimers();
	identity.set({ activePublicKey: new Uint8Array(33) });
	lookup.mockReset().mockResolvedValue({ kind: 'ok' });
	prepare.mockReset().mockImplementation(async (from: string, legs: unknown) => ({ from, legs }));
	send.mockReset().mockResolvedValue({ kind: 'sent', trxId: 'id1' });
	settle.mockReset();
	unclearPayments.clear();
	localStorage.clear();
	chainTime.mockReset().mockImplementation(async () => Date.now());
	onDone.mockReset();
	onCancel.mockReset();
	scalar.fill(7);
});
afterEach(() => {
	if (app) unmount(app);
	app = null;
	document.body.innerHTML = '';
	vi.useRealTimers();
});
async function settleUi(ms = 0) {
	for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0);
	flushSync();
}
/** Render, then paste the code: the same road a scan takes from there. */
async function open(code = CODE, blurtBalance = 50_000) {
	const t = document.createElement('div');
	document.body.appendChild(t);
	app = mount(SendBlurtModal, {
		target: t,
		props: { account: 'customer', blurtBalance, onDone, onCancel }
	});
	flushSync();
	const e = new Event('paste', { bubbles: true, cancelable: true });
	Object.assign(e, { clipboardData: { getData: () => code } });
	t.querySelector('input[type="text"]')!.dispatchEvent(e);
	flushSync();
	await settleUi();
	return { t, pasted: e };
}
const byId = (t: HTMLElement, id: string) => t.querySelector(`[data-testid="${id}"]`);
const button = (t: HTMLElement, label: string) =>
	[...t.querySelectorAll('button')].find((b) => b.textContent!.trim().startsWith(label))!;
async function password(t: HTMLElement, v: string) {
	const i = t.querySelector('input[type="password"]') as HTMLInputElement;
	i.value = v;
	i.dispatchEvent(new Event('input', { bubbles: true }));
	flushSync();
}
const SEND = 'profile.send.pay_confirm';

describe('SendBlurtModal: a shop’s payment', () => {
	it("a bill from a shop's page opens on the same screen: checked, no form, nothing sent", async () => {
		const read = readPaymentQr(CODE);
		if (read.kind !== 'payment') throw new Error('test code');
		const t = document.createElement('div');
		document.body.appendChild(t);
		app = mount(SendBlurtModal, {
			target: t,
			props: {
				account: 'customer',
				blurtBalance: 50_000,
				payment: read.request,
				onDone,
				onCancel
			}
		});
		flushSync();
		expect(byId(t, 'payment-bill')).not.toBeNull(); // from the first moment
		await settleUi();
		expect(lookup.mock.calls.map((c) => c[0]).sort()).toEqual(['green-fork', 'sally-purse']);
		expect(button(t, SEND).disabled).toBe(true);
		await password(t, 'right');
		expect(button(t, SEND).disabled).toBe(false);
		expect(prepare).not.toHaveBeenCalled();
	});
	it('shows both transfers and the total, locked, before the password', async () => {
		const { t } = await open();
		const bill = byId(t, 'payment-bill')!.textContent!;
		for (const s of [
			'12,100.007',
			'@green-fork',
			'10,100.007',
			'@sally-purse',
			'2,000 BLURT',
			'482915037'
		])
			expect(bill).toContain(s);
		expect(
			t.querySelector('input[type="text"]:not([name="username"]):not([autocomplete="username"])')
		).toBeNull();
		expect(button(t, SEND).disabled).toBe(true);
		expect(prepare).not.toHaveBeenCalled();
	});
	it('one password, one transaction with exactly the two transfers, then Paid', async () => {
		const { t } = await open();
		await password(t, 'right');
		button(t, SEND).click();
		await settleUi();
		expect(prepare.mock.calls).toEqual([['customer', [BILL, TIP], undefined]]);
		expect(send).toHaveBeenCalledTimes(1);
		const paid = byId(t, 'payment-sent')!.textContent!;
		for (const s of ['12,100.007', 'profile.send.paid_to', 'profile.send.tipped_to'])
			expect(paid).toContain(s);
		for (const s of ['profile.send.pay_to', 'profile.send.pay_tip']) expect(paid).not.toContain(s);
		expect(onDone).not.toHaveBeenCalled();
		button(t, 'profile.send.done').click();
		expect(onDone).toHaveBeenCalledTimes(1);
	});
	it('Paid links to the payment on this site’s block explorer, instead of showing its long id', async () => {
		const trxId = '3f9c'.repeat(10);
		send.mockResolvedValue({ kind: 'sent', trxId, block: 60000005 });
		const { t } = await open();
		await password(t, 'right');
		button(t, SEND).click();
		await settleUi();
		expect(byId(t, 'payment-explorer')!.getAttribute('href')).toBe(
			`/en/explorer/tx/${trxId}?block=60000005`
		);
		expect(byId(t, 'payment-sent')!.textContent).not.toContain(trxId);
	});
	it('no tip: one transfer of the whole amount', async () => {
		const { t } = await open(CODE.replace(/&tip.*/, ''));
		await password(t, 'right');
		button(t, SEND).click();
		await settleUi();
		expect(prepare.mock.calls).toEqual([['customer', [ALL], undefined]]);
	});
	it.each([
		['does not exist', CODE],
		['is the customer', CODE.replace('sally-purse', 'customer')],
		['is the shop', CODE.replace('sally-purse', 'green-fork')]
	])(
		'the tip account %s: everything goes to the shop, and the screen says so',
		async (_n, code) => {
			lookup.mockImplementation(async (a: string) => ({
				kind: a === 'sally-purse' ? 'not_found' : 'ok'
			}));
			const { t } = await open(code);
			expect(byId(t, 'tip-unusable')).not.toBeNull();
			await password(t, 'right');
			button(t, SEND).click();
			await settleUi();
			expect(prepare.mock.calls).toEqual([['customer', [ALL], undefined]]);
		}
	);
	it('the shop account does not exist, or is the customer: no sending', async () => {
		lookup.mockResolvedValue({ kind: 'not_found' });
		const a = await open();
		await password(a.t, 'right');
		expect(button(a.t, SEND).disabled).toBe(true);
		unmount(app!);
		lookup.mockResolvedValue({ kind: 'ok' });
		const b = await open(CODE.replace('green-fork', 'customer'));
		await password(b.t, 'right');
		expect(button(b.t, SEND).disabled).toBe(true);
	});
	it('a failed look at an account is repeated by itself; the tip is not dropped for it', async () => {
		let n = 0;
		lookup.mockImplementation(async (a: string) =>
			a === 'sally-purse' && ++n < 3 ? { kind: 'error', message: 'x' } : { kind: 'ok' }
		);
		const { t } = await open();
		await password(t, 'right');
		expect(button(t, SEND).disabled).toBe(true);
		await settleUi(2_500);
		expect(byId(t, 'tip-unusable')).toBeNull();
		expect(button(t, SEND).disabled).toBe(false);
	});
	it('the tip account cannot be checked at all: no sending, no silent change; one tap checks again', async () => {
		let up = false;
		lookup.mockImplementation(async (a: string) =>
			a === 'sally-purse' && !up ? { kind: 'error', message: 'x' } : { kind: 'ok' }
		);
		const { t } = await open();
		await password(t, 'right');
		await settleUi(10_000);
		expect(byId(t, 'tip-unusable')).toBeNull();
		expect(button(t, SEND).disabled).toBe(true);
		up = true;
		button(t, 'common.retry').click();
		await settleUi();
		expect(button(t, SEND).disabled).toBe(false);
	});
	it('covers the amount but not the network fee: says how much is missing, signs nothing', async () => {
		const { t } = await open(CODE, 12_100.007);
		await password(t, 'right');
		expect(byId(t, 'payment-short')!.textContent).toContain('0.300');
		expect(button(t, SEND).disabled).toBe(true);
	});
	it('with exactly the amount and the fee it can be paid', async () => {
		const { t } = await open(CODE, 12_100.307);
		await password(t, 'right');
		expect(byId(t, 'payment-short')).toBeNull();
		expect(button(t, SEND).disabled).toBe(false);
	});
	it('a wrong password keeps the bill on the screen', async () => {
		const { t } = await open();
		await password(t, 'wrong');
		button(t, SEND).click();
		await settleUi();
		expect(byId(t, 'payment-bill')).not.toBeNull();
		expect(t.textContent).toContain('profile.wallet.error_bad_password');
		expect(send).not.toHaveBeenCalled();
	});
	it('an Active key typed in for this payment signs the same two transfers, and is wiped', async () => {
		identity.set({ activePublicKey: null });
		const { t } = await open();
		const key = t.querySelector('input[type="password"]') as HTMLInputElement;
		key.value = '5Jxxxx';
		key.dispatchEvent(new Event('input', { bubbles: true }));
		flushSync();
		button(t, 'unlock_active.').click();
		await settleUi();
		expect(prepare.mock.calls).toEqual([['customer', [BILL, TIP], undefined]]);
		expect(byId(t, 'payment-sent')).not.toBeNull();
		expect(scalar.every((b) => b === 0)).toBe(true);
	});
	it('nothing was sent for sure: "try again" brings the same bill back', async () => {
		send.mockResolvedValue({ kind: 'not_sent' });
		const { t } = await open();
		await password(t, 'right');
		button(t, SEND).click();
		await settleUi();
		expect(t.textContent).toContain('profile.send.error_not_sent');
		button(t, 'common.retry').click();
		flushSync();
		expect(byId(t, 'payment-bill')!.textContent).toContain('482915037');
	});
	it('not clear: only "check again", which asks about the SAME transaction', async () => {
		send.mockImplementation(async (_tx: unknown, onChecking: () => void) => {
			onChecking();
			return { kind: 'unclear' };
		});
		settle.mockResolvedValue({ kind: 'sent', trxId: 'id1' });
		const { t } = await open();
		await password(t, 'right');
		button(t, SEND).click();
		await settleUi();
		expect(byId(t, 'payment-unclear')).not.toBeNull();
		expect(button(t, 'common.retry')).toBeUndefined();
		expect(button(t, SEND)).toBeUndefined();
		button(t, 'profile.send.check_again').click();
		await settleUi();
		expect(settle.mock.calls[0]![0]).toBe(send.mock.calls[0]![0]);
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(byId(t, 'payment-sent')).not.toBeNull();
	});
	describe('closed on "check again", then the same bill once more', () => {
		async function unclearOnce() {
			send.mockResolvedValue({ kind: 'unclear' });
			const { t } = await open();
			await password(t, 'right');
			button(t, SEND).click();
			await settleUi();
			unmount(app!);
			document.body.innerHTML = '';
		}
		it('the first payment is asked about, nothing new is signed', async () => {
			await unclearOnce();
			settle.mockResolvedValue({ kind: 'sent', trxId: 'id1' });
			// Its tip can't be sent any more: still the same bill.
			lookup.mockImplementation(async (a: string) => ({
				kind: a === 'sally-purse' ? 'not_found' : 'ok'
			}));
			const { t } = await open();
			expect(byId(t, 'payment-unclear')).not.toBeNull();
			expect(button(t, SEND)).toBeUndefined();
			button(t, 'profile.send.check_again').click();
			await settleUi();
			expect(byId(t, 'payment-sent')).not.toBeNull();
			expect(prepare).toHaveBeenCalledTimes(1);
			expect(unclearPayments.size).toBe(0);
		});
		it('nothing was sent after all: the bill comes back and can be paid', async () => {
			await unclearOnce();
			settle.mockResolvedValue({ kind: 'not_sent' });
			const { t } = await open();
			button(t, 'profile.send.check_again').click();
			await settleUi();
			button(t, 'common.retry').click();
			flushSync();
			send.mockResolvedValue({ kind: 'sent', trxId: 'id2' });
			await password(t, 'right');
			button(t, SEND).click();
			await settleUi();
			expect(byId(t, 'payment-sent')).not.toBeNull();
			expect(prepare).toHaveBeenCalledTimes(2);
		});
		it('another sale (its memo) is another payment', async () => {
			await unclearOnce();
			const { t } = await open(CODE.replace('482915037', '482915038'));
			expect(byId(t, 'payment-unclear')).toBeNull();
			expect(button(t, SEND)).toBeDefined();
		});
		it.each([true, false])(
			'typed by hand (Active key on this phone: %s): asked too',
			async (has) => {
				identity.set({ activePublicKey: has ? new Uint8Array(33) : null });
				const { t } = await open('nothing');
				const type = async (sel: string, v: string) => {
					const i = t.querySelector(sel) as HTMLInputElement;
					i.value = v;
					i.dispatchEvent(new Event('input', { bubbles: true }));
					flushSync();
				};
				await type('input[type="text"]', 'friend');
				await type('input[inputmode="decimal"]', '5');
				await settleUi(500);
				const signed = { signatures: ['s'] } as never;
				unclearPayments.set(
					billKey('customer', [{ to: 'friend', amount: '5.000 BLURT', memo: '' }]),
					{
						signed,
						legs: [{ to: 'friend', amount: '5.000 BLURT', memo: '' }]
					}
				);
				await password(t, 'right');
				[...t.querySelectorAll('button')]
					.filter((b) => !b.disabled)
					.at(-1)!
					.click();
				await settleUi();
				expect(byId(t, 'payment-unclear')).not.toBeNull();
				expect(prepare).not.toHaveBeenCalled();
				if (!has) expect(scalar.every((b) => b === 0)).toBe(true);
			}
		);
	});
	describe('the same bill opened again after paying', () => {
		const TRX = 'c'.repeat(40);
		async function payAndClose(code = CODE) {
			send.mockResolvedValue({ kind: 'sent', trxId: TRX, block: 9 });
			const { t } = await open(code);
			await password(t, 'right');
			button(t, SEND).click();
			await settleUi();
			expect(t.textContent).toContain('profile.send.paid_title');
			unmount(app!);
			document.body.innerHTML = '';
		}
		it('says it was sent, with the receipt and no Send button', async () => {
			await payAndClose();
			const { t } = await open();
			expect(t.textContent).toContain('profile.send.already_title');
			expect(t.textContent).toContain('profile.send.already_body');
			expect(byId(t, 'payment-explorer')!.getAttribute('href')).toContain(TRX);
			expect(button(t, SEND)).toBeUndefined();
			expect(t.querySelector('input')).toBeNull();
		});
		it('"send it again" is there for the other half of a shared bill, and is asked once', async () => {
			await payAndClose();
			const { t } = await open();
			(byId(t, 'send-again') as HTMLElement).click();
			flushSync();
			await password(t, 'right');
			button(t, SEND).click();
			await settleUi();
			expect(t.textContent).toContain('profile.send.paid_title');
			expect(prepare).toHaveBeenCalledTimes(2);
		});
		it('paid in another tab while this one still shows it: Send only says so', async () => {
			const { t } = await open();
			await password(t, 'right');
			localStorage.setItem(
				'morphit.paidBills.v1',
				JSON.stringify([{ from: 'customer', legs: [BILL, TIP], trxId: TRX }])
			);
			button(t, SEND).click();
			await settleUi();
			expect(t.textContent).toContain('profile.send.already_title');
			expect(prepare).not.toHaveBeenCalled();
		});
		it('another sale, another account or a code without a memo can be paid', async () => {
			await payAndClose();
			const other = await open(CODE.replace('482915037', '482915038'));
			expect(button(other.t, SEND)).toBeDefined();
			unmount(app!);
			document.body.innerHTML = '';
			await payAndClose('blurt:green-fork?amount=5');
			const again = await open('blurt:green-fork?amount=5');
			expect(button(again.t, SEND)).toBeDefined();
			expect(localStorage.getItem('morphit.paidBills.v1')).not.toContain('"5.000 BLURT"');
		});
	});
	it("the shop's page was opened: a bill already on this screen goes too", async () => {
		const { t } = await open();
		button(t, 'profile.send.pay_rescan').click();
		await settleUi();
		scanner!.onShopOpened();
		expect(onCancel).toHaveBeenCalledTimes(1);
	});
	describe('a price that ends', () => {
		const END = 1798422000;
		const timed = `${CODE}&expires=${END}`;
		/** `left` seconds before the end by the CHAIN; the phone is `off` ms wrong. */
		function clocks(left: number, off = 0) {
			vi.setSystemTime(END * 1000 - left * 1000 + off);
			chainTime.mockImplementation(async () => Date.now() - off);
		}
		it.each([
			['right', 0],
			['10 minutes fast', 600_000],
			['10 minutes slow', -600_000]
		])(
			'counts down by the chain’s clock, the phone being %s, and then sends nothing',
			async (_n, off) => {
				clocks(100, off);
				const { t } = await open(timed);
				await password(t, 'right');
				expect(byId(t, 'price-left')!.textContent).toContain('1:40');
				expect(button(t, SEND).disabled).toBe(false);
				await settleUi(94_000);
				expect(button(t, SEND).disabled).toBe(false);
				await settleUi(2_000);
				expect(byId(t, 'price-ended')).not.toBeNull();
				expect(byId(t, 'price-left')).toBeNull();
				expect(button(t, SEND)).toBeUndefined();
				expect(prepare).not.toHaveBeenCalled();
			}
		);
		it.each([
			[118, 'fuse_waiting', false, false],
			[60, 'fuse_hurry', true, false],
			[30, 'fuse_hot', true, true]
		])(
			'the fuse with %d s left: %s, burning down with the shop’s',
			async (left, words, hurry, hot) => {
				clocks(left);
				const { t } = await open(timed);
				const fuse = byId(t, 'price-left')!;
				expect(fuse.textContent).toContain(`profile.send.${words}`);
				expect(fuse.classList.contains('hurry')).toBe(hurry);
				expect(fuse.classList.contains('hot')).toBe(hot);
				expect(fuse.querySelector('.fire')).not.toBeNull();
				const width = () => parseFloat((fuse.querySelector('.rope') as HTMLElement).style.width);
				expect(width()).toBeCloseTo((left / 120) * 100, 0);
				await settleUi(6_000);
				expect(width()).toBeCloseTo(((left - 6) / 120) * 100, 0);
			}
		);
		it('while it is being sent the flame is out and the clock stands still', async () => {
			clocks(100);
			send.mockImplementation(() => new Promise(() => {}));
			const { t } = await open(timed);
			await password(t, 'right');
			button(t, SEND).click();
			await settleUi();
			// Nothing left to type or press, except the button that says so.
			expect(t.querySelector('input[type="password"]')).toBeNull();
			expect([...t.querySelectorAll('button')].map((b) => b.disabled)).toEqual([true]);
			const before = byId(t, 'price-left')!.textContent;
			expect(byId(t, 'price-left')!.querySelector('.fire')).toBeNull();
			await settleUi(200_000);
			expect(byId(t, 'price-left')!.textContent).toBe(before);
		});
		it('already over when scanned: said at once', async () => {
			clocks(-30);
			const { t } = await open(timed);
			expect(byId(t, 'price-ended')!.textContent).toContain('profile.send.fuse_ended');
			expect(byId(t, 'price-ended')!.querySelector('.fire')).toBeNull();
			// No password to type, no Send: the next step is the new code.
			expect(t.querySelector('input[type="password"]')).toBeNull();
			expect(button(t, SEND)).toBeUndefined();
		});
		it('the end goes to the signer, which has the last word: too late sends nothing', async () => {
			clocks(100);
			prepare.mockRejectedValue(new PriceEndedError());
			const { t } = await open(timed);
			await password(t, 'right');
			button(t, SEND).click();
			await settleUi();
			expect(prepare.mock.calls).toEqual([['customer', [BILL, TIP], END * 1000]]);
			expect(send).not.toHaveBeenCalled();
			expect(byId(t, 'price-ended')).not.toBeNull();
			expect(byId(t, 'payment-bill')).not.toBeNull();
		});
		it('an Active key typed in is held to the same end', async () => {
			clocks(100);
			identity.set({ activePublicKey: null });
			prepare.mockRejectedValue(new PriceEndedError());
			const { t } = await open(timed);
			const key = t.querySelector('input[type="password"]') as HTMLInputElement;
			key.value = '5Jxxxx';
			key.dispatchEvent(new Event('input', { bubbles: true }));
			flushSync();
			button(t, 'unlock_active.').click();
			await settleUi();
			expect(prepare.mock.calls[0]![2]).toBe(END * 1000);
			expect(send).not.toHaveBeenCalled();
			expect(byId(t, 'price-ended')).not.toBeNull();
			expect(scalar.every((b) => b === 0)).toBe(true);
		});
		it('the chain’s time cannot be read at first: asked again; never known: the signer decides', async () => {
			clocks(100);
			chainTime.mockResolvedValueOnce(null);
			const a = await open(timed);
			expect(byId(a.t, 'price-left')).toBeNull();
			await settleUi(1_500);
			expect(byId(a.t, 'price-left')).not.toBeNull();
			unmount(app!);
			chainTime.mockResolvedValue(null);
			chainTime.mockImplementation(async () => null);
			const b = await open(timed);
			await settleUi(5_000);
			await password(b.t, 'right');
			button(b.t, SEND).click();
			await settleUi();
			expect(prepare.mock.calls[0]![2]).toBe(END * 1000);
		});
		it('a new code after one that ended starts afresh', async () => {
			clocks(-30);
			const { t } = await open(timed);
			expect(byId(t, 'price-ended')).not.toBeNull();
			button(t, 'profile.send.pay_rescan').click();
			await settleUi();
			await vi.dynamicImportSettled();
			await settleUi();
			const next = readPaymentQr(`${CODE}&expires=${END + 120}`);
			scanner!.onPayment((next as { request: unknown }).request);
			flushSync();
			await settleUi();
			expect(byId(t, 'price-ended')).toBeNull();
			expect(byId(t, 'price-left')).not.toBeNull();
		});
		it('no end time: no countdown, and it can be paid any time later', async () => {
			const { t } = await open();
			await settleUi(3_600_000);
			await password(t, 'right');
			expect(byId(t, 'price-left')).toBeNull();
			expect(chainTime).not.toHaveBeenCalled();
			expect(button(t, SEND).disabled).toBe(false);
		});
	});
	it('a pasted account name is pasted as usual, into the ordinary form', async () => {
		const plain = await open('blurt:green-fork');
		expect(plain.pasted.defaultPrevented).toBe(false);
		expect(byId(plain.t, 'payment-bill')).toBeNull();
		expect(plain.t.querySelector('input[inputmode="decimal"]')).not.toBeNull();
	});
	it('Cancel is the one way out; "Scan again" carries the wallet button’s icon', async () => {
		const { t } = await open();
		const rescan = button(t, 'profile.send.pay_rescan');
		expect(rescan.querySelector('[data-icon="scan"]')).not.toBeNull();
		button(t, 'common.cancel').click();
		expect(onCancel).toHaveBeenCalledTimes(1);
	});
});
