// @vitest-environment jsdom
/** /pay#blurt:… keeps the bill for the wallet and goes there, in the site's language. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readable } from 'svelte/store';

vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
vi.mock('$lib/brand/brand', () => ({ brandName: readable('Morphit'), ensureBrand: () => {} }));

const { mount, unmount, flushSync } = await import('svelte');
const { default: Page } = await import('./+page.svelte');

afterEach(() => {
	sessionStorage.clear();
	localStorage.clear();
	vi.unstubAllGlobals();
});

describe('/pay', () => {
	it.each([
		['es', '/es/my/wallet'],
		['xx', '/de/my/wallet'],
		[null, '/de/my/wallet']
	])('site language %s', (saved, dest) => {
		if (saved) localStorage.setItem('morphit.locale', saved);
		vi.stubGlobal('navigator', { languages: ['de-AT', 'en'] });
		const replace = vi.fn();
		vi.stubGlobal('window', {
			location: { hash: '#blurt:green-fork?amount=1&memo=7', replace },
			localStorage,
			sessionStorage
		});
		const app = mount(Page, { target: document.body });
		flushSync();
		unmount(app);
		expect(replace.mock.calls).toEqual([[dest]]);
		expect(sessionStorage.getItem('morphit.bill')).toContain('blurt:green-fork?amount=1&memo=7');
	});
});
