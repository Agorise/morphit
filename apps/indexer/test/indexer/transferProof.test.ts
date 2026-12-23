/**
 * v1.24.12: the transfer proof (chatGates.ts hasProvenCounterparty and
 * transferProvesCounterparty) — what it asks, in which order, and that the
 * reciprocity flag refuses a transfer-proven pair exactly as it refuses a
 * conversation. A stub database answers each question; the SQL itself runs in
 * test/integration/trade-transfer-proof.test.ts.
 */
import { describe, expect, it } from 'vitest';

import {
	hasProvenCounterparty,
	transferProvesCounterparty,
	transferProvesTradeSql,
	type ChatGateDb
} from '../../src/indexer/chatGates';
import { CONSENSUS_V4_ACTIVATION_TIME } from '../../src/indexer/consensusActivation';

const V4 = new Date(CONSENSUS_V4_ACTIVATION_TIME);
const after = new Date(V4.getTime() + 60_000);
const before = new Date(V4.getTime() - 60_000);

/** Answers: the conversation counts (none), the transfer proof, the
 *  reciprocity pattern. Records what was asked. */
function stub(o: { chat?: boolean; proven: boolean; held: boolean }) {
	const asked: string[] = [];
	const db: ChatGateDb = {
		async query(text: string) {
			if (/FROM chat_messages\s+WHERE \(/.test(text) && /from_a/.test(text)) {
				asked.push('chat');
				const n = o.chat === true ? '2' : '0';
				return { rows: [{ from_a: n, from_b: n, span_seconds: o.chat ? '1000' : '0' }] } as never;
			}
			if (/trade_transfers/.test(text)) {
				asked.push('transfer');
				return { rows: [{ proven: o.proven }] } as never;
			}
			asked.push('reciprocity');
			return { rows: [{ held: o.held }] } as never;
		}
	};
	return { db, asked };
}

const args = (asOf: Date, orderPermlink: string | null = 'order-x') => ({
	a: 'alice',
	b: 'bob',
	asOf,
	orderPermlink
});

describe('the transfer proof (v1.24.12)', () => {
	it('admits a transfer-proven pair with no ring pattern', async () => {
		const s = stub({ proven: true, held: false });
		expect(await hasProvenCounterparty(s.db, args(after))).toBe(true);
		expect(s.asked).toEqual(['chat', 'transfer', 'reciprocity']);
	});

	it('refuses a transfer-proven pair the reciprocity pattern flags, as it refuses a conversation', async () => {
		const s = stub({ proven: true, held: true });
		expect(await hasProvenCounterparty(s.db, args(after))).toBe(false);
		expect(
			await transferProvesCounterparty(stub({ proven: true, held: true }).db, args(after))
		).toBe(false);
	});

	it('before the activation time it is not asked at all: the old verdict', async () => {
		const s = stub({ proven: true, held: false });
		expect(await hasProvenCounterparty(s.db, args(before))).toBe(false);
		expect(s.asked).toEqual(['chat']);
	});

	it('an op naming no order cannot be proven by a transfer', async () => {
		const s = stub({ proven: true, held: false });
		expect(await hasProvenCounterparty(s.db, args(after, null))).toBe(false);
		expect(s.asked).toEqual(['chat']);
	});

	it('no transfer: refused without asking the ring question', async () => {
		const s = stub({ proven: false, held: false });
		expect(await hasProvenCounterparty(s.db, args(after))).toBe(false);
		expect(s.asked).toEqual(['chat', 'transfer']);
	});

	it('a verified conversation still admits on its own (the transfer is not asked)', async () => {
		const s = stub({ chat: true, proven: false, held: false });
		expect(await hasProvenCounterparty(s.db, args(after))).toBe(true);
		expect(s.asked).toEqual(['chat', 'reciprocity']);
	});

	it('the same account on both sides is never proven', async () => {
		const s = stub({ proven: true, held: false });
		expect(await hasProvenCounterparty(s.db, { ...args(after), b: 'alice' })).toBe(false);
		expect(s.asked).toEqual([]);
	});

	it('the SQL condition bounds the transfer by the order, the activation time and asOf, and needs a message about the order', () => {
		const sql = transferProvesTradeSql('$1', '$2', '$3', '$4');
		expect(sql).toMatch(/tp_t\.block_time >= tp_o\.created_at/);
		expect(sql).toContain(`'${CONSENSUS_V4_ACTIVATION_TIME}'::timestamptz`);
		expect(sql).toMatch(/tp_t\.block_time <= \$4/);
		expect(sql).toMatch(/tp_m\.order_permlink = \$3/);
		expect(sql).toMatch(/tp_m\.created_at <= \$4/);
		expect(sql).toMatch(/tp_o\.account IN \(\$1, \$2\)/);
	});
});
