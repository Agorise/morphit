// @vitest-environment jsdom
/** A link that leads nowhere says so in the reader's language, with a way back. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writable } from 'svelte/store';

vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));
const page = vi.hoisted(() => ({ store: null as unknown as { set: (v: unknown) => void } }));
vi.mock('$app/stores', () => {
	const s = writable<unknown>({});
	page.store = s;
	return { page: s };
});

afterEach(() => {
	document.body.innerHTML = '';
});

async function show(path: string, status = 404) {
	const { mount, flushSync, unmount } = await import('svelte');
	const { default: Page } = await import('../../routes/+error.svelte');
	page.store.set({ url: new URL(`https://x.test${path}`), status, error: { message: 'Oops' } });
	const target = document.createElement('div');
	document.body.appendChild(target);
	const app = mount(Page, { target });
	await vi.waitFor(() => {
		flushSync();
		expect(target.querySelector('[data-testid="page-missing"]')).not.toBeNull();
	});
	const main = target.querySelector('main')!;
	const seen = [
		main.lang,
		main.dir,
		main.querySelector('h1')!.textContent!.trim(),
		main.querySelector('a')!.getAttribute('href')
	];
	void unmount(app);
	return seen;
}

describe('a link that leads nowhere', () => {
	it('in the language of the link, or of the browser', async () => {
		expect(await show('/de/nichts')).toEqual(['de', 'ltr', 'Diese Seite gibt es nicht', '/de']);
		expect(await show('/fa/x/y')).toEqual(['fa', 'rtl', 'این صفحه وجود ندارد', '/fa']);
		expect(await show('/en/nope')).toEqual(['en', 'ltr', 'This page does not exist', '/en']);
	});
	it('another error keeps its number', async () => {
		expect((await show('/en/x', 500))[2]).toBe('500');
	});
});
