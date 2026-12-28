<!-- The "Scan to pay" icon: on the wallet's button and wherever the same scan is
     offered again. -->
<script lang="ts">
	let { class: cls = 'h-5 w-5' }: { class?: string } = $props();
</script>

<svg
	xmlns="http://www.w3.org/2000/svg"
	width="20"
	height="20"
	viewBox="0 0 24 24"
	fill="none"
	stroke="currentColor"
	stroke-width="2"
	stroke-linecap="round"
	stroke-linejoin="round"
	aria-hidden="true"
	class="flex-none {cls}"
	data-icon="scan"
>
	<path d="M3 7V5a2 2 0 0 1 2-2h2" />
	<path d="M17 3h2a2 2 0 0 1 2 2v2" />
	<path d="M21 17v2a2 2 0 0 1-2 2h-2" />
	<path d="M7 21H5a2 2 0 0 1-2-2v-2" />
	<path d="M7 12h10" />
</svg>
