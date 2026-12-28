<!--
	On the login page, when a shop's bill waits and nobody is logged in here: an
	iPhone opens the shop's page in Safari, and Safari knows nothing of Morphit on
	the home screen. A bare login page would be the end of it, so the bill can be
	copied into the app the customer uses ("Paste the bill" there).
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from 'svelte-i18n';
	import CopyButton from '$components/CopyButton.svelte';
	import { waitingBill } from '$blurt/shopBill';

	let bill = $state<string | null>(null);
	onMount(() => {
		bill = waitingBill();
	});
</script>

{#if bill !== null}
	<div class="card mb-10 text-center" data-testid="bill-waiting">
		<!-- No heading element: it stands above the page's own h1. -->
		<p class="font-display text-xl font-bold">{$_('profile.send.bill_ready')}</p>
		<p class="mt-2 text-base">{$_('profile.send.bill_elsewhere')}</p>
		<CopyButton
			value={bill}
			label={$_('profile.send.bill_copy')}
			class="mt-5 w-full rounded-xl border-2 border-morphit-emerald px-4 py-3.5 text-lg font-bold"
			idleColorClass="text-morphit-teal dark:text-morphit-emerald"
		/>
		<p class="mt-4 text-sm text-ink-600 dark:text-ink-300">
			{$_('profile.send.bill_or_login')}
		</p>
	</div>
{/if}
