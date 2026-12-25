// @vitest-environment jsdom
/**
 * v1.24.11 (ADR-0055 M3) — the marker line on order cards and in the chat
 * header renders the viewer's circle.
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
	// trust.you_rated is formatted as the real message is ("You rated them
	// {stars}"), so the stars land inside the sentence (v1.24.12 colours them).
	_: readable((k: string, o?: { values?: Record<string, unknown> }) =>
		k === 'trust.you_rated'
			? `You rated them ${String(o?.values?.stars)}!`
			: o?.values
				? `${k}${JSON.stringify(o.values)}`
				: k
	),
	locale: readable('en')
}));
vi.mock('$blurt/ops/profile', () => ({ getUserBlurtAccount: () => 'me' }));
vi.mock('$lib/indexer/client', () => ({
	getPartners: async (a: string) => ({
		ok: true,
		data: {
			account: a,
			partners:
				a === 'me'
					? [
							{ account: 'alice', rating_given: 5, rating_received: 5, last_at: null },
							{ account: 'carol', rating_given: 1, rating_received: null, last_at: null }
						]
					: [{ account: 'frank', rating_given: 5, rating_received: null, last_at: null }]
		}
	})
}));

const { flushSync, mount, unmount } = await import('svelte');
const { default: TrustMarker } = await import('./TrustMarker.svelte');

let apps: ReturnType<typeof mount>[] = [];
afterEach(() => {
	for (const a of apps) unmount(a);
	apps = [];
	document.body.innerHTML = '';
});
async function render(account: string, where?: 'card' | 'chat') {
	const target = document.createElement('div');
	document.body.appendChild(target);
	apps.push(mount(TrustMarker, { target, props: { account, ...(where ? { where } : {}) } }));
	await vi.waitFor(() => {
		flushSync();
		expect(target.querySelector('[data-testid="trust-marker"]')).not.toBeNull();
	});
	return target.querySelector<HTMLElement>('[data-testid="trust-marker"]')!;
}

describe('TrustMarker', () => {
	it('stars I gave; amber when poor; vouched by people I trust', async () => {
		const alice = await render('alice');
		expect(alice.textContent).toBe('You rated them ★★★★★!');
		// v1.24.12: the stars are gold inside the sentence, in place.
		expect(alice.querySelector('span.text-amber-400')?.textContent).toBe('★★★★★');
		const carol = await render('carol');
		expect(carol.className).toContain('amber');
		expect((await render('frank')).textContent).toContain('trust.vouched{"n":1}');
	});
	it('in a chat: no line for my own good rating, but the warning for a poor one stays', async () => {
		const carol = await render('carol', 'chat');
		expect(carol.className).toContain('amber');
		const target = document.createElement('div');
		document.body.appendChild(target);
		apps.push(mount(TrustMarker, { target, props: { account: 'alice', where: 'chat' } }));
		flushSync();
		expect(target.querySelector('[data-testid="trust-marker"]')).toBeNull();
	});
	it('nothing for a stranger to my circle', async () => {
		await render('alice');
		const target = document.createElement('div');
		document.body.appendChild(target);
		apps.push(mount(TrustMarker, { target, props: { account: 'ring2' } }));
		flushSync();
		expect(target.querySelector('[data-testid="trust-marker"]')).toBeNull();
	});
});
