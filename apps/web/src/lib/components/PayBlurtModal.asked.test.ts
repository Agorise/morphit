// @vitest-environment jsdom
/**
 * PayBlurtModal (v1.24.11): the amount the other side asked for fills the
 * field but stays editable — a seller who wanted to sell at the live rate
 * could not change it (2026-12-21). The dialog says what was asked and how
 * far the typed amount is from it, warns when it is less, and says where the
 * market price came from.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readable } from 'svelte/store';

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
vi.mock('$stores/identity', () => ({ liveIdentity: readable(null) }));
vi.mock('$blurt/ops/profile', () => ({ getUserBlurtAccount: () => 'sampletrader' }));
vi.mock('$blurt/sign', () => ({
	prepareUnsignedTransfer: vi.fn(),
	signTransferWithKey: vi.fn(),
	broadcastSignedTransaction: vi.fn()
}));
vi.mock('$crypto/runWithActiveKey', () => ({ runWithActiveKey: vi.fn() }));

const { flushSync, mount, unmount } = await import('svelte');
const { default: PayBlurtModal } = await import('./PayBlurtModal.svelte');

let app: ReturnType<typeof mount> | null = null;
afterEach(() => {
	if (app) unmount(app);
	app = null;
	document.body.innerHTML = '';
});

function render(props: Record<string, unknown>) {
	const target = document.createElement('div');
	document.body.appendChild(target);
	app = mount(PayBlurtModal, {
		target,
		props: { recipient: 'swsbuyer', memo: '', onPaid: () => {}, onCancel: () => {}, ...props }
	});
	flushSync();
	return target;
}
function type(t: HTMLElement, v: string) {
	const input = t.querySelector('input[inputmode="decimal"]') as HTMLInputElement;
	input.value = v;
	input.dispatchEvent(new Event('input', { bubbles: true }));
	flushSync();
}
const text = (t: HTMLElement, id: string) =>
	t.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;

describe('PayBlurtModal: an asked amount (v1.24.11)', () => {
	it('fills the field, editable, and says what was asked', () => {
		const t = render({ amount: 2000, amountEditable: true, askedAmount: 2000 });
		const input = t.querySelector('input[inputmode="decimal"]') as HTMLInputElement;
		expect(input).not.toBeNull();
		expect(input.disabled).toBe(false);
		expect(input.value).toBe('2000');
		expect(text(t, 'pay-blurt-asked')).toContain('chat.pay_blurt.asked_line');
		expect(text(t, 'pay-blurt-asked')).toContain('2000.000 BLURT');
		expect(text(t, 'pay-blurt-asked-less')).toBeNull();
	});
	it('more than asked: how much more', () => {
		const t = render({ amount: 2000, amountEditable: true, askedAmount: 2000 });
		type(t, '2100.5');
		expect(text(t, 'pay-blurt-asked')).toContain('chat.pay_blurt.asked_more');
		expect(text(t, 'pay-blurt-asked')).toContain('100.500 BLURT');
	});
	it('less than asked: allowed (the order minimum is no floor), with an amber warning', () => {
		const t = render({ amount: 2000, amountEditable: true, askedAmount: 2000 });
		type(t, '1800');
		expect(text(t, 'pay-blurt-asked-less')).toContain('chat.pay_blurt.asked_less');
		expect(text(t, 'pay-blurt-asked-less')).toContain('200.000 BLURT');
		expect(t.textContent).not.toContain('chat.pay_blurt.error_below_min');
	});
	it('no ask: no asked line; the order minimum is still the floor', () => {
		const t = render({ amount: 500, amountEditable: true });
		expect(text(t, 'pay-blurt-asked')).toBeNull();
		type(t, '400');
		expect(t.textContent).toContain('chat.pay_blurt.error_below_min');
	});
	it('says where the market price came from, for a known and an unknown source', () => {
		const a = render({ amount: 500, amountEditable: true, rateSource: 'cexius' });
		expect(text(a, 'pay-blurt-rate-from')).toBe('chat.pay_blurt.rate_source.cexius');
		unmount(app!);
		app = null;
		const b = render({ amount: 500, amountEditable: true, rateSource: 'something_new' });
		expect(text(b, 'pay-blurt-rate-from')).toBe('chat.pay_blurt.rate_source.other');
		unmount(app!);
		app = null;
		const c = render({ amount: 500, amountEditable: true });
		expect(text(c, 'pay-blurt-rate-from')).toBeNull();
	});
});
