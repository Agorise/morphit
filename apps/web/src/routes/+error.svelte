<script lang="ts">
	/**
	 * A link that leads nowhere, or a page that could not be opened (v1.24.19).
	 * It stands outside /[lang]/ (no page matched), so it loads its own words: a
	 * bare "404 Not Found" was in English and had no way back.
	 */
	import { onMount } from 'svelte';
	import { _, waitLocale } from 'svelte-i18n';
	import { page } from '$app/stores';
	import { initI18nFor } from '$i18n';
	import { isRtlLocale, matchSupported, type LocaleCode } from '$i18n/locales';
	import { localePath, pickLocaleFromAcceptLanguages } from '$i18n/path';
	import { brandName } from '$lib/brand/brand';

	let lang = $state<LocaleCode>('en');
	let ready = $state(false);
	onMount(() => {
		lang =
			matchSupported($page.url.pathname.split('/')[1] ?? '') ??
			pickLocaleFromAcceptLanguages(Array.from(navigator.languages ?? []));
		initI18nFor(lang);
		void waitLocale(lang)
			.catch(() => undefined)
			.then(() => (ready = true));
	});
	const missing = $derived($page.status === 404);
</script>

<svelte:head>
	<meta name="robots" content="noindex" />
	<title>{$brandName}</title>
</svelte:head>

{#if ready}
	<main
		{lang}
		dir={isRtlLocale(lang) ? 'rtl' : 'ltr'}
		class="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center gap-4 px-6 text-center"
		data-testid="page-missing"
	>
		<h1 class="font-display text-2xl font-bold">
			{missing ? $_('page_missing.title') : $page.status}
		</h1>
		<p class="text-ink-600 dark:text-ink-300">
			{missing ? $_('page_missing.body') : ($page.error?.message ?? '')}
		</p>
		<a
			class="inline-flex min-h-11 items-center rounded-lg bg-morphit-btn px-5 py-2 font-semibold text-morphit-btn-text hover:brightness-110"
			href={localePath('/', lang)}
			data-sveltekit-reload>{$_('scan_login.failed_back_home')}</a
		>
	</main>
{/if}
