// @vitest-environment jsdom
/**
 * SeedWordList: copying the recovery words gives `word1 word2 … word12`
 * — no "1." numbers, no line breaks — from the Copy button and from a
 * hand selection (2026-12-19: a new user's KeePass entry held the list
 * numbers and a line break per word). Both pages that show the words use
 * this component; seedWordListUse.test.ts checks they do.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readable } from 'svelte/store';

import { normalizeCopiedSeed, seedPhraseText } from '$crypto/seedClipboard';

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

const { flushSync, mount, unmount, tick } = await import('svelte');
const { default: SeedWordList } = await import('./SeedWordList.svelte');

const WORDS = [
	'abandon',
	'ability',
	'able',
	'about',
	'above',
	'absent',
	'absorb',
	'abstract',
	'absurd',
	'abuse',
	'access',
	'accident'
];
const PHRASE = WORDS.join(' ');

let app: ReturnType<typeof mount> | null = null;
afterEach(() => {
	if (app) unmount(app);
	app = null;
	document.body.innerHTML = '';
	vi.unstubAllGlobals();
});

async function render() {
	const target = document.createElement('div');
	document.body.appendChild(target);
	app = mount(SeedWordList, { target, props: { words: WORDS } });
	for (let i = 0; i < 5; i++) {
		await Promise.resolve();
		await tick();
	}
	flushSync();
	return target;
}

describe('SeedWordList copy', () => {
	it('the Copy button puts exactly the 12 words, single-spaced, on the clipboard', async () => {
		const writes: string[] = [];
		vi.stubGlobal('navigator', {
			clipboard: { writeText: async (t: string) => void writes.push(t) }
		});
		const t = await render();
		const button = t.querySelector('button') as HTMLButtonElement;
		expect(button).not.toBeNull();
		button.click();
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(writes).toEqual([PHRASE]);
	});

	it('a hand selection of the whole list copies the words only', async () => {
		const t = await render();
		const list = t.querySelector('[data-testid="seed-word-list"]') as HTMLElement;
		// jsdom ignores user-select, so the selection text still holds the
		// numbers and line breaks: exactly what the handler must strip.
		const range = document.createRange();
		range.selectNodeContents(list);
		const sel = window.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(range);
		expect(sel.toString()).toMatch(/1\./);

		const data = new Map<string, string>();
		const ev = new Event('copy', { bubbles: true, cancelable: true });
		Object.defineProperty(ev, 'clipboardData', {
			value: { setData: (type: string, v: string) => void data.set(type, v) }
		});
		list.dispatchEvent(ev);
		expect(ev.defaultPrevented).toBe(true);
		expect(data.get('text/plain')).toBe(PHRASE);
	});

	it('a hand selection of some words copies those words only, in order', async () => {
		const t = await render();
		const spans = [...t.querySelectorAll('[data-seed-word]')];
		const range = document.createRange();
		range.setStart(spans[2]!.firstChild!, 1); // inside "able"
		range.setEnd(spans[4]!.firstChild!, 2); // inside "above"
		const sel = window.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(range);
		const data = new Map<string, string>();
		const ev = new Event('copy', { bubbles: true, cancelable: true });
		Object.defineProperty(ev, 'clipboardData', {
			value: { setData: (type: string, v: string) => void data.set(type, v) }
		});
		t.querySelector('[data-testid="seed-word-list"]')!.dispatchEvent(ev);
		expect(data.get('text/plain')).toBe('able about above');
	});

	it('a selection reaching outside the list is copied as the browser would', async () => {
		const t = await render();
		const outside = document.createElement('p');
		outside.textContent = 'before';
		t.prepend(outside);
		const range = document.createRange();
		range.setStart(outside.firstChild!, 0);
		range.setEnd(t.querySelector('[data-seed-word]')!.firstChild!, 3);
		const sel = window.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(range);
		const ev = new Event('copy', { bubbles: true, cancelable: true });
		Object.defineProperty(ev, 'clipboardData', { value: { setData: () => {} } });
		t.querySelector('[data-testid="seed-word-list"]')!.dispatchEvent(ev);
		expect(ev.defaultPrevented).toBe(false);
	});

	it('the numbers cannot be selected', async () => {
		const t = await render();
		const numbers = [...t.querySelectorAll('[data-testid="seed-word-list"] li > span:first-child')];
		expect(numbers).toHaveLength(12);
		for (const n of numbers) expect(n.classList.contains('select-none')).toBe(true);
	});
});

describe('seedClipboard', () => {
	it('seedPhraseText joins with single spaces and trims', () => {
		expect(seedPhraseText([' abandon', 'ability ', '', 'able'])).toBe('abandon ability able');
	});
	it('normalizeCopiedSeed drops list numbers and line breaks', () => {
		expect(normalizeCopiedSeed('1.\tabandon\n2.\tability\r\n 3. able')).toBe(
			'abandon ability able'
		);
		expect(normalizeCopiedSeed('1.abandon\n2.ability')).toBe('abandon ability');
		expect(normalizeCopiedSeed('1.abandon2.ability3.able')).toBe('abandon ability able');
		expect(normalizeCopiedSeed('ability')).toBe('ability');
		expect(normalizeCopiedSeed('  \n ')).toBe('');
	});
});
