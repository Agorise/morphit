<script lang="ts">
	/**
	 * PriceFuse. How long a scanned shop price still holds, as a burning fuse.
	 *
	 * The same bar as on PalmPay's till, so the customer's phone and the shop's
	 * screen burn down together. Green, amber for the last minute, red for the
	 * last 30 seconds. It draws only: the Send window keeps the time (by the
	 * chain's clock) and refuses to send, and the chain refuses a late
	 * transaction (sign.ts).
	 */
	import { _ } from 'svelte-i18n';

	interface Props {
		/** Whole seconds until the price ends. */
		left: number;
		/** Too late to pay (a few seconds before 0: a payment needs a block). */
		ended: boolean;
		/** False puts the flame out, such as while sending. */
		lit?: boolean;
	}

	let { left, ended, lit = true }: Props = $props();

	/** The shop holds a price this long. A full bar. */
	const HOLD_S = 120;

	const burning = $derived(lit && !ended);
	const hurry = $derived(left <= 60 && !ended);
	const hot = $derived(left <= 30 && !ended);
	const clock = $derived(`${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`);
	const words = $derived(
		ended
			? 'profile.send.fuse_ended'
			: hot
				? 'profile.send.fuse_hot'
				: hurry
					? 'profile.send.fuse_hurry'
					: 'profile.send.fuse_waiting'
	);
</script>

<div
	class="fuse"
	class:hurry
	class:hot
	class:ended
	data-testid={ended ? 'price-ended' : 'price-left'}
>
	<div class="state">
		<span class="dot"></span>
		<span role="status" class="what {hot ? 'text-red-700 dark:text-red-400' : ''}">{$_(words)}</span
		>
		{#if !ended}
			<span
				class="held {hot
					? 'text-red-700 dark:text-red-400'
					: hurry
						? ''
						: 'text-ink-600 dark:text-ink-300'}"
				>{hurry ? clock : $_('profile.send.fuse_held', { values: { t: clock } })}</span
			>
		{/if}
	</div>
	<div class="bar bg-ink-200 dark:bg-ink-700" aria-hidden="true">
		<div class="rope" style:width="{Math.min(100, ((ended ? 0 : left) / HOLD_S) * 100)}%">
			{#if burning}
				<span class="fire">
					<i class="glow"></i>
					<svg viewBox="0 0 24 32"
						><path
							fill="#FF6A1F"
							d="M12 0c1 6 9 10 9 19a9 11 0 0 1-18 1c0-5 3-6 4-11 2 1 3 3 3 5 2-4 3-8 2-14z"
						/><path
							fill="#FFD24A"
							d="M12 13c1 4 5 5 5 10a5 6.5 0 0 1-10 0c0-3 2-4 3-6 1 1 1.5 1 2-4z"
						/></svg
					>
					<i class="spark"></i><i class="spark"></i><i class="spark"></i>
				</span>
			{/if}
		</div>
	</div>
</div>

<style>
	/* The glow reaches past the end of the bar. The side padding gives it room, and
	 * `clip` keeps it from making the modal's card scroll sideways. */
	.fuse {
		--light: #2fb873;
		--dark: #1e8f58;
		margin-inline: -1.5rem;
		padding: 0.25rem 1.5rem 1.25rem;
		overflow-x: clip;
	}
	.hurry {
		--light: #f0a92b;
		--dark: #c27f0e;
	}
	.hot,
	.ended {
		--light: #e4572e;
		--dark: #b93a16;
	}

	.state {
		display: flex;
		align-items: center;
		gap: 10px;
		/* Room for two lines, so the window does not jump when the words change. */
		min-height: 40px;
		margin-bottom: 14px;
		font-size: 15px;
		line-height: 1.25;
	}
	.what {
		flex: 1;
		min-width: 0;
		text-wrap: balance;
	}
	.hurry .state,
	.ended .state {
		font-weight: 700;
	}
	.dot {
		flex: none;
		width: 11px;
		height: 11px;
		border-radius: 6px;
		background: var(--light);
		animation: dot 1.4s infinite;
	}
	.held {
		flex: none;
		white-space: nowrap;
		font-variant-numeric: tabular-nums;
		transition: font-size 0.32s;
	}
	.hurry .held {
		font-size: 20px;
	}
	.hot .held {
		font-size: 24px;
		animation: beat 1s ease-in-out infinite;
	}

	.bar {
		height: 12px;
		border-radius: 6px;
	}
	.rope {
		position: relative;
		height: 12px;
		border-radius: 6px;
		background: repeating-linear-gradient(115deg, var(--light) 0 7px, var(--dark) 7px 11px);
		transition: width 1s linear;
	}

	/* A point at the burning end of the rope. Everything else hangs on it. */
	.fire {
		position: absolute;
		inset-inline-end: 0;
		top: 6px;
		width: 0;
		height: 0;
		transition: transform 0.6s;
	}
	.hurry .fire {
		transform: scale(1.12);
	}
	.hot .fire {
		transform: scale(1.3);
	}
	.fire svg {
		position: absolute;
		left: -11px;
		top: -24px;
		width: 22px;
		max-width: none;
		height: 30px;
		transform-origin: 50% 85%;
		animation: flame 0.42s ease-in-out infinite alternate;
	}
	.glow {
		position: absolute;
		left: -26px;
		top: -26px;
		width: 52px;
		height: 52px;
		border-radius: 26px;
		background: radial-gradient(
			circle,
			rgba(255, 176, 46, 0.75),
			rgba(255, 110, 30, 0.28) 45%,
			transparent 70%
		);
		animation: glow 0.7s ease-in-out infinite alternate;
	}
	.spark {
		--fly: translate(17px, -24px);
		position: absolute;
		left: -2px;
		top: -6px;
		width: 4px;
		height: 4px;
		border-radius: 2px;
		background: #ffb02e;
		animation: spark 0.9s ease-out infinite;
	}
	.spark + .spark {
		--fly: translate(-13px, -28px);
		background: #ff7a2b;
		animation: spark 1.1s ease-out 0.3s infinite;
	}
	.spark + .spark + .spark {
		--fly: translate(23px, -8px);
		background: #ffd24a;
		animation: spark 0.8s ease-out 0.5s infinite;
	}

	@keyframes dot {
		50% {
			opacity: 0.25;
		}
	}
	@keyframes beat {
		0%,
		60%,
		100% {
			transform: scale(1);
		}
		25% {
			transform: scale(1.14);
		}
	}
	@keyframes flame {
		from {
			transform: scale(0.92, 1.06) rotate(-5deg);
		}
		to {
			transform: scale(1.06, 0.9) rotate(6deg);
		}
	}
	@keyframes glow {
		from {
			opacity: 0.55;
			transform: scale(0.88);
		}
		to {
			opacity: 1;
			transform: scale(1.1);
		}
	}
	@keyframes spark {
		to {
			transform: var(--fly);
			opacity: 0;
		}
	}
</style>
