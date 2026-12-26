<script lang="ts">
	/**
	 * Settings → Offline Notifications.
	 *
	 * When someone sends her a chat message while she is away from every
	 * browser, this site can send a short note to an address of hers (email,
	 * Matrix, XMPP, Telegram, Session; v1.24.12 SimpleX, and her own Blurt
	 * account): "Someone just sent you a chat message on
	 * <site>", with a link that opens the conversation. Never who wrote, never
	 * what they wrote.
	 *
	 * Only the channels this site's operator set up are shown; with none, the
	 * card is not shown at all. Each address is confirmed with a code before
	 * anything is sent to it. Once saved, an address is never shown again —
	 * not even to her — so the card shows only "On" (to change it she types a
	 * new one). See apps/relay/src/notify/ for how the addresses are kept.
	 */
	import { onDestroy, onMount, untrack } from 'svelte';
	import { _, locale } from 'svelte-i18n';
	import { isUnlocked } from '$stores/identity';
	import { blurtAccountName } from '$lib/blurt/ops/profile';
	import { isRtlLocale } from '$lib/i18n/locales';
	import BusyButton from './BusyButton.svelte';
	import CopyButton from './CopyButton.svelte';
	import StatusLine from './StatusLine.svelte';
	import VisibilityBadge from './VisibilityBadge.svelte';
	import {
		OFFLINE_CHANNELS,
		cancelChange,
		offeredChannels,
		offlineStatus,
		removeChannel,
		setAddress,
		setBlurtNotes,
		startBotLink,
		startOfflinePresence,
		stopOfflinePresence,
		verifyCode,
		type AddressChannel,
		type BotChannel,
		type ChannelState,
		type OfferedChannel,
		type OfflineChannel,
		type OfflineError
	} from '$lib/notifications/offlineNotify';

	let site = $state('');
	let offered = $state<readonly OfferedChannel[]>([]);
	let zeroClearnet = $state(false);
	let loaded = $state(false);
	let states = $state<Partial<Record<OfflineChannel, ChannelState>>>({});
	let addresses = $state<Partial<Record<OfflineChannel, string>>>({});
	let codes = $state<Partial<Record<OfflineChannel, string>>>({});
	let editing = $state<Partial<Record<OfflineChannel, boolean>>>({});
	let busy = $state<OfflineChannel | 'all' | null>(null);
	let errors = $state<Partial<Record<OfflineChannel | 'all', OfflineError>>>({});
	/** A code waiting to reach the site's bot (Telegram, or SimpleX), and the
	 *  bot: Telegram's name, or SimpleX's address. One at a time. */
	let link = $state<{ channel: BotChannel; code: string; bot: string } | null>(null);
	let linkTimer: ReturnType<typeof setTimeout> | null = null;
	/** Ten minutes without the bot seeing her code: polling stopped, she can
	 *  ask again. */
	let linkGaveUp = $state(false);
	/** SimpleX: the bot's address as a QR code (to scan with the phone). */
	let simplexQr = $state<string | null>(null);
	let deletedAll = $state(false);
	let destroyed = false;
	/** Bumped each time what she typed is forgotten (lock, sign-out, another
	 *  account): an answer to a request made before then is not shown. */
	let epoch = 0;

	const PLACEHOLDER: Record<AddressChannel, string> = {
		email: 'you@example.com',
		matrix: '@you:matrix.org',
		xmpp: 'you@xmpp.example',
		session: '05…'
	};

	/** Each app's logo, faded, behind the start of its row (`.notify-row`). The
	 *  site's own files: showing them asks nobody else for anything. */
	const LOGO: Record<OfflineChannel, string> = {
		matrix: '/icons/icon-matrix.svg',
		session: '/icons/icon-session.svg',
		simplex: '/icons/icon-simplex.svg',
		xmpp: '/icons/icon-xmpp.svg',
		telegram: '/icons/icon-telegram.svg',
		email: '/icons/icon-email.svg',
		blurt: '/icons/icon-blurt.svg'
	};

	/** `fresh`: not an answer from a few seconds ago (offlineStatus shares one
	 *  between the card and the heartbeat as the page opens). */
	async function refresh(fresh = false): Promise<void> {
		const mine = epoch;
		try {
			const s = await offlineStatus({ fresh });
			// An answer about whoever had the card before a lock or a switch.
			if (mine !== epoch) return;
			states = s;
		} catch {
			/* locked or unavailable: the card says so below */
		}
		if (mine !== epoch) return;
		if (Object.values(states).includes('on')) startOfflinePresence();
		else stopOfflinePresence();
	}

	/** Channels she still has here that the site no longer offers: she can
	 *  turn them off (the site keeps them sealed until she or it does). */
	const leftover = $derived(
		OFFLINE_CHANNELS.filter(
			(c) => states[c] !== undefined && states[c] !== 'off' && !offered.some((o) => o.id === c)
		)
	);
	/** Whether to ask the relay about her: it offers something, or keeps addresses. */
	let stored = $state(false);

	onMount(async () => {
		const o = await offeredChannels();
		site = o.site;
		stored = o.stored;
		// Always Matrix, Session, SimpleX, XMPP, Telegram, Email, Blurt,
		// whatever order the server lists them in.
		offered = [...o.channels].sort(
			(a, b) => OFFLINE_CHANNELS.indexOf(a.id) - OFFLINE_CHANNELS.indexOf(b.id)
		);
		zeroClearnet = o.zeroClearnet;
		loaded = true;
	});

	/** Whose card this is: the account while unlocked, null while locked. */
	const holder = $derived($isUnlocked ? ($blurtAccountName ?? '') : null);
	let shownFor: string | null | undefined;

	// On a shared computer: when she locks or signs out, or another account
	// signs in on this tab, nothing she typed (addresses, codes, a change in
	// progress, a Telegram code) or was told stays for the next person.
	$effect(() => {
		const who = holder;
		untrack(() => {
			if (shownFor !== undefined && who !== shownFor) forget();
			shownFor = who;
		});
	});

	// One status request as the card opens (once the offer is known) and each
	// time she unlocks (or the account changes); nothing else here asks on its own.
	$effect(() => {
		if (holder !== null && (offered.length > 0 || stored)) untrack(() => void refresh());
	});

	function forget(): void {
		epoch++;
		stopBotWait();
		states = {};
		addresses = {};
		codes = {};
		editing = {};
		errors = {};
		deletedAll = false;
	}

	onDestroy(() => {
		destroyed = true;
		clearLinkTimer();
	});

	const uiLocale = (): string => $locale ?? 'en';

	/** Answers after which the code she was asked for is gone: the card goes
	 *  back to the address step (the status says so). */
	const CODE_GONE: readonly OfflineError[] = ['expired', 'none', 'too_many_codes'];

	async function run(channel: OfflineChannel | 'all', fn: () => Promise<void>): Promise<void> {
		busy = channel;
		errors = { ...errors, [channel]: undefined };
		const mine = epoch;
		try {
			await fn();
		} catch (e) {
			if (mine !== epoch) return;
			const err = (typeof e === 'string' ? e : 'failed') as OfflineError;
			errors = { ...errors, [channel]: err };
			if (CODE_GONE.includes(err)) {
				if (channel !== 'all') codes = { ...codes, [channel]: '' };
				await refresh();
			}
		} finally {
			busy = null;
		}
	}

	function sendCode(c: AddressChannel): Promise<void> {
		return run(c, async () => {
			await setAddress(c, addresses[c] ?? '', uiLocale());
			codes = { ...codes, [c]: '' };
			editing = { ...editing, [c]: false };
			await refresh();
		});
	}

	/** Back to "On" after "Use a different address", nothing sent. */
	function stopEditing(c: OfflineChannel): void {
		editing = { ...editing, [c]: false };
		addresses = { ...addresses, [c]: '' };
		errors = { ...errors, [c]: undefined };
	}

	function confirm(c: OfflineChannel): Promise<void> {
		return run(c, async () => {
			await verifyCode(c, codes[c] ?? '');
			addresses = { ...addresses, [c]: '' };
			await refresh();
		});
	}

	function turnOff(c: OfflineChannel): Promise<void> {
		return run(c, async () => {
			await removeChannel(c);
			if (link?.channel === c) stopBotWait();
			await refresh();
		});
	}

	/** Cancel on the code step: a change of address is dropped and the address
	 *  she had keeps working (the relay puts it back); a first address goes. */
	function cancelCode(c: OfflineChannel): Promise<void> {
		return run(c, async () => {
			if (link?.channel === c) stopBotWait();
			await cancelChange(c);
			codes = { ...codes, [c]: '' };
			addresses = { ...addresses, [c]: '' };
			editing = { ...editing, [c]: false };
			await refresh();
		});
	}

	function deleteAll(): Promise<void> {
		return run('all', async () => {
			await removeChannel('all');
			stopBotWait();
			// Nothing she typed stays on screen (or in memory) either.
			addresses = {};
			codes = {};
			editing = {};
			errors = {};
			deletedAll = true;
			await refresh();
		});
	}

	function clearLinkTimer(): void {
		if (linkTimer !== null) clearTimeout(linkTimer);
		linkTimer = null;
	}

	function stopBotWait(): void {
		link = null;
		linkGaveUp = false;
		simplexQr = null;
		clearLinkTimer();
	}

	/** Her code is no longer waiting: on, or gone (the relay's 15 minutes ran
	 *  out) — then she is told, as for an email code. */
	function botSettled(c: BotChannel): void {
		if (states[c] !== 'on') errors = { ...errors, [c]: 'expired' };
		stopBotWait();
	}

	/** The relay allows each account 30 requests in 10 minutes: look after 5
	 *  seconds, then 15, then every 30, for about ten minutes (21 looks). */
	const LINK_WAIT_MS = 10 * 60_000;
	const linkDelay = (n: number): number => (n === 0 ? 5_000 : n === 1 ? 15_000 : 30_000);

	function waitForBot(c: BotChannel): void {
		clearLinkTimer();
		linkGaveUp = false;
		const started = Date.now();
		let n = 0;
		const next = (): void => {
			const d = linkDelay(n++);
			if (Date.now() - started + d > LINK_WAIT_MS) {
				linkGaveUp = true;
				return;
			}
			linkTimer = setTimeout(async () => {
				linkTimer = null;
				await refresh(true);
				if (destroyed || link?.channel !== c) return;
				if (states[c] !== 'pending') botSettled(c);
				else next();
			}, d);
		};
		next();
	}

	function connectBot(c: BotChannel): Promise<void> {
		return run(c, async () => {
			const mine = epoch;
			const got = await startBotLink(c, uiLocale());
			// Locked (or another account) meanwhile: her code is not shown to them.
			if (mine !== epoch) return;
			stopBotWait();
			link = { channel: c, ...got };
			if (c === 'simplex') void drawSimplexQr(got.bot, mine);
			await refresh();
			// Watch for the bot to see her code; stop once it is on.
			waitForBot(c);
		});
	}

	/** The SimpleX address as a picture: the QR library's SVG, shown as an
	 *  image (a data: URL — an image runs no script; no markup is injected). */
	async function drawSimplexQr(address: string, mine: number): Promise<void> {
		try {
			const qr = await import('qrcode');
			const svg = await qr.toString(address, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
			const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
			if (mine === epoch && link?.bot === address) simplexQr = url;
		} catch {
			/* no picture: the link and the copy button still work */
		}
	}

	function checkBotAgain(c: BotChannel): Promise<void> {
		return run(c, async () => {
			await refresh(true);
			if (link?.channel !== c) return;
			if (states[c] !== 'pending') botSettled(c);
			else waitForBot(c);
		});
	}

	/** Blurt notes on or off (the checkbox). Afterwards the box shows what the
	 *  site says — also when the change failed (her click is not left showing). */
	async function toggleBlurt(on: boolean, box: HTMLInputElement | null = null): Promise<void> {
		await run('blurt', async () => {
			await setBlurtNotes(on, uiLocale());
			await refresh();
		});
		if (box !== null) box.checked = blurtChecked;
	}
	/** On by default (once another app is on): checked unless she turned them off. */
	const blurtChecked = $derived(states.blurt !== 'off');
	/** Any app but Blurt on: Blurt notes then go out too (unless off). */
	const otherOn = $derived(OFFLINE_CHANNELS.some((c) => c !== 'blurt' && states[c] === 'on'));

	const label = (c: OfflineChannel): string => $_(`settings.offline_notify.channel.${c}`);
	const errorText = (e: OfflineError): string => $_(`settings.offline_notify.errors.${e}`);
	const botOf = (c: OfflineChannel): string => offered.find((o) => o.id === c)?.bot ?? '';
	/** A Session ID is 66 hex digits: show its start and end. Every other
	 *  sender (a Matrix ID, an XMPP address) is shown whole, so she can see
	 *  exactly who will write to her. */
	const shownBot = (c: OfflineChannel): string => {
		const b = botOf(c);
		return c === 'session' && b.length > 24 ? `${b.slice(0, 10)}…${b.slice(-6)}` : b;
	};
	/** In a right-to-left language a name or address put into a sentence keeps
	 *  its own direction (U+2068 … U+2069; rtl-bidi-smoke). Left-to-right text
	 *  gets nothing added here, so a copied address or Session ID stays clean.
	 *  (A text that writes `@{bot}` — telegram_steps — is the exception: the
	 *  i18n loader wraps every `@{…}` in U+2066 … U+2069 in every language,
	 *  rtlHandle.ts; so its value is given as it is, isolated once.) */
	const rtl = $derived(isRtlLocale($locale));
	// By code point: the compiler refuses the escapes written in a literal.
	const FSI = String.fromCodePoint(0x2068);
	const PDI = String.fromCodePoint(0x2069);
	const iso = (v: string): string => (rtl ? `${FSI}${v}${PDI}` : v);
</script>

{#if loaded && (offered.length > 0 || leftover.length > 0)}
	<section class="card mt-6" id="offline-notifications" aria-labelledby="offline-notify-heading">
		<h2 id="offline-notify-heading" class="font-display text-xl font-bold">
			{$_('settings.offline_notify.title')}
		</h2>
		<div class="mt-1"><VisibilityBadge scope="instance" /></div>
		<p class="mt-2 text-ink-600 [overflow-wrap:anywhere] dark:text-ink-300">
			{$_('settings.offline_notify.intro', { values: { site: iso(site) } })}
		</p>

		<div class="mt-4 rounded-xl border border-morphit-emerald/30 bg-morphit-emerald/5 p-3 text-sm">
			<p class="font-semibold">🔒 {$_('settings.offline_notify.privacy_title')}</p>
			<p class="mt-1 text-ink-600 [overflow-wrap:anywhere] dark:text-ink-300">
				{$_('settings.offline_notify.privacy', { values: { site: iso(site) } })}
			</p>
			<p class="mt-2 text-xs text-ink-500">{$_('settings.offline_notify.tip')}</p>
			<p class="mt-1 text-xs text-ink-500">{$_('settings.offline_notify.timing')}</p>
		</div>

		{#if zeroClearnet}
			<p class="mt-3 text-sm text-ink-500">{$_('settings.offline_notify.zero_clearnet')}</p>
		{/if}

		{#if !$isUnlocked}
			<p class="mt-4 text-ink-600 dark:text-ink-300">{$_('settings.offline_notify.signin')}</p>
		{:else}
			<ul class="mt-5 space-y-5">
				{#each offered as o (o.id)}
					{@const c = o.id}
					<li
						class="notify-row border-t border-ink-100 pt-4 first:border-t-0 first:pt-0 dark:border-ink-800"
						style={`--row-logo: url('${LOGO[c]}')`}
					>
						<div class="flex flex-wrap items-center justify-between gap-2">
							<span class="font-semibold">{label(c)}</span>
							{#if states[c] === 'on'}
								<span class="text-sm font-semibold text-morphit-emerald"
									>✓ {$_('settings.offline_notify.on')}</span
								>
							{/if}
						</div>

						{#if c === 'blurt'}
							<!-- v1.24.12: notes to her own Blurt account. A checkbox:
							     on by default once another app is on. -->
							<label class="mt-2 flex items-start gap-2 text-sm">
								<input
									type="checkbox"
									class="mt-0.5 h-4 w-4 shrink-0 accent-morphit-emerald"
									data-testid="offline-notify-blurt"
									checked={blurtChecked}
									disabled={busy === 'blurt'}
									onchange={(e) => {
										const box = e.currentTarget as HTMLInputElement;
										void toggleBlurt(box.checked, box);
									}}
								/>
								<span class="[overflow-wrap:anywhere]"
									>{$_('settings.offline_notify.blurt_label', {
										values: { account: $blurtAccountName ?? '' }
									})}</span
								>
							</label>
							<p class="mt-1 text-xs text-ink-500 [overflow-wrap:anywhere]">
								{$_('settings.offline_notify.blurt_explain', {
									values: { bot: botOf('blurt') }
								})}
							</p>
							{#if blurtChecked && states.blurt !== 'on' && !otherOn}
								<p class="mt-1 text-xs text-ink-500" data-testid="offline-notify-blurt-later">
									{$_('settings.offline_notify.blurt_starts_later')}
								</p>
								<div class="mt-2">
									<BusyButton
										variant="secondary-quiet"
										size="sm"
										busy={busy === 'blurt'}
										onclick={() => toggleBlurt(true)}
									>
										{$_('settings.offline_notify.blurt_only')}
									</BusyButton>
								</div>
							{/if}
						{:else if states[c] === 'on' && !editing[c]}
							<div class="mt-2 flex flex-wrap gap-2">
								{#if c !== 'telegram' && c !== 'simplex'}
									<BusyButton
										variant="secondary-quiet"
										size="sm"
										onclick={() => (editing = { ...editing, [c]: true })}
									>
										{$_('settings.offline_notify.change')}
									</BusyButton>
								{/if}
								<BusyButton variant="ghost" size="sm" busy={busy === c} onclick={() => turnOff(c)}>
									{$_('settings.offline_notify.turn_off')}
								</BusyButton>
							</div>
						{:else if c === 'telegram'}
							{#if link?.channel === 'telegram' && states.telegram === 'pending'}
								<p class="mt-2 text-sm text-ink-600 [overflow-wrap:anywhere] dark:text-ink-300">
									{$_('settings.offline_notify.telegram_steps', {
										values: { bot: link.bot }
									})}
								</p>
								<p class="mt-2 font-mono text-2xl tracking-widest" dir="ltr">{link.code}</p>
								<div class="mt-2 flex flex-wrap items-center gap-3">
									<a
										class="btn-primary-sm px-3 py-1.5"
										href={`https://t.me/${encodeURIComponent(link.bot)}?start=${encodeURIComponent(link.code)}`}
										target="_blank"
										rel="noopener noreferrer">{$_('settings.offline_notify.telegram_open')}</a
									>
									<BusyButton
										variant="ghost"
										size="sm"
										disabled={busy === 'telegram'}
										onclick={() => cancelCode('telegram')}
									>
										{$_('settings.offline_notify.cancel')}
									</BusyButton>
								</div>
								<div class="mt-2">
									{#if linkGaveUp}
										<BusyButton
											variant="secondary-quiet"
											size="sm"
											busy={busy === 'telegram'}
											onclick={() => checkBotAgain('telegram')}
										>
											{$_('settings.offline_notify.telegram_check_again')}
										</BusyButton>
									{:else}
										<StatusLine kind="loading"
											>{$_('settings.offline_notify.telegram_waiting')}</StatusLine
										>
									{/if}
								</div>
							{:else}
								<p class="mt-1 text-sm text-ink-500 [overflow-wrap:anywhere]">
									{$_('settings.offline_notify.from_bot', { values: { bot: iso(`@${botOf(c)}`) } })}
								</p>
								<div class="mt-2">
									<BusyButton
										variant="secondary-quiet"
										size="sm"
										busy={busy === c}
										onclick={() => connectBot('telegram')}
									>
										{$_('settings.offline_notify.telegram_connect')}
									</BusyButton>
								</div>
							{/if}
						{:else if c === 'simplex'}
							<!-- v1.24.12: SimpleX has no user names; she connects to the
							     site's bot once and sends it a code, as with Telegram. -->
							{#if link?.channel === 'simplex' && states.simplex === 'pending'}
								<p class="mt-2 text-sm text-ink-600 [overflow-wrap:anywhere] dark:text-ink-300">
									{$_('settings.offline_notify.simplex_steps')}
								</p>
								<p
									class="mt-2 font-mono text-2xl tracking-widest"
									dir="ltr"
									data-testid="simplex-code"
								>
									{link.code}
								</p>
								{#if simplexQr}
									<img
										class="mt-2 h-44 w-44 rounded-lg bg-white p-1"
										src={simplexQr}
										alt={$_('settings.offline_notify.simplex_qr_alt')}
									/>
								{/if}
								<p
									class="mt-2 max-h-20 overflow-y-auto break-all rounded-lg bg-ink-50 p-2 font-mono text-xs dark:bg-ink-900"
									dir="ltr"
									data-testid="simplex-address"
								>
									{link.bot}
								</p>
								<div class="mt-2 flex flex-wrap items-center gap-3">
									<a
										class="btn-primary-sm px-3 py-1.5"
										href={link.bot}
										target="_blank"
										rel="noopener noreferrer">{$_('settings.offline_notify.simplex_open')}</a
									>
									<CopyButton value={link.bot} label={$_('settings.offline_notify.simplex_copy')} />
									<BusyButton
										variant="ghost"
										size="sm"
										disabled={busy === 'simplex'}
										onclick={() => cancelCode('simplex')}
									>
										{$_('settings.offline_notify.cancel')}
									</BusyButton>
								</div>
								<div class="mt-2">
									{#if linkGaveUp}
										<BusyButton
											variant="secondary-quiet"
											size="sm"
											busy={busy === 'simplex'}
											onclick={() => checkBotAgain('simplex')}
										>
											{$_('settings.offline_notify.telegram_check_again')}
										</BusyButton>
									{:else}
										<StatusLine kind="loading"
											>{$_('settings.offline_notify.telegram_waiting')}</StatusLine
										>
									{/if}
								</div>
							{:else}
								<p class="mt-1 text-sm text-ink-500 [overflow-wrap:anywhere]">
									{$_('settings.offline_notify.simplex_from')}
								</p>
								<div class="mt-2">
									<BusyButton
										variant="secondary-quiet"
										size="sm"
										busy={busy === c}
										onclick={() => connectBot('simplex')}
									>
										{$_('settings.offline_notify.simplex_connect')}
									</BusyButton>
								</div>
							{/if}
						{:else if states[c] === 'pending'}
							<p class="mt-2 text-sm text-ink-600 [overflow-wrap:anywhere] dark:text-ink-300">
								{$_(`settings.offline_notify.code_sent.${c}`, {
									values: { site: iso(site), bot: iso(shownBot(c)) }
								})}
							</p>
							<label class="mt-2 block">
								<span class="mb-1 block text-sm font-semibold"
									>{$_('settings.offline_notify.code_label')}</span
								>
								<input
									class="w-40 rounded-xl border border-ink-200 bg-white px-3 py-2 font-mono tracking-widest focus:outline-none dark:border-ink-700 dark:bg-ink-900"
									dir="ltr"
									inputmode="numeric"
									autocomplete="one-time-code"
									maxlength="6"
									bind:value={codes[c]}
								/>
							</label>
							<div class="mt-2 flex flex-wrap gap-2">
								<BusyButton
									variant="primary"
									size="sm"
									busy={busy === c}
									disabled={!/^\d{6}$/.test((codes[c] ?? '').trim())}
									onclick={() => confirm(c)}
								>
									{$_('settings.offline_notify.confirm')}
								</BusyButton>
								<BusyButton
									variant="ghost"
									size="sm"
									disabled={busy === c}
									onclick={() => cancelCode(c)}
								>
									{$_('settings.offline_notify.cancel')}
								</BusyButton>
							</div>
						{:else}
							{#if botOf(c) !== ''}
								<p class="mt-1 text-sm text-ink-500 [overflow-wrap:anywhere]">
									{$_('settings.offline_notify.from_bot', { values: { bot: iso(shownBot(c)) } })}
								</p>
							{/if}
							<div class="mt-2 flex flex-wrap items-center gap-2">
								<!-- autocomplete off for every channel, email too: the browser
								     does not save her notification address in its autofill. -->
								<input
									class="min-w-[12rem] flex-1 rounded-xl border border-ink-200 bg-white px-3 py-2 focus:outline-none dark:border-ink-700 dark:bg-ink-900"
									type={c === 'email' ? 'email' : 'text'}
									dir="ltr"
									autocomplete="off"
									spellcheck="false"
									maxlength="254"
									placeholder={PLACEHOLDER[c as AddressChannel]}
									aria-label={label(c)}
									bind:value={addresses[c]}
								/>
								<BusyButton
									variant="secondary-quiet"
									size="sm"
									busy={busy === c}
									busyLabel={$_('settings.offline_notify.sending')}
									disabled={(addresses[c] ?? '').trim() === ''}
									onclick={() => sendCode(c as AddressChannel)}
								>
									{$_('settings.offline_notify.send_code')}
								</BusyButton>
								{#if states[c] === 'on'}
									<BusyButton
										variant="ghost"
										size="sm"
										disabled={busy === c}
										onclick={() => stopEditing(c)}
									>
										{$_('settings.offline_notify.cancel')}
									</BusyButton>
								{/if}
							</div>
							{#if states[c] === 'on'}
								<p class="mt-1 text-xs text-ink-500">{$_('settings.offline_notify.change_hint')}</p>
							{/if}
						{/if}

						{#if errors[c]}
							<div class="mt-2"><StatusLine kind="error">{errorText(errors[c]!)}</StatusLine></div>
						{/if}
					</li>
				{/each}
				{#each leftover as c (c)}
					<li
						class="notify-row border-t border-ink-100 pt-4 first:border-t-0 first:pt-0 dark:border-ink-800"
						style={`--row-logo: url('${LOGO[c]}')`}
					>
						<span class="font-semibold">{label(c)}</span>
						<p class="mt-1 text-sm text-ink-500">{$_('settings.offline_notify.not_offered')}</p>
						<div class="mt-2">
							<BusyButton
								variant="secondary-quiet"
								size="sm"
								busy={busy === c}
								onclick={() => turnOff(c)}
							>
								{$_('settings.offline_notify.turn_off')}
							</BusyButton>
						</div>
						{#if errors[c]}
							<div class="mt-2"><StatusLine kind="error">{errorText(errors[c]!)}</StatusLine></div>
						{/if}
					</li>
				{/each}
			</ul>

			{#if Object.keys(states).length > 0}
				<div class="mt-6 border-t border-ink-100 pt-4 dark:border-ink-800">
					<BusyButton variant="danger-quiet" size="sm" busy={busy === 'all'} onclick={deleteAll}>
						{$_('settings.offline_notify.delete_all')}
					</BusyButton>
				</div>
			{/if}
			{#if deletedAll && Object.keys(states).length === 0}
				<div class="mt-3">
					<StatusLine kind="ok">{$_('settings.offline_notify.deleted')}</StatusLine>
				</div>
			{/if}
			{#if errors.all}
				<div class="mt-2"><StatusLine kind="error">{errorText(errors.all)}</StatusLine></div>
			{/if}
		{/if}
	</section>
{/if}

<style>
	/* v1.24.13: the logo stands a little inside the card's edge and passes
	 * behind the start of the name and the buttons. Same treatment as
	 * `.card-watermark` (app.css): no colour, dim, and not in the way of a
	 * click. The text fields have a solid face, so what is typed stays clear. */
	.notify-row {
		position: relative;
		isolation: isolate;
		padding-inline-start: 1.25rem;
	}

	.notify-row::before {
		content: '';
		position: absolute;
		z-index: -1;
		top: 0.75rem;
		inset-inline-start: -0.625rem;
		width: 4.25rem;
		height: 4.25rem;
		background: var(--row-logo) center / contain no-repeat;
		filter: grayscale(1);
		opacity: 0.15;
		pointer-events: none;
	}

	/* The first row has no space above its name. */
	.notify-row:first-child::before {
		top: -0.25rem;
	}

	@media (min-width: 640px) {
		.notify-row {
			padding-inline-start: 3.625rem;
		}

		.notify-row::before {
			top: 0.5rem;
			inset-inline-start: -0.375rem;
			width: 5.25rem;
			height: 5.25rem;
		}

		.notify-row:first-child::before {
			top: -0.5rem;
		}
	}
</style>
