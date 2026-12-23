#!/usr/bin/env tsx
/**
 * scripts/reputation-line-smoke.ts
 *
 * (v1.24.12) The owner picked one look for a trader's reputation, "option A":
 * five gold stars filled to the score, the score, "(reviews)" and "N trades",
 * each count explaining itself in a tooltip. He asked that every place showing
 * a trader's reputation and trade count show it the same way, and that no star
 * on the site be green ("i don't really like green stars at all").
 *
 * Checked here:
 *   1. The line is drawn by ONE component, TradeRepCluster: no page or
 *      component draws RatingChip or the trade count on its own.
 *   2. Every surface that shows a trader's reputation uses it: order cards
 *      and the order page (OrderPosterIdentity), the chat header
 *      (ConversationView), the profile and its review lists, and the review
 *      form (LeaveFeedbackForm).
 *   3. RatingChip draws the gold PartialStars and the review-count tooltip;
 *      TradeRepCluster the trade-count tooltip.
 *   4. No star glyph (★ ☆) or star row is drawn in the green or teal brand
 *      colour anywhere in the app.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WEB_SRC = join(REPO, 'apps/web/src');

let pass = 0;
let fail = 0;
const ok = (m: string): void => {
	pass++;
	console.log(`  ✓ ${m}`);
};
const bad = (m: string, d: string): void => {
	fail++;
	console.log(`  ✗ ${m}\n      ${d}`);
};

function svelteFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) out.push(...svelteFiles(p));
		else if (name.endsWith('.svelte')) out.push(p);
	}
	return out;
}

/** The file with its comments blanked (same length, so offsets still hold). */
function code(src: string): string {
	const blank = (m: string): string => m.replace(/[^\n]/g, ' ');
	return src
		.replace(/<!--[\s\S]*?-->/g, blank)
		.replace(/\/\*[\s\S]*?\*\//g, blank)
		.replace(/(^|[^:'"`])\/\/[^\n]*/g, (m, p: string) => p + blank(m.slice(p.length)));
}

const files = svelteFiles(WEB_SRC).map((p) => ({
	rel: relative(REPO, p),
	src: code(readFileSync(p, 'utf8'))
}));
const byName = (suffix: string) => files.find((f) => f.rel.endsWith(suffix));

// ── 1. one component draws the line ───────────────────────────────────────
{
	const ratingChipUsers = files.filter((f) => /<RatingChip\b/.test(f.src)).map((f) => f.rel);
	if (ratingChipUsers.length === 1 && ratingChipUsers[0]!.endsWith('/TradeRepCluster.svelte'))
		ok('only TradeRepCluster draws RatingChip');
	else bad('only TradeRepCluster draws RatingChip', `drawn by: ${ratingChipUsers.join(', ')}`);

	const tradeTextUsers = files
		.filter((f) => /orderbook\.card\.trades_only/.test(f.src))
		.map((f) => f.rel);
	if (tradeTextUsers.length === 1 && tradeTextUsers[0]!.endsWith('/TradeRepCluster.svelte'))
		ok('only TradeRepCluster writes the trade count');
	else
		bad('only TradeRepCluster writes the trade count', `written by: ${tradeTextUsers.join(', ')}`);
}

// ── 2. every surface uses it ──────────────────────────────────────────────
for (const [suffix, what] of [
	['lib/components/OrderPosterIdentity.svelte', 'order cards and the order page'],
	['lib/components/ConversationView.svelte', 'the chat header'],
	['routes/[lang]/[x+40][account=account]/+page.svelte', 'the profile and its review lists'],
	['lib/components/LeaveFeedbackForm.svelte', 'the review form']
] as const) {
	const f = byName(suffix);
	if (f && /<TradeRepCluster\b/.test(f.src)) ok(`${what} show the reputation line`);
	else bad(`${what} show the reputation line`, `${suffix} does not draw <TradeRepCluster>`);
}
{
	// The profile: under the name and on both review lists (received, given).
	const f = byName('routes/[lang]/[x+40][account=account]/+page.svelte');
	const n = f ? (f.src.match(/<TradeRepCluster\b/g) ?? []).length : 0;
	if (n >= 3) ok('the profile draws it under the name and on both review lists');
	else bad('the profile draws it under the name and on both review lists', `${n} of 3`);
}

{
	// v1.24.12: the 🌱 beside the profile's name, as on the order cards, until
	// the fourth trade (a trader saw it on his orders but not on his profile).
	const f = byName('routes/[lang]/[x+40][account=account]/+page.svelte');
	if (
		f &&
		/<h1[^>]*>\s*\{effectiveDisplayName\}\s*<\/h1>\s*\{#if profileTrades !== null && profileTrades < 4\}\s*<span data-testid="profile-new-trader"><NewTraderChip \/><\/span>/.test(
			f.src
		)
	)
		ok('the profile shows the 🌱 beside the name, until the fourth trade');
	else
		bad(
			'the profile shows the 🌱 beside the name, until the fourth trade',
			'not found after the <h1>'
		);
}

// ── 3. the parts ──────────────────────────────────────────────────────────
{
	const chip = byName('lib/components/RatingChip.svelte')?.src ?? '';
	const cluster = byName('lib/components/TradeRepCluster.svelte')?.src ?? '';
	if (/<PartialStars\b/.test(chip)) ok('RatingChip draws five part-filled stars (PartialStars)');
	else
		bad(
			'RatingChip draws five part-filled stars (PartialStars)',
			'no <PartialStars> in RatingChip'
		);
	if (/<Tooltip textKey="reputation\.reviews_tip"/.test(chip))
		ok('the review count explains itself in a tooltip');
	else bad('the review count explains itself in a tooltip', 'no reputation.reviews_tip tooltip');
	if (/<Tooltip textKey="reputation\.trades_tip"/.test(cluster))
		ok('the trade count explains itself in a tooltip');
	else bad('the trade count explains itself in a tooltip', 'no reputation.trades_tip tooltip');
	const stars = byName('lib/components/PartialStars.svelte')?.src ?? '';
	if (/fill-amber-400/.test(stars) && !/morphit-emerald|morphit-teal/.test(stars))
		ok('the stars are gold');
	else bad('the stars are gold', 'PartialStars is not filled amber-400, or uses a brand green');
}

// ── 4. no green stars ─────────────────────────────────────────────────────
{
	const GREEN = /(?:^|[\s"'{])(?:dark:)?(?:text|fill|stroke)-morphit-(?:emerald|teal)\b/;
	const STAR = /★|☆|starString\(|starGlyphs\(/g;
	const found: string[] = [];
	for (const f of files) {
		for (const m of f.src.matchAll(STAR)) {
			const at = m.index ?? 0;
			// The element the star sits in: from the last opening tag before it.
			const before = f.src.slice(Math.max(0, at - 800), at);
			const open = Math.max(
				...['<span', '<button', '<div', '<p', '<a ', '<li', '<td', '<h'].map((t) =>
					before.lastIndexOf(t)
				)
			);
			if (open < 0) continue;
			const element = before.slice(open);
			// Closed before the star (a sibling, not its parent): not its colour.
			if (/<\/(?:span|button|div|p|a|li|td|h\d)>/.test(element)) continue;
			if (GREEN.test(element)) {
				const line = f.src.slice(0, at).split('\n').length;
				found.push(`${f.rel}:${line}`);
			}
		}
	}
	if (found.length === 0) ok('no star on the site is drawn green');
	else bad('no star on the site is drawn green', found.join(', '));
}

console.log('');
console.log('─'.repeat(56));
if (fail === 0) console.log(`✓ all ${pass} reputation-line scenarios passed`);
else {
	console.log(`✗ ${fail} FAILED, ${pass} passed`);
	process.exit(1);
}
