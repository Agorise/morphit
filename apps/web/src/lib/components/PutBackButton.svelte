<!--
  "Put back in orderbook" on the user's own order that left the book while he
  traded on it (v1.24.18, $lib/orders/inTrade.ts): one tap, signed with his key.
-->
<script lang="ts">
	import { _ } from 'svelte-i18n';
	import { get } from 'svelte/store';
	import { identity } from '$stores/identity';
	import { broadcastOrderInTrade } from '$blurt/ops/order';
	import { recordInTrade } from '$lib/orders/inTrade';
	import BusyButton from '$components/BusyButton.svelte';
	import StatusLine from '$components/StatusLine.svelte';

	let {
		permlink,
		onback,
		fullWidth = false
	}: { permlink: string; onback: () => void; fullWidth?: boolean } = $props();

	let busy = $state(false);
	let failed = $state<'' | 'locked' | 'generic'>('');

	async function putBack(): Promise<void> {
		failed = '';
		const s = get(identity);
		if (s.state !== 'unlocked') {
			failed = 'locked';
			return;
		}
		busy = true;
		try {
			await broadcastOrderInTrade(s.live, permlink, false);
		} catch (err) {
			console.warn('[in-trade] putting the order back failed', err);
			failed = 'generic';
			return;
		} finally {
			busy = false;
		}
		recordInTrade(permlink, false);
		onback();
	}
</script>

<BusyButton size="sm" variant="secondary" {fullWidth} {busy} onclick={putBack}>
	{$_('my_orders.order.action_put_back')}
</BusyButton>
{#if failed}
	<StatusLine kind="warn">{$_(`post_order.broadcast_error.body_${failed}`)}</StatusLine>
{/if}
