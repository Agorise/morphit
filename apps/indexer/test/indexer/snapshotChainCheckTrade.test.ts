/**
 * Tier-2 snapshot check, v1.24.12: trade_transfers rows (snapshotChainCheck.ts).
 * A row admits partner names and reviews (chatGates.ts hasProvenCounterparty),
 * so a planted one is what the check looks for: each sampled row must be the
 * transfer at its recorded position on chain (read with agreement), stamped at
 * or after the v1.24.12 activation time, with a party that holds an order
 * posted by then.
 */
import { describe, expect, it } from 'vitest';

import { checkSnapshotAgainstChain, type WaiverRow } from '../../src/indexer/snapshotChainCheck';
import { CONSENSUS_V4_ACTIVATION_TIME } from '../../src/indexer/consensusActivation';
import {
	agreedReader,
	block,
	FakeNode,
	transfer,
	trx,
	type FakeBlock
} from '../testutils/fakeChain';

const T = new Date(Date.parse(CONSENSUS_V4_ACTIVATION_TIME) + 3 * 3600_000);
const chainBlock: FakeBlock = block(80181390, T, [
	trx([transfer('someone', 'else', '1.000 BLURT')]),
	trx([transfer('alice', 'bob', '500.000 BLURT')])
]);
const honestRow: WaiverRow = {
	recipient: 'bob',
	sender: 'alice',
	block_num: '80181390',
	trx_in_block: 1,
	op_in_trx: 0,
	block_time: T,
	trx_id: chainBlock.transaction_ids[1]!,
	amount_blurt: '500.000'
};

/** A database holding one trade_transfers row (and no waiver rows). */
function dbWith(row: WaiverRow, partyHoldsOrder = true, atV78 = true, seen: string[] = []) {
	return {
		query: async (sql: string) => {
			seen.push(sql);
			if (/to_regclass\('trade_transfers'\)/.test(sql)) return { rows: [{ t: 'trade_transfers' }] };
			if (/to_regclass/.test(sql)) return { rows: [{ t: null }] };
			if (/FROM schema_migrations WHERE version = 78/.test(sql))
				return { rows: atV78 ? [{}] : [], rowCount: atV78 ? 1 : 0 };
			if (/COUNT\(\*\)::text AS n FROM trade_transfers/.test(sql)) return { rows: [{ n: '1' }] };
			if (/FROM trade_transfers\s+ORDER BY trade_transfers\.block_num/.test(sql))
				return { rows: [row] };
			if (/FROM orders WHERE account IN \(\$1, \$2\)/.test(sql))
				return { rows: partyHoldsOrder ? [{}] : [], rowCount: partyHoldsOrder ? 1 : 0 };
			if (/MIN\(block_num\)/.test(sql)) return { rows: [{ lo: null, hi: null }] };
			if (/COUNT\(\*\)::text AS n/.test(sql)) return { rows: [{ n: '0' }] };
			return { rows: [] };
		}
	};
}

const node = new FakeNode(new Map([[80181390, chainBlock]]));
const honest = (m: string, p: readonly unknown[]): unknown => node.call(m, p);

async function check(
	row: WaiverRow,
	opts: {
		operators?: Array<(m: string, p: readonly unknown[]) => unknown>;
		party?: boolean;
		atV78?: boolean;
		seen?: string[];
		said?: string[];
	} = {}
) {
	const reader = agreedReader(opts.operators ?? [honest, honest], 2);
	const r = await checkSnapshotAgainstChain({
		db: dbWith(row, opts.party ?? true, opts.atV78 ?? true, opts.seen) as never,
		chain: {
			getBlock: async () => {
				throw new Error('a trade row must be read with agreement, not from one node');
			},
			condenserAgreed: reader.condenserAgreed,
			trustedQuorumSize: reader.trustedQuorumSize
		},
		startBlock: 1,
		samples: 8,
		randomInt: () => 0,
		say: (line: string) => void opts.said?.push(line)
	});
	return { ...r, calls: reader.calls };
}

describe('Tier-2 snapshot check: trade_transfers rows (v1.24.12)', () => {
	it('a row that is the transfer on chain is verified, from an agreed block', async () => {
		const r = await check(honestRow);
		expect(r).toMatchObject({ verdict: 'verified', sampled: 1, verified: 1, failures: [] });
		expect(r.calls).toEqual([{ method: 'get_block', params: [80181390], minAgree: 2 }]);
	});

	const FORGED: Array<[string, Partial<WaiverRow>]> = [
		['another amount', { amount_blurt: '9999.000' }],
		['another sender', { sender: 'mallory' }],
		['another recipient', { recipient: 'mallory' }],
		['another place in the block', { trx_in_block: 0 }],
		['another time', { block_time: new Date(T.getTime() + 3000) }]
	];
	for (const [what, change] of FORGED) {
		it(`a row with ${what} quarantines the snapshot`, async () => {
			const r = await check({ ...honestRow, ...change });
			expect(r.verdict).toBe('quarantine');
			expect(r.failures[0]).toMatch(/^trade_transfers row/);
		});
	}

	it('a row stamped before the v1.24.12 activation time quarantines it, even when the transfer is real', async () => {
		const early = new Date(Date.parse(CONSENSUS_V4_ACTIVATION_TIME) - 3000);
		const old = block(80181390, early, [trx([transfer('alice', 'bob', '500.000 BLURT')])]);
		const n = new FakeNode(new Map([[80181390, old]]));
		const op = (m: string, p: readonly unknown[]): unknown => n.call(m, p);
		const r = await check(
			{ ...honestRow, trx_in_block: 0, trx_id: old.transaction_ids[0]!, block_time: early },
			{ operators: [op, op] }
		);
		expect(r.verdict).toBe('quarantine');
		expect(r.failures[0]).toMatch(/v1\.24\.12 activation time/);
	});

	it('a row neither of whose accounts holds an order by then quarantines it', async () => {
		const r = await check(honestRow, { party: false });
		expect(r.verdict).toBe('quarantine');
		expect(r.failures[0]).toMatch(/neither account holds an order/);
	});

	it('a snapshot older than schema v78: the rows left from this node are not its to be judged by', async () => {
		const seen: string[] = [];
		const said: string[] = [];
		const r = await check(honestRow, { party: false, atV78: false, seen, said });
		expect(r.failures).toEqual([]);
		expect(r.sampled).toBe(0);
		expect(
			seen.some((q) => /FROM trade_transfers\s+ORDER BY trade_transfers\.block_num/.test(q))
		).toBe(false);
		expect(said.join('\n')).toMatch(/predates schema v78/);
	});
});
