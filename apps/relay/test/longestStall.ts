/**
 * The longest the event loop went without a turn while `p` ran, in ms — of its
 * OWN doing: a gap counts only as far as this process used the processor in it.
 * A regular expression that backtracks uses it all the while; a CI runner that
 * is frozen for a moment, or busy with others, uses none of ours (such a pause
 * failed this check on 2026-12-31, with 250 ms allowed).
 */
export async function longestStall<T>(
	p: () => Promise<T>
): Promise<{ stall: number; result: unknown }> {
	const used = (): number => {
		const u = process.cpuUsage();
		return (u.user + u.system) / 1000;
	};
	let last = performance.now();
	let lastUsed = used();
	let stall = 0;
	const turn = (): void => {
		const now = performance.now();
		const nowUsed = used();
		stall = Math.max(stall, Math.min(now - last, nowUsed - lastUsed));
		last = now;
		lastUsed = nowUsed;
	};
	const iv = setInterval(turn, 5);
	let result: unknown;
	try {
		result = await p();
	} catch (e) {
		result = e;
	}
	clearInterval(iv);
	turn();
	return { stall, result };
}
