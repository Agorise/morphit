// @vitest-environment jsdom
/** "Put back in orderbook" (v1.24.18): signs `in_trade: false` once, and says
 *  so to the page only when it was sent. */
import { afterEach, describe, expect, it, vi } from 'vitest';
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
	_: readable((k: string) => k)
}));
const st = vi.hoisted(() => ({ sent: [] as unknown[], fail: false }));
const identity = writable<{ state: string; live?: unknown }>({ state: 'unlocked', live: {} });
vi.mock('$stores/identity', () => ({ identity }));
vi.mock('$blurt/ops/order', () => ({
	broadcastOrderInTrade: async (_l: unknown, permlink: string, inTrade: boolean) => {
		st.sent.push([permlink, inTrade]);
		if (st.fail) throw new Error('no network');
	}
}));

async function press() {
	const { mount, unmount, flushSync } = await import('svelte');
	const { default: PutBackButton } = await import('./PutBackButton.svelte');
	const { withRecentInTrade } = await import('$lib/orders/inTrade');
	const target = document.createElement('div');
	document.body.appendChild(target);
	const onback = vi.fn();
	const app = mount(PutBackButton, { target, props: { permlink: 'p', onback } });
	target.querySelector('button')!.click();
	await vi.waitFor(() => {
		flushSync();
		expect(target.querySelector('button')!.disabled).toBe(false);
	});
	const out = {
		told: onback.mock.calls.length,
		text: target.textContent,
		order: withRecentInTrade<{ permlink: string; in_trade?: boolean }>({
			permlink: 'p',
			in_trade: true
		})
	};
	void unmount(app);
	return out;
}

describe('PutBackButton', () => {
	afterEach(() => {
		st.sent.length = 0;
		st.fail = false;
		identity.set({ state: 'unlocked', live: {} });
		sessionStorage.clear();
		document.body.innerHTML = '';
	});

	it('puts it back', async () => {
		const r = await press();
		expect(st.sent).toEqual([['p', false]]);
		expect(r.told).toBe(1);
		expect(r.order.in_trade).toBe(false);
	});

	it('says so when it could not, and the order stays off the book', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		st.fail = true;
		const r = await press();
		expect(r.told).toBe(0);
		expect(r.text).toContain('post_order.broadcast_error.body_generic');
		expect(r.order.in_trade).toBe(true);
		identity.set({ state: 'locked' });
		const locked = await press();
		expect(st.sent).toHaveLength(1);
		expect(locked.text).toContain('post_order.broadcast_error.body_locked');
		warn.mockRestore();
	});
});
