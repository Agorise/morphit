<!-- A delivery truck: something is on its way ("Record shipment" in chat). It
     drives the way the page reads. -->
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
	class="flex-none rtl:[transform:scaleX(-1)] {cls}"
	data-icon="truck"
>
	<path d="M14 17V6a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h2" />
	<path d="M9 17h6" />
	<path d="M14 9h4l4 4.5V16a1 1 0 0 1-1 1h-2" />
	<circle cx="7" cy="17.5" r="2" />
	<circle cx="17" cy="17.5" r="2" />
</svg>
