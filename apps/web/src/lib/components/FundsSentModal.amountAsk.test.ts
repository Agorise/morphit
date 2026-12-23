// @vitest-environment jsdom
/**
 * v1.24.12 — the "I sent it" form starts with the amount the seller asked.
 * A buyer who sent another amount posted the asked one as what he sent,
 * without noticing; while the field still holds the ask, the form says so.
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
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/stores', () => ({
	page: readable({
		params: { lang: 'en' },
		data: { lang: 'en' },
		url: new URL('https://m.example/en/chat/bob')
	})
}));
vi.mock('svelte-i18n', async (orig) => ({
	...((await orig()) as object),
	_: readable((k: string, o?: { values?: Record<string, unknown> }) =>
		o?.values ? `${k}${JSON.stringify(o.values)}` : k
	),
	locale: readable('en')
}));

afterEach(() => {
	document.body.innerHTML = '';
});

async function render(initialAmount: string) {
	const { mount, flushSync } = await import('svelte');
	const { default: FundsSentModal } = await import('./FundsSentModal.svelte');
	const target = document.createElement('div');
	document.body.append(target);
	mount(FundsSentModal, {
		target,
		props: {
			peer: 'bob',
			lockedMethod: 'xmr',
			initialMethod: 'xmr',
			amountRequired: true,
			initialAmount,
			orderPermlink: 'order-1',
			onShare: () => undefined,
			onCancel: () => undefined
		}
	});
	flushSync();
	return { target, flushSync };
}
const note = (t: HTMLElement) => t.querySelector('[data-testid="funds-sent-amount-is-ask"]');

describe('the amount in "I sent it"', () => {
	it('starts as the ask, and says so, naming who asked', async () => {
		const { target } = await render('0.002611597463');
		expect(note(target)?.textContent).toContain('chat.funds_sent.amount_is_ask');
		expect(note(target)?.textContent).toContain('"peer":"bob"');
	});

	it('once she types what she really sent, the note goes', async () => {
		const { target, flushSync } = await render('0.002611597463');
		const input = [...target.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]')][0]!;
		input.value = '0.01298';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		flushSync();
		expect(note(target)).toBeNull();
	});

	it('nothing asked: no note', async () => {
		const { target } = await render('');
		expect(note(target)).toBeNull();
	});
});
