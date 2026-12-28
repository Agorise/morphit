// @vitest-environment jsdom
/**
 * Scan to pay, one window for the camera, the shop's sticker and a pasted bill.
 * The camera, the sticker reader and the clipboard are pretended.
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
	_: readable((k: string) => k.replace('profile.send.', ''))
}));
const camera = {
	has: true,
	on: 0,
	warmUp: Promise.resolve(),
	decode: (_: { data: string }): void => {}
};
vi.mock('qr-scanner', () => ({
	default: class {
		static hasCamera = async () => camera.has;
		private running = false;
		constructor(_v: unknown, cb: typeof camera.decode) {
			camera.decode = cb;
		}
		async start() {
			await camera.warmUp;
			this.running = true;
			camera.on++;
		}
		stop() {
			if (this.running) camera.on--;
			this.running = false;
		}
		destroy() {
			this.stop();
		}
	}
}));

const switchedOn = { stickers: true };
vi.mock('$blurt/stickerReader', async (orig) => ({
	...((await orig()) as object),
	get STICKERS_ENABLED() {
		return switchedOn.stickers;
	}
}));

const { flushSync, mount, unmount } = await import('svelte');
const { default: Scanner } = await import('./RecipientQrScanner.svelte');

const BILL = 'blurt:green-fork?amount=12.5&memo=482915037';
const KEY = 'k'.repeat(43);

/** The phone's sticker reader. */
let reader: (EventTarget & { signal?: AbortSignal }) | null = null;
let scanFails = false;
const onScan = (r: FakeReader) => void (reader = r);
class FakeReader extends EventTarget {
	signal?: AbortSignal;
	async scan(o: { signal: AbortSignal }) {
		if (scanFails) throw new Error('NotAllowedError');
		this.signal = o.signal;
		onScan(this);
	}
}
function tap(recordType: string, text: string) {
	const data = new DataView(new TextEncoder().encode(text).buffer as ArrayBuffer);
	reader!.dispatchEvent(
		Object.assign(new Event('reading'), { message: { records: [{ recordType, data }] } })
	);
	flushSync();
}
function phone(o: { nfc?: boolean; allowed?: boolean; clipboard?: string | null }) {
	if (o.nfc) vi.stubGlobal('NDEFReader', FakeReader);
	Object.defineProperty(navigator, 'permissions', {
		configurable: true,
		value: { query: async () => ({ state: o.allowed ? 'granted' : 'prompt' }) }
	});
	Object.defineProperty(navigator, 'clipboard', {
		configurable: true,
		value: {
			readText: async () => {
				if (o.clipboard == null) throw new Error('refused');
				return o.clipboard;
			}
		}
	});
}

let app: ReturnType<typeof mount> | null = null;
const onPayment = vi.fn();
const onScanned = vi.fn();
const onClose = vi.fn();
const onShopOpened = vi.fn();
const settle = async () => {
	for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
	flushSync();
};
async function open(toPay = true) {
	const target = document.createElement('div');
	document.body.appendChild(target);
	app = mount(Scanner, { target, props: { onPayment, onScanned, onClose, onShopOpened, toPay } });
	await settle();
	const q = (id: string) => target.querySelector<HTMLElement>(`[data-testid="${id}"]`);
	const click = async (id: string) => {
		q(id)!.click();
		await settle();
	};
	return { target, q, click };
}
beforeEach(() => {
	Object.assign(camera, { has: true, on: 0, warmUp: Promise.resolve() });
	reader = null;
	scanFails = false;
	switchedOn.stickers = true;
	onPayment.mockReset();
	onScanned.mockReset();
	onClose.mockReset();
	onShopOpened.mockReset();
});
afterEach(() => {
	if (app) unmount(app);
	app = null;
	document.body.innerHTML = '';
	vi.unstubAllGlobals();
});

describe('stickers switched off (as released now)', () => {
	it.each([true, false])(
		'the button shows but does nothing, no sticker is read (NFC in the page: %s)',
		async (nfc) => {
			switchedOn.stickers = false;
			phone({ nfc, allowed: true, clipboard: BILL });
			const { target, q, click } = await open();
			const button = q('use-sticker') as HTMLButtonElement;
			expect(button.disabled).toBe(true);
			await click('use-sticker');
			expect([reader, q('sticker-ready'), q('sticker-steps')]).toEqual([null, null, null]);
			expect(target.querySelector('[role="alert"]')).toBeNull();
			// The camera and a pasted bill work as ever.
			expect(camera.on).toBe(1);
			await click('paste-bill');
			expect(onPayment).toHaveBeenCalledTimes(1);
		}
	);
	it('is what this version ships', async () => {
		const real = await vi.importActual<{ STICKERS_ENABLED: boolean }>('$blurt/stickerReader');
		expect(real.STICKERS_ENABLED).toBe(false);
	});
});

describe('Android with Chrome', () => {
	it('the first time it asks after a tap; the camera stays on', async () => {
		phone({ nfc: true });
		const { q, click } = await open();
		expect(reader).toBeNull();
		await click('use-sticker');
		expect(reader).not.toBeNull();
		expect(q('sticker-ready')).not.toBeNull();
		expect(q('use-sticker')).toBeNull();
		expect(camera.on).toBe(1);
	});
	it('allowed before: ready without a tap', async () => {
		phone({ nfc: true, allowed: true });
		const { q } = await open();
		expect(q('sticker-ready')).not.toBeNull();
	});
	it("a sticker shows whose page it is, and opens it in a new tab with this site's address", async () => {
		phone({ nfc: true, allowed: true });
		const { q } = await open();
		tap('url', `https://palmpay.io/tap#${KEY}`);
		expect(q('shop-page')!.textContent).toContain('palmpay.io');
		expect(camera.on).toBe(0);
		const link = q('open-shop') as HTMLAnchorElement;
		expect(link.href).toBe(
			`https://palmpay.io/tap#${KEY}&back=${encodeURIComponent(location.origin)}`
		);
		expect([link.target, link.rel]).toEqual(['_blank', 'noopener noreferrer']);
		// The phone is still on the sticker: the reader keeps it from the phone.
		expect(reader!.signal!.aborted).toBe(false);
		tap('url', `https://other.example/tap#${KEY}`);
		expect(q('shop-page')!.textContent).toContain('palmpay.io');
		link.addEventListener('click', (e) => e.preventDefault());
		link.click();
		flushSync();
		expect(onShopOpened).not.toHaveBeenCalled(); // the link must be there when the browser follows it
		await settle();
		expect(onShopOpened).toHaveBeenCalledTimes(1);
	});
	it('another tag is refused, and the next one still works', async () => {
		phone({ nfc: true, allowed: true });
		const { target, q } = await open();
		tap('url', 'https://bus.example/card');
		expect(target.textContent).toContain('sticker_wrong');
		tap('url', BILL);
		expect(onPayment.mock.calls[0]![0]).toMatchObject({ to: 'green-fork', amount: 12_500n });
		expect(q('shop-page')).toBeNull();
	});
	it('NFC switched off: says so, the button stays', async () => {
		phone({ nfc: true });
		scanFails = true;
		const { target, q, click } = await open();
		await click('use-sticker');
		expect(target.textContent).toContain('sticker_off');
		expect(q('use-sticker')).not.toBeNull();
	});
	it('NFC allowed before but off today: the camera is what he wants, nothing red', async () => {
		phone({ nfc: true, allowed: true });
		scanFails = true;
		const { target, q, click } = await open();
		expect(target.querySelector('[role="alert"]')).toBeNull();
		expect(q('use-sticker')).not.toBeNull();
		await click('use-sticker');
		expect(target.textContent).toContain('sticker_off');
	});
	it('stops reading when the window closes', async () => {
		phone({ nfc: true, allowed: true });
		await open();
		unmount(app!);
		app = null;
		expect(reader!.signal!.aborted).toBe(true);
	});
	it('works with a broken camera too', async () => {
		phone({ nfc: true, allowed: true });
		camera.has = false;
		const { q } = await open();
		expect(q('sticker-ready')!.textContent).toContain('sticker_hold');
		tap('url', `https://palmpay.io/tap#${KEY}`);
		expect(q('shop-page')).not.toBeNull();
	});
});

describe('any other phone', () => {
	it('shows the steps with the camera OFF: an iPhone reads no sticker while it is on', async () => {
		phone({ clipboard: BILL });
		const { q, click } = await open();
		expect(camera.on).toBe(1);
		await click('use-sticker');
		expect(q('sticker-steps')).not.toBeNull();
		expect(camera.on).toBe(0);
		await click('paste-bill');
		expect(onPayment).toHaveBeenCalledTimes(1);
	});
	it('a camera that is still starting does not come on behind the steps', async () => {
		phone({});
		const target = document.createElement('div');
		document.body.appendChild(target);
		app = mount(Scanner, {
			target,
			props: { onPayment, onScanned, onClose, onShopOpened, toPay: true }
		});
		flushSync();
		target.querySelector<HTMLElement>('[data-testid="use-sticker"]')!.click();
		await settle();
		expect(target.querySelector('[data-testid="sticker-steps"]')).not.toBeNull();
		expect(camera.on).toBe(0);
	});
	it('nor one that comes on after that', async () => {
		phone({});
		let warm!: () => void;
		camera.warmUp = new Promise((r) => (warm = r));
		const { click } = await open();
		await click('use-sticker');
		warm();
		await settle();
		expect(camera.on).toBe(0);
	});
	it('nothing to paste', async () => {
		phone({ clipboard: 'hello' });
		const { target, click } = await open();
		await click('paste-bill');
		expect(target.textContent).toContain('bill_paste_none');
		expect(onPayment).not.toHaveBeenCalled();
	});
	it('a clipboard the browser keeps to itself: paste by hand', async () => {
		phone({ clipboard: null });
		const { q, click } = await open();
		await click('paste-bill');
		const field = q('paste-field') as HTMLInputElement;
		field.value = `Bill: ${BILL}`;
		field.dispatchEvent(new Event('input', { bubbles: true }));
		flushSync();
		expect(onPayment).toHaveBeenCalledTimes(1);
	});
});

it('the scan icon beside a recipient has none of it', async () => {
	phone({ nfc: true, allowed: true });
	const { q } = await open(false);
	expect([q('use-sticker'), q('paste-bill'), q('sticker-ready'), reader]).toEqual([
		null,
		null,
		null,
		null
	]);
	camera.decode({ data: `https://palmpay.io/tap#${KEY}` });
	flushSync();
	expect(q('shop-page')).toBeNull();
});
