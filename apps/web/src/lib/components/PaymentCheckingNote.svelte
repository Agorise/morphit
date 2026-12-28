<!-- Shown while a fee payment without a clear answer is looked up on chain
     (payOnce.ts): it can take a minute or two, and leaving would lose track. -->
<script lang="ts">
	import { _ } from 'svelte-i18n';
	import { paymentChecking } from '$blurt/payOnce';
</script>

{#if $paymentChecking}
	<p
		class="mt-4 rounded-lg border border-amber-300/60 bg-amber-50 p-2.5 text-sm text-amber-900 dark:border-amber-700/50 dark:bg-amber-950/40 dark:text-amber-200"
		role="status"
		data-testid="payment-checking"
	>
		{$_('profile.send.checking')}
	</p>
{/if}
