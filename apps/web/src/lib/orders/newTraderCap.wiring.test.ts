/**
 * v1.24.11 (ADR-0055 M6) — both order forms (post and edit) refuse an order
 * over the new-account cap inside the amount check that gates their submit
 * button, with the trader's own trade count read from the instance. (The
 * cap's rules are proved in newTraderCap.test.ts; a page render needs the
 * whole posting flow, so this reads the two pages' source.)
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const page = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const FORMS = {
	post: page('../../routes/[lang]/post/+page.svelte'),
	edit: page('../../routes/[lang]/post/edit/[permlink]/+page.svelte')
};

/** The body of `const amountError = $derived.by(() => { … });`. */
function amountErrorBody(src: string): string {
	const start = src.indexOf('const amountError = $derived.by(');
	expect(start).toBeGreaterThan(-1);
	const end = src.indexOf('\n\t});', start);
	return src.slice(start, end);
}

describe('the order forms apply the new-account cap', () => {
	for (const [name, src] of Object.entries(FORMS)) {
		it(`${name}: in the amount check, with the reason and the trade count`, () => {
			const body = amountErrorBody(src);
			expect(body).toContain('overNewTraderCap(');
			expect(body).toContain("'post_order.errors.new_trader_cap'");
			expect(body).toContain('myTradeCount');
			expect(src).toMatch(
				/getReputationReceipt\(blurtAccount\)[\s\S]{0,200}myTradeCount = r\.data\.summary\.trade_count/
			);
		});
	}
});
