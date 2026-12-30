<script lang="ts">
	/**
	 * KeysChangedBanner (v1.24.18): the account has new keys on the chain and
	 * this browser is unlocked with the old ones (sessionKeyStanding.ts). Says
	 * so once, calmly, on every page, with the way to the new ones. Asked once
	 * per session and account; a lookup that fails says nothing (the first
	 * broadcast checks the key again and says the same).
	 *
	 * Not on /onboarding/*: that is where the new keys are typed in.
	 */
	import { _ } from 'svelte-i18n';
	import { page } from '$app/stores';
	import { localePath } from '$i18n/path';
	import { DEFAULT_LOCALE, type LocaleCode } from '$i18n/locales';
	import { liveIdentity } from '$stores/identity';
	import { blurtAccountName } from '$blurt/ops/profile';

	const currentLang = $derived(($page.data?.lang ?? DEFAULT_LOCALE) as LocaleCode);
	const onOnboarding = $derived($page.url.pathname.includes('/onboarding/'));

	/** The account whose keys were replaced, or null. */
	let replacedFor = $state<string | null>(null);

	$effect(() => {
		const key = $liveIdentity?.posting.publicKey;
		const account = $blurtAccountName;
		replacedFor = null;
		if (!key || !account) return;
		let left = false;
		void import('$blurt/sessionKeyStanding')
			.then((m) => m.sessionKeyStanding(key, account))
			.then((standing) => {
				if (!left && standing === 'replaced') replacedFor = account;
			})
			.catch(() => {
				// Could not find out: nothing is said.
			});
		return () => {
			left = true;
		};
	});
</script>

{#if replacedFor !== null && !onOnboarding}
	<div
		class="border-b border-amber-500/40 bg-amber-500/10 text-ink-900 dark:text-ink-50"
		role="status"
		data-testid="keys-changed-banner"
	>
		<div
			class="mx-auto flex max-w-4xl flex-wrap items-center justify-center gap-x-3 gap-y-1 px-4 py-2 text-center text-xs md:text-sm"
		>
			<span class="font-semibold">
				{$_('keys_changed.heading', { values: { account: replacedFor } })}
			</span>
			<span class="text-ink-700 dark:text-ink-200">{$_('keys_changed.body')}</span>
			<a
				href={localePath('/onboarding/import', currentLang)}
				class="font-semibold text-morphit-teal underline underline-offset-2 hover:no-underline dark:text-morphit-emerald"
			>
				{$_('keys_changed.cta')}
			</a>
		</div>
	</div>
{/if}
