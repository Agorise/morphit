// @vitest-environment jsdom
/**
 * v1.24.11 (ADR-0055 M4) — the first-trade note renders the plan, and "Got
 * it" hides it for that order on this device.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
		o?.values ? `${k}${JSON.stringify(o.values)}` : k
	),
	locale: readable('en')
}));
const partnersOfMe = vi.hoisted(() => ({ list: [] as { account: string }[] }));
vi.mock('$lib/indexer/client', () => ({
	getPartners: async (a: string) => ({
		ok: true,
		data: {
			account: a,
			partners: partnersOfMe.list.map((p) => ({
				...p,
				rating_given: null,
				rating_received: null,
				last_at: null
			}))
		}
	}),
	getReputationReceipt: async () => ({
		ok: true,
		data: { summary: { trade_count: 12, reputation_score: 4.9 } }
	})
}));

const { flushSync, mount, unmount } = await import('svelte');
const { default: SafeTradeLine } = await import('./SafeTradeLine.svelte');
const { _resetTrustCircle } = await import('$lib/trust/trustCircle');

let app: ReturnType<typeof mount> | null = null;
beforeEach(() => {
	_resetTrustCircle();
	partnersOfMe.list = [];
	window.localStorage.clear();
});
afterEach(() => {
	if (app) unmount(app);
	app = null;
	document.body.innerHTML = '';
});
async function render(props: Record<string, unknown> = {}) {
	const target = document.createElement('div');
	document.body.appendChild(target);
	app = mount(SafeTradeLine, {
		target,
		props: {
			me: 'me',
			peer: 'newbie',
			orderPermlink: 'o1',
			peerTrades: 0,
			peerScore: null,
			orderUsd: 250,
			...props
		}
	});
	// the reads are stubbed: let them land
	for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
	flushSync();
	return target;
}
const q = (t: HTMLElement, id: string) => t.querySelector(`[data-testid="${id}"]`);

describe('SafeTradeLine', () => {
	it('first trade with a newer trader on a $250 order: they send first, new, split it, no escrow', async () => {
		const t = await render();
		expect(q(t, 'safe-trade-plan')).not.toBeNull();
		expect(q(t, 'safe-trade-first')!.textContent).toContain('safe_trade.peer_first');
		expect(q(t, 'safe-trade-new')).not.toBeNull();
		expect(q(t, 'safe-trade-split')).not.toBeNull();
		expect(t.textContent).toContain('safe_trade.no_escrow');
	});
	it('traded before: nothing', async () => {
		partnersOfMe.list = [{ account: 'newbie' }];
		const t = await render();
		expect(q(t, 'safe-trade-plan')).toBeNull();
	});
	it('"Got it" hides it for that order, kept on this device', async () => {
		const t = await render();
		(q(t, 'safe-trade-got-it') as HTMLButtonElement).click();
		flushSync();
		expect(q(t, 'safe-trade-plan')).toBeNull();
		unmount(app!);
		app = null;
		const again = await render();
		expect(q(again, 'safe-trade-plan')).toBeNull();
		unmount(app!);
		app = null;
		const other = await render({ orderPermlink: 'o2' });
		expect(q(other, 'safe-trade-plan')).not.toBeNull();
	});
});
