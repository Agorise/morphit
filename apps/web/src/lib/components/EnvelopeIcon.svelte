<!-- An envelope: where to post something ("Share mailing address" in chat). -->
<script lang="ts">
	let { class: cls = 'h-4 w-4' }: { class?: string } = $props();
</script>

<svg
	xmlns="http://www.w3.org/2000/svg"
	width="16"
	height="16"
	viewBox="0 0 24 24"
	fill="none"
	stroke="currentColor"
	stroke-width="2"
	stroke-linecap="round"
	stroke-linejoin="round"
	aria-hidden="true"
	class="flex-none {cls}"
	data-icon="envelope"
>
	<rect x="3" y="5" width="18" height="14" rx="2" />
	<path d="m3.5 7.5 8.5 6 8.5-6" />
</svg>
