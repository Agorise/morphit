<script lang="ts">
	/**
	 * /pay#blurt:… — a shop's page hands its bill to this wallet.
	 *
	 * The bill stands after the #, so no server sees it. It waits in this tab
	 * while the customer goes to the wallet (by way of the login when needed),
	 * which opens it on the Approve screen. Nothing is sent from here.
	 *
	 * The phone's share menu ends here too: the service worker answers its POST
	 * with the same address.
	 */
	import { onMount } from 'svelte';
	import { matchSupported } from '$i18n/locales';
	import { pickLocaleFromAcceptLanguages, localePath } from '$i18n/path';
	import { brandName, ensureBrand } from '$lib/brand/brand';
	import { keepBillFromHash } from '$blurt/shopBill';
	import { safeLocal } from '$lib/utils/safeStorage';

	void ensureBrand();

	onMount(() => {
		keepBillFromHash(window.location.hash);
		// The language this browser uses the site in, else the phone's own.
		const locale =
			matchSupported(safeLocal.get('morphit.locale') ?? '') ??
			pickLocaleFromAcceptLanguages(Array.from(navigator.languages ?? []));
		window.location.replace(localePath('/my/wallet', locale));
	});
</script>

<svelte:head>
	<!-- A bounce, never an indexable result (like /pair). -->
	<meta name="robots" content="noindex" />
	<title>{$brandName}</title>
</svelte:head>

<div style="display: flex; align-items: center; justify-content: center; min-height: 50vh;">
	<p style="color: rgb(var(--gray-666-rgb)); font-family: system-ui, sans-serif;">
		Opening {$brandName}…
	</p>
</div>
