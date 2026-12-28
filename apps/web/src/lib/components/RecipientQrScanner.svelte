<script lang="ts">
	/**
	 * RecipientQrScanner. A camera overlay that scans a QR code and
	 * returns either a shop's payment (account, amount, memo, tip) or a
	 * candidate Blurt recipient to the Send modal.
	 *
	 * The camera starts as this opens, and it opens only on a tap on a scan
	 * button ("Scan to pay", or the icon beside the recipient): that tap is the
	 * user's go-ahead, a second "Turn on camera" was one tap too many at a
	 * shop's till. It is torn down on destroy, also when it closes while the
	 * camera is still starting.
	 *
	 * On decode the payload is UNTRUSTED. A payment code (paymentQr.ts) goes to
	 * the Send modal, which shows every transfer it makes, checks the accounts
	 * on chain and sends nothing without the password. From any other code only
	 * the account name is taken (extractRecipientFromQr) and validated exactly
	 * like a typed name. A code with neither, or a payment code that is not
	 * sound, shows a retry, not a half-filled form.
	 *
	 * For a shop's bill (`toPay`) the same window also takes the shop's sticker
	 * (NFC) and a pasted bill, for a camera that is broken or missing. The
	 * sticker holds no bill, only the address of the shop's page: that page opens
	 * in a NEW tab, so this one keeps the session and hands it to the tab the
	 * bill comes back in (/pay). Where the page can't read stickers itself, the
	 * phone does, but an iPhone only while the camera is off: that is why "Shop's
	 * sticker" closes the camera there.
	 */

	import { onDestroy, onMount, tick } from 'svelte';
	import { _ } from 'svelte-i18n';
	import { extractRecipientFromQr } from '$blurt/qrRecipient';
	import { readPaymentQr, type PaymentQrResult, type PaymentRequest } from '$blurt/paymentQr';
	import { readBill, shopPage, type ShopPage } from '$blurt/shopBill';
	import {
		canReadStickers,
		readStickers,
		stickersAllowed,
		STICKERS_ENABLED
	} from '$blurt/stickerReader';
	import StickerIcon from '$components/StickerIcon.svelte';
	import ScanIcon from '$components/ScanIcon.svelte';

	interface Props {
		/** A candidate recipient was decoded → the modal fills + validates it. */
		onScanned: (recipient: string) => void;
		/** A shop's payment code was decoded → the modal shows it to confirm. */
		onPayment: (request: PaymentRequest) => void;
		/** Close the scanner without a result. */
		onClose: () => void;
		/** The shop's page was opened in a new tab, where the bill will be paid:
		 *  nothing to pay may stay open here. */
		onShopOpened: () => void;
		/** Opened by "Scan to pay": the heading says so. */
		toPay?: boolean;
	}

	let { onScanned, onPayment, onClose, onShopOpened, toPay = false }: Props = $props();

	type Phase =
		| 'scanning'
		| 'camera_denied'
		| 'no_camera'
		| 'invalid'
		| 'broken_payment'
		/** How to use the sticker on a phone that reads it by itself. */
		| 'sticker'
		/** A sticker was read: whose page it is, and the button that opens it. */
		| 'shop';

	let phase = $state<Phase>('scanning');
	/** Closed or decoded: a camera that is still starting must not stay on. */
	let gone = false;
	let videoEl: HTMLVideoElement | null = $state(null);
	let scannerInstance = $state<unknown | null>(null);
	let cameraStarting = $state(false);

	async function startScanner(): Promise<void> {
		if (!videoEl) return;
		try {
			const QrScannerMod = await import('qr-scanner');
			const QrScanner = QrScannerMod.default;
			const hasCamera = await QrScanner.hasCamera();
			if (gone || !videoEl || phase !== 'scanning') return;
			if (!hasCamera) {
				phase = 'no_camera';
				return;
			}
			const instance = new QrScanner(videoEl, (result: { data: string }) => onDecode(result.data), {
				highlightScanRegion: true,
				highlightCodeOutline: true,
				maxScansPerSecond: 8,
				// The library reads only the middle two thirds of the picture: a
				// code held close, filling the screen, was never read. Read all of
				// the square that fits, in more detail (a till's code is dense).
				calculateScanRegion: (v) => {
					const side = Math.min(v.videoWidth, v.videoHeight);
					return {
						x: Math.round((v.videoWidth - side) / 2),
						y: Math.round((v.videoHeight - side) / 2),
						width: side,
						height: side,
						downScaledWidth: 640,
						downScaledHeight: 640
					};
				}
			});
			scannerInstance = instance;
			await instance.start();
			if (gone || phase !== 'scanning') {
				instance.stop();
				instance.destroy();
				return;
			}
		} catch (err) {
			if (gone || phase !== 'scanning') return;
			phase = 'camera_denied';
			if (typeof console !== 'undefined') console.warn('recipient scanner init failed:', err);
		}
	}

	function stopScanner(): void {
		const inst = scannerInstance as { stop?: () => void; destroy?: () => void } | null;
		try {
			inst?.stop?.();
			inst?.destroy?.();
		} catch {
			// best-effort
		}
		scannerInstance = null;
	}

	function onDecode(data: string): void {
		// Stop first so we don't re-fire while transitioning.
		const inst = scannerInstance as { stop?: () => void } | null;
		inst?.stop?.();
		if (toPay && takeShopPage(data)) return;
		if (takePayment(readPaymentQr(data))) return;
		const candidate = extractRecipientFromQr(data);
		if (candidate.length === 0) {
			phase = 'invalid';
			return;
		}
		stopScanner();
		onScanned(candidate);
	}

	/** True when it was a payment code, sound or not. */
	function takePayment(payment: PaymentQrResult): boolean {
		if (payment.kind === 'none') return false;
		stopScanner();
		if (payment.kind === 'payment') onPayment(payment.request);
		else phase = 'broken_payment';
		return true;
	}

	// ─── The shop's sticker, and a pasted bill ─────────────────
	const readsStickers = canReadStickers();
	/** 'on': hold the phone to it. 'off': the phone can't read now. */
	let stickers = $state<'idle' | 'starting' | 'on' | 'off'>('idle');
	let stickerWrong = $state(false);
	let shop = $state.raw<ShopPage | null>(null);
	let pasteWrong = $state(false);
	/** Set when the browser won't hand over the clipboard: paste by hand. */
	let pasteField = $state(false);
	const stopStickers = new AbortController();

	function takeShopPage(link: string): boolean {
		const page = shopPage(link, window.location.origin);
		if (page === null) return false;
		stopScanner();
		shop = page;
		phase = 'shop';
		return true;
	}

	function onSticker(text: string | null): void {
		// The reader stays on: were it off, a phone still held to the sticker
		// would open the shop's page by itself, without the way back.
		if (phase === 'shop') return;
		stickerWrong = false;
		if (text !== null && (takeShopPage(text) || takePayment(readPaymentQr(text)))) return;
		stickerWrong = true;
	}

	async function startStickers(asked: boolean): Promise<void> {
		if (stickers === 'starting' || stickers === 'on') return;
		stickers = 'starting';
		try {
			await readStickers(stopStickers.signal, onSticker);
			stickers = 'on';
		} catch {
			// Started by itself (NFC is off today): no red line for somebody who
			// only wants the camera. The button stays, and says why when tapped.
			stickers = asked ? 'off' : 'idle';
		}
	}

	function useSticker(): void {
		pasteWrong = false;
		if (readsStickers) {
			void startStickers(true);
			return;
		}
		stopScanner();
		phase = 'sticker';
	}

	function takePasted(text: string): void {
		pasteWrong = !takePayment(readBill(text));
	}
	async function paste(): Promise<void> {
		pasteWrong = false;
		let text: string;
		try {
			text = await navigator.clipboard.readText();
		} catch {
			pasteField = true;
			return;
		}
		if (!gone) takePasted(text);
	}

	async function requestCamera(): Promise<void> {
		if (cameraStarting) return;
		cameraStarting = true;
		stopScanner(); // a rescan starts afresh
		phase = 'scanning';
		await tick(); // let <video> bind before startScanner reads videoEl
		try {
			await startScanner();
		} finally {
			cameraStarting = false;
		}
	}

	function rescan(): void {
		void requestCamera();
	}

	function close(): void {
		stopScanner();
		onClose();
	}

	onMount(() => {
		void requestCamera();
		// Allowed before: ready without a tap. The first time, the browser asks
		// for it only after a tap on "Shop's sticker".
		if (STICKERS_ENABLED && toPay && readsStickers) {
			void stickersAllowed().then((yes) => {
				if (yes && !gone) void startStickers(false);
			});
		}
	});
	onDestroy(() => {
		gone = true;
		stopScanner();
		stopStickers.abort();
	});
</script>

<div
	class="fixed inset-0 z-[60] flex items-center justify-center bg-ink-950/85 p-4 backdrop-blur-sm"
	role="dialog"
	aria-modal="true"
	aria-labelledby="recipient-qr-heading"
	onclick={(e) => {
		if (e.target === e.currentTarget) close();
	}}
	onkeydown={(e) => {
		if (e.key === 'Escape') close();
	}}
	tabindex="-1"
>
	<div class="card max-h-[95dvh] overflow-y-auto overscroll-contain w-full max-w-md">
		<h2 id="recipient-qr-heading" class="text-center font-display text-xl font-bold">
			{toPay ? $_('profile.send.scan_to_pay') : $_('profile.send.qr_heading')}
		</h2>

		{#snippet otherWays(camera: boolean)}
			{#if toPay}
				{#if stickers === 'on'}
					<p
						class="mt-4 flex items-center justify-center gap-3 rounded-2xl border border-morphit-emerald/40 bg-morphit-emerald/10 px-4 py-3 text-base font-semibold"
						role="status"
						data-testid="sticker-ready"
					>
						<StickerIcon class="sticker-waves h-7 w-7 text-morphit-emerald" />
						{camera ? $_('profile.send.sticker_or_hold') : $_('profile.send.sticker_hold')}
					</p>
				{/if}
				<div class="mt-3 grid auto-cols-fr grid-flow-col gap-2">
					{#if stickers !== 'on'}
						<button
							type="button"
							class="flex min-h-[52px] items-center justify-center rounded-xl border border-ink-300 px-2 py-2.5 text-center text-sm font-semibold leading-tight flex-col gap-1.5 transition enabled:hover:border-morphit-emerald disabled:cursor-not-allowed disabled:opacity-50 dark:border-ink-600"
							disabled={!STICKERS_ENABLED || stickers === 'starting'}
							title={STICKERS_ENABLED ? undefined : $_('settings.notifications.coming_soon')}
							onclick={useSticker}
							data-testid="use-sticker"
						>
							<StickerIcon />
							{$_('profile.send.sticker_use')}
						</button>
					{/if}
					<button
						type="button"
						class="flex min-h-[52px] items-center justify-center rounded-xl border border-ink-300 px-2 py-2.5 text-center text-sm font-semibold leading-tight {stickers === 'on'
								? 'gap-2'
								: 'flex-col gap-1.5'} transition hover:border-morphit-emerald dark:border-ink-600"
						onclick={paste}
						data-testid="paste-bill"
					>
						{@render pasteIcon()}
						{$_('profile.send.bill_paste')}
					</button>
				</div>
				{@render problems()}
			{/if}
		{/snippet}
		{#snippet pasteIcon()}
			<svg
				xmlns="http://www.w3.org/2000/svg"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="2"
				stroke-linecap="round"
				stroke-linejoin="round"
				aria-hidden="true"
				class="h-5 w-5 flex-none"
			>
				<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
				<rect x="8" y="2" width="8" height="4" rx="1" />
			</svg>
		{/snippet}
		{#snippet problems()}
			{#if pasteField}
				<input
					class="input mt-3 w-full"
					type="text"
					autocomplete="off"
					autocapitalize="none"
					spellcheck="false"
					aria-label={$_('profile.send.bill_paste_field')}
					placeholder={$_('profile.send.bill_paste_field')}
					oninput={(e) => takePasted(e.currentTarget.value)}
					maxlength="2000"
					data-testid="paste-field"
				/>
			{/if}
			{#if stickerWrong || pasteWrong || stickers === 'off'}
				<p role="alert" class="mt-3 text-center text-sm text-red-600 dark:text-red-400">
					{pasteWrong
						? $_('profile.send.bill_paste_none')
						: stickerWrong
							? $_('profile.send.sticker_wrong')
							: $_('profile.send.sticker_off')}
				</p>
			{/if}
		{/snippet}

		{#if phase === 'shop' && shop}
			<div class="mt-5 text-center" data-testid="shop-page">
				<span
					class="mx-auto flex h-20 w-20 items-center justify-center rounded-full bg-morphit-emerald/15 text-morphit-emerald"
					><StickerIcon class="h-10 w-10" /></span
				>
				<p class="mt-4 text-sm text-ink-600 dark:text-ink-300">
					{$_('profile.send.shop_found')}
				</p>
				<p dir="ltr" class="mt-1 break-all font-display text-xl font-bold">{shop.site}</p>
				<p class="mt-4 text-base">{$_('profile.send.shop_body')}</p>
				<p class="mt-2 text-sm text-ink-600 dark:text-ink-300">
					{$_('profile.send.shop_warning')}
				</p>
			</div>
			<!-- A new tab: this one keeps the session. It closes after the click,
			     so the link is still there when the browser follows it. -->
			<a
				href={shop.url}
				target="_blank"
				rel="noopener noreferrer"
				onclick={() => setTimeout(onShopOpened, 0)}
				class="mt-6 flex w-full items-center justify-center rounded-xl bg-morphit-btn px-4 py-3.5 text-lg font-bold text-morphit-btn-text transition hover:brightness-110"
				data-testid="open-shop"
			>
				{$_('profile.send.shop_open')}
			</a>
			<button
				type="button"
				class="mt-3 w-full rounded-xl border border-ink-300 px-4 py-3 text-base font-semibold hover:border-ink-400 dark:border-ink-700"
				onclick={close}
			>
				{$_('common.cancel')}
			</button>
		{:else if phase === 'sticker'}
			<ol class="mt-5 space-y-4 text-base" data-testid="sticker-steps">
				{#each ['sticker_step_hold', 'sticker_step_copy', 'sticker_step_back'] as step, i (step)}
					<li class="flex items-start gap-3">
						<span
							aria-hidden="true"
							class="flex h-8 w-8 flex-none items-center justify-center rounded-full bg-morphit-emerald/15 font-bold text-morphit-emerald"
							>{i + 1}</span
						>
						<span class="pt-1">{$_(`profile.send.${step}`)}</span>
					</li>
				{/each}
			</ol>
			<button
				type="button"
				class="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-morphit-btn px-4 py-3.5 text-lg font-bold text-morphit-btn-text transition hover:brightness-110"
				onclick={paste}
				data-testid="paste-bill"
			>
				{@render pasteIcon()}
				{$_('profile.send.bill_paste')}
			</button>
			{@render problems()}
			<p class="mt-4 text-center text-sm text-ink-600 dark:text-ink-300">
				{$_('profile.send.sticker_none')}
			</p>
			<div class="mt-4 flex items-stretch gap-3">
				<button
					type="button"
					class="rounded-xl border border-ink-300 px-5 py-3 text-base font-semibold hover:border-ink-400 dark:border-ink-700"
					onclick={close}
				>
					{$_('common.cancel')}
				</button>
				<button
					type="button"
					class="flex flex-1 items-center justify-center gap-2 rounded-xl px-1 py-3 text-base font-semibold leading-tight text-morphit-teal dark:text-morphit-emerald"
					onclick={rescan}
				>
					<ScanIcon />
					{$_('profile.send.pay_rescan')}
				</button>
			</div>
		{:else if phase === 'scanning'}
			<!-- Square, like the part that is read: what is in the picture counts. -->
			<div class="scan-view relative mt-4 aspect-square overflow-hidden rounded-2xl bg-black">
				<!-- svelte-ignore a11y_media_has_caption -->
				<video bind:this={videoEl} class="h-full w-full object-cover" playsinline muted></video>
			</div>
			<p class="mt-3 text-center text-sm text-ink-600 dark:text-ink-300">
				{$_('profile.send.qr_scanning_hint')}
			</p>
			{@render otherWays(true)}
			<div class="mt-4">
				<button
					type="button"
					class="w-full rounded-xl border border-ink-300 px-4 py-3 text-base font-semibold hover:border-ink-400 dark:border-ink-700"
					onclick={close}
				>
					{$_('common.cancel')}
				</button>
			</div>
		{:else if phase === 'camera_denied'}
			<p class="mt-2 text-sm text-red-600 dark:text-red-400">{$_('profile.send.qr_camera_denied')}</p>
			{@render otherWays(false)}
			<div class="mt-5 flex justify-end gap-2">
				<button
					type="button"
					class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold hover:border-ink-400 dark:border-ink-700"
					onclick={close}
				>
					{$_('common.close')}
				</button>
				<button
					type="button"
					class="rounded-lg bg-morphit-btn px-4 py-2 text-sm font-semibold text-morphit-btn-text hover:brightness-110"
					onclick={rescan}
				>
					{$_('common.retry')}
				</button>
			</div>
		{:else if phase === 'no_camera'}
			<p class="mt-2 text-sm text-ink-600 dark:text-ink-300">{$_('profile.send.qr_no_camera')}</p>
			{@render otherWays(false)}
			<div class="mt-5 flex justify-end">
				<button
					type="button"
					class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold hover:border-ink-400 dark:border-ink-700"
					onclick={close}
				>
					{$_('common.close')}
				</button>
			</div>
		{:else}
			<p class="mt-2 text-sm text-red-600 dark:text-red-400">
				{phase === 'broken_payment'
					? $_('profile.send.qr_payment_broken')
					: $_('profile.send.qr_invalid')}
			</p>
			<div class="mt-5 flex justify-end gap-2">
				<button
					type="button"
					class="rounded-lg border border-ink-300 px-4 py-2 text-sm font-semibold hover:border-ink-400 dark:border-ink-700"
					onclick={close}
				>
					{$_('common.close')}
				</button>
				<button
					type="button"
					class="rounded-lg bg-morphit-btn px-4 py-2 text-sm font-semibold text-morphit-btn-text hover:brightness-110"
					onclick={rescan}
				>
					{$_('common.retry')}
				</button>
			</div>
		{/if}
	</div>
</div>

<style>
	/* qr-scanner draws its frame in its own yellow; ours is the brand's. */
	.scan-view :global(.scan-region-highlight-svg),
	.scan-view :global(.code-outline-highlight) {
		stroke: var(--morphit-emerald) !important;
	}
	/* Ready for the sticker: the waves go out, one after the other. */
	@media (prefers-reduced-motion: no-preference) {
		.card :global(.sticker-waves path) {
			animation: sticker-wave 1.8s ease-in-out infinite;
		}
		.card :global(.sticker-waves path:nth-child(2)) {
			animation-delay: 0.2s;
		}
		.card :global(.sticker-waves path:nth-child(3)) {
			animation-delay: 0.4s;
		}
	}
	@keyframes sticker-wave {
		0%,
		100% {
			opacity: 1;
		}
		50% {
			opacity: 0.25;
		}
	}
</style>
