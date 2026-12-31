// @vitest-environment jsdom
/**
 * The money guide's card and its window (v1.24.19): the amount is read as
 * every other amount field reads it, and a newcomer who names the buyer first
 * is pointed out before the buyer pays.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readable, writable } from 'svelte/store';

const lang = vi.hoisted(() => ({ set: (_: string): void => undefined }));
vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: 't' }));
vi.mock('svelte-i18n', async (orig) => {
	const locale = writable('en');
	lang.set = (l) => locale.set(l);
	return {
		...((await orig()) as object),
		locale,
		_: readable((k: string) => k)
	};
});
import { flushSync, mount, unmount } from 'svelte';
import type { MoneyFacts, MoneyStep } from '$lib/chat/moneyGuide';

vi.mock('$app/navigation', () => ({ beforeNavigate: () => undefined, goto: vi.fn() }));

let app: ReturnType<typeof mount> | null = null;
const target = () => document.body.firstElementChild as HTMLElement;
const settle = async () => {
	await new Promise((r) => queueMicrotask(() => r(undefined)));
	flushSync();
};

beforeAll(() => {
	HTMLDialogElement.prototype.showModal ??= function () {
		this.setAttribute('open', '');
	};
	HTMLDialogElement.prototype.close ??= function () {
		this.removeAttribute('open');
	};
});
afterEach(() => {
	if (app) void unmount(app);
	app = null;
	document.body.innerHTML = '';
	lang.set('en');
});

describe('the window where the seller says where to pay', () => {
	async function typed(language: string, sum: string): Promise<number | 'refused'> {
		lang.set(language);
		const { default: Modal } = await import('./MoneyDetailsModal.svelte');
		document.body.innerHTML = '<div></div>';
		const sent: number[] = [];
		app = mount(Modal, {
			target: target(),
			props: {
				mode: 'details',
				title: 'x',
				currency: 'EUR',
				amount: 20.5,
				min: 10,
				max: 5000,
				onSend: async (_: string, n: number) => void sent.push(n),
				onCancel: () => undefined
			}
		});
		flushSync();
		const put = (id: string, v: string) => {
			const el = target().querySelector<HTMLInputElement>(id)!;
			el.value = v;
			el.dispatchEvent(new Event('input', { bubbles: true }));
			flushSync();
		};
		put('#money-details-text', 'IBAN DE00');
		if (sum !== '') put('#money-details-amount', sum);
		target()
			.querySelector('form')!
			.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
		await settle();
		const said = target().querySelector('[role="alert"]') !== null;
		void unmount(app);
		app = null;
		expect(said).toBe(sent.length === 0);
		return sent[0] ?? 'refused';
	}
	it('reads what he typed, and never guesses', async () => {
		for (const [language, sum, want] of [
			['en', '', 20.5],
			['de', '', 20.5],
			['en', '12.50', 12.5],
			['de', '12,50', 12.5],
			['de', '1.250,50', 1250.5],
			['fa', '۲۰', 20],
			['en', '1,000', 'refused'],
			['en', '0', 'refused'],
			['en', '0.001', 'refused'],
			['en', 'abc', 'refused']
		] as const)
			expect([language, sum, await typed(language, sum)]).toEqual([language, sum, want]);
	});
});

describe('the buyer is about to pay first', () => {
	const NONE: MoneyFacts = {
		details: 'IBAN',
		amount: 20,
		money: '20 EUR',
		moneySaid: false,
		moneyIn: false,
		meeting: null,
		coinFirst: false,
		askedFirst: null,
		answeredFirst: null
	};
	async function note(over: {
		facts?: Partial<MoneyFacts>;
		shorter?: 'me' | 'peer' | null;
		cash?: boolean;
	}): Promise<string | null> {
		const { default: Guide } = await import('./MoneyGuide.svelte');
		document.body.innerHTML = '<div></div>';
		app = mount(Guide, {
			target: target(),
			props: {
				me: 'bob',
				peer: 'newbie',
				iSendAsset: false,
				now: { step: 2, what: 'pay_money' as MoneyStep },
				facts: { ...NONE, ...over.facts },
				ways: { remote: true, inPerson: false },
				cash: over.cash ?? false,
				meetChosen: false,
				shorter: over.shorter ?? null,
				currency: 'EUR',
				min: 20,
				max: 20,
				coin: 'BLURT',
				sendText: '',
				sendAria: '',
				sendBusy: false,
				shareText: '',
				shareAria: '',
				rating: false,
				post: async () => undefined,
				onSendCoin: () => undefined,
				onShareAsset: () => undefined,
				onRate: () => undefined
			}
		});
		flushSync();
		const text = target().querySelector('[data-testid="money-first"]')?.textContent?.trim();
		void unmount(app);
		app = null;
		return text ?? null;
	}
	it('a seller with the shorter record is pointed out, unless they agreed', async () => {
		expect(await note({ shorter: 'peer' })).toBe('chat.money_guide.note_pay_newer');
		expect(await note({ shorter: 'peer', facts: { answeredFirst: 'me' } })).toBeNull();
		expect(await note({ shorter: 'peer', facts: { coinFirst: true } })).toBeNull();
		expect(await note({ shorter: null })).toBeNull();
		expect(await note({ shorter: 'me' })).toBeNull();
	});
});
