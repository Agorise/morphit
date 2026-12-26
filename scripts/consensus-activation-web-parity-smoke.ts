#!/usr/bin/env tsx
/**
 * scripts/consensus-activation-web-parity-smoke.ts
 *
 * (v1.24.12) The app tells reviewers from when a rule of the indexers counts:
 * a first trade's review from the v1.21.17 activation time
 * (FIRST_TRADE_PROOF_FROM, the indexer's CONSENSUS_V2_ACTIVATION_TIME), and,
 * in the FAQ, a BLURT transfer as proof of a trade from the v1.24.12 one
 * (CONSENSUS_V4_ACTIVATION_TIME).
 * Nothing kept the two copies equal: a moved activation time would have the
 * app promise a date the indexers do not keep. The FAQ writes the v1.24.12
 * date out in words, so the English text is pinned to it too (the other nine
 * languages are translated from it in the same release). v1.24.15: the same for
 * the first-partner rule (CONSENSUS_V5_ACTIVATION_TIME).
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string): string => readFileSync(join(REPO, p), 'utf8');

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

const indexer = read('apps/indexer/src/indexer/consensusActivation.ts');
const web = read('apps/web/src/lib/feedback/sentReviews.ts');
const constOf = (src: string, name: string): string | null =>
	new RegExp(`export const ${name} = '([^']+)';`).exec(src)?.[1] ?? null;

const pairs: Array<[string, string]> = [['CONSENSUS_V2_ACTIVATION_TIME', 'FIRST_TRADE_PROOF_FROM']];
for (const [idx, app] of pairs) {
	const a = constOf(indexer, idx);
	const b = constOf(web, app);
	if (a === null || b === null) bad(`${app} = ${idx}`, `not found (indexer ${a}, app ${b})`);
	else if (a !== b) bad(`${app} = ${idx}`, `the app says ${b}, the indexers ${a}`);
	else ok(`${app} = ${idx} (${a})`);
}

const v4 = constOf(indexer, 'CONSENSUS_V4_ACTIVATION_TIME');
if (v4 !== null) {
	const d = new Date(v4);
	const words = `${d.getUTCDate()} ${d.toLocaleString('en', { month: 'long', timeZone: 'UTC' })} ${d.getUTCFullYear()}`;
	const en = JSON.parse(read('apps/web/src/lib/i18n/locales/en.json')) as {
		faq: { entries: Record<string, { a: string }> };
	};
	const said = Object.entries(en.faq.entries)
		.filter(([, e]) => /BLURT transfer/.test(e.a) && /\d{4}/.test(e.a))
		.map(([k, e]) => [k, e.a] as const);
	const wrong = said.filter(([, a]) => !a.includes(words));
	if (said.length === 0)
		bad('the FAQ names the v1.24.12 date', 'no FAQ answer about the BLURT transfer');
	else if (wrong.length > 0)
		bad(`the FAQ says ${words}`, `not in: ${wrong.map(([k]) => k).join(', ')}`);
	else ok(`the FAQ's ${said.length} answers on the BLURT transfer say ${words}`);
}

// v1.24.15: the FAQ also says from when a newcomer who does not come back no
// longer holds up a review (CONSENSUS_V5_ACTIVATION_TIME).
const v5 = constOf(indexer, 'CONSENSUS_V5_ACTIVATION_TIME');
if (v5 === null) bad('the v1.24.15 activation time', 'not found in consensusActivation.ts');
else {
	const d = new Date(v5);
	const words = `${d.getUTCDate()} ${d.toLocaleString('en', { month: 'long', timeZone: 'UTC' })} ${d.getUTCFullYear()}`;
	const en = JSON.parse(read('apps/web/src/lib/i18n/locales/en.json')) as {
		faq: { entries: Record<string, { a: string }> };
	};
	const a = en.faq.entries.how_to_leave_feedback?.a ?? '';
	const p = a.split('\n\n').find((x) => x.includes("can't hold up your review"));
	if (p?.startsWith(`**From ${words}, `) === true)
		ok(`the FAQ says a missing newcomer no longer holds up a review from ${words}`);
	else bad(`the FAQ says ${words} for the first-partner rule`, p ?? 'no such paragraph');
}

console.log('');
console.log('─'.repeat(56));
if (fail === 0) console.log(`✓ all ${pass} consensus-activation-web-parity scenarios passed`);
else {
	console.log(`✗ ${fail} FAILED, ${pass} passed`);
	process.exit(1);
}
