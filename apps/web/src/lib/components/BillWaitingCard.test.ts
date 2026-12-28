// @vitest-environment jsdom
/** The login page while a shop's bill waits: it can be copied into the app. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
	_: readable((k: string) => k),
	locale: readable('en')
}));
const copyText = vi.fn(async (_t: string) => true);
vi.mock('$lib/security/secureContext', () => ({ copyText: (t: string) => copyText(t) }));
const { flushSync, mount, unmount } = await import('svelte');
const { keepBillFromHash, takeBill } = await import('$blurt/shopBill');
const { default: BillWaitingCard } = await import('./BillWaitingCard.svelte');

const BILL = 'blurt:green-fork?amount=1&memo=7';
let app: ReturnType<typeof mount> | null = null;
function render(): HTMLElement {
	app = mount(BillWaitingCard, { target: document.body });
	flushSync();
	return document.body;
}
beforeEach(() => sessionStorage.clear());
afterEach(() => {
	if (app) unmount(app);
	app = null;
});

it('offers the bill to copy, and leaves it for a login here', () => {
	keepBillFromHash(`#${BILL}`);
	const t = render();
	expect(t.textContent).toContain('profile.send.bill_elsewhere');
	t.querySelector('button')!.click();
	expect(copyText).toHaveBeenCalledWith(BILL);
	expect(takeBill()).toMatchObject({ to: 'green-fork', memo: '7' });
});
it('shows nothing without a bill, or with one that is too old', () => {
	expect(render().textContent).toBe('');
	unmount(app!);
	sessionStorage.setItem(
		'morphit.bill',
		JSON.stringify({ bill: BILL, at: Date.now() - 11 * 60_000 })
	);
	expect(render().textContent).toBe('');
});
