<!-- The shop's sticker: a tag that sends waves (NFC). -->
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
	data-icon="sticker"
>
	<path d="M6 9.2a4.5 4.5 0 0 1 0 5.6" />
	<path d="M10 6.6a9 9 0 0 1 0 10.8" />
	<path d="M14 4a14 14 0 0 1 0 16" />
</svg>
