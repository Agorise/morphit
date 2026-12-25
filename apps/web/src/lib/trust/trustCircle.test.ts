/**
 * v1.24.11 (ADR-0055 M3) — your own circle of trust (trustCircle.ts). A
 * sock-puppet ring rates itself 5★ all day; it reaches your circle only if
 * you, or someone you rated 4★+, rated one of them 4★+.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import type { TradingPartner } from '@morphit/indexer-client';

const lists = vi.hoisted(() => new Map<string, TradingPartner[]>());
const asked = vi.hoisted(() => [] as string[]);
const broken = vi.hoisted(() => ({ sync: false }));
vi.mock('$lib/indexer/client', () => ({
	getPartners: (a: string) => {
		// An older client, or a test's partial mock, can throw before any promise.
		if (broken.sync) throw new Error('no getPartners here');
		return getPartnersAsync(a);
	}
}));
async function getPartnersAsync(a: string) {
	{
		asked.push(a);
		return { ok: true, data: { account: a, partners: lists.get(a) ?? [] } };
	}
}

const {
	MAX_TRUSTED_LISTS,
	_resetTrustCircle,
	buildTrustCircle,
	ensureTrustCircle,
	trustCircle,
	trustMarkerFor
} = await import('./trustCircle');

const p = (account: string, rating_given: number | null): TradingPartner => ({
	account,
	rating_given,
	rating_received: null,
	last_at: null
});

describe('the circle', () => {
	const circle = buildTrustCircle(
		'me',
		[p('alice', 5), p('bob', 4), p('carol', 2), p('dave', null), p('erin', 3)],
		new Map([
			['alice', [p('frank', 5), p('gina', 3), p('me', 5), p('bob', 5)]],
			['bob', [p('frank', 4), p('harry', 4)]],
			['erin', [p('ivan', 5)]], // I rated erin 3: not trusted, her word does not count
			['ring1', [p('ring2', 5)]] // not my partner at all
		])
	);
	it('people I rated: the stars, amber at 2★ or fewer', () => {
		expect(trustMarkerFor(circle, 'alice')).toEqual({ kind: 'you_rated', rating: 5, poor: false });
		expect(trustMarkerFor(circle, 'carol')).toEqual({ kind: 'you_rated', rating: 2, poor: true });
	});
	it('in a chat, my own good rating is left out (an earlier good trade says nothing about this one); a poor one still warns', () => {
		// v1.24.13: alice I rated 5★ — nothing in the chat (no one I trust rated her).
		expect(trustMarkerFor(circle, 'alice', 'chat')).toBeNull();
		// bob I rated 4★, and alice (whom I trust) rated him 5★: the circle's word shows.
		expect(trustMarkerFor(circle, 'bob', 'chat')).toEqual({ kind: 'vouched', n: 1 });
		expect(trustMarkerFor(circle, 'carol', 'chat')).toEqual({
			kind: 'you_rated',
			rating: 2,
			poor: true
		});
		expect(trustMarkerFor(circle, 'dave', 'chat')).toEqual({ kind: 'traded_before' });
		expect(trustMarkerFor(circle, 'frank', 'chat')).toEqual({ kind: 'vouched', n: 2 });
		// Order cards are unchanged: my own good rating shows there.
		expect(trustMarkerFor(circle, 'bob')).toEqual({ kind: 'you_rated', rating: 4, poor: false });
		expect(trustMarkerFor(circle, 'alice', 'card')).toEqual({
			kind: 'you_rated',
			rating: 5,
			poor: false
		});
	});
	it('traded, not rated', () => {
		expect(trustMarkerFor(circle, 'dave')).toEqual({ kind: 'traded_before' });
	});
	it('rated 4★+ by people I rated 4★+; 3★ and untrusted voices do not count', () => {
		expect(trustMarkerFor(circle, 'frank')).toEqual({ kind: 'vouched', n: 2 });
		expect(trustMarkerFor(circle, 'harry')).toEqual({ kind: 'vouched', n: 1 });
		expect(trustMarkerFor(circle, 'gina')).toBeNull();
		expect(trustMarkerFor(circle, 'ivan')).toBeNull();
		expect(trustMarkerFor(circle, 'ring2')).toBeNull();
	});
	it('nothing about myself, or before the circle is read', () => {
		expect(trustMarkerFor(circle, 'me')).toBeNull();
		expect(trustMarkerFor(null, 'alice')).toBeNull();
	});
});

describe('ensureTrustCircle', () => {
	beforeEach(() => {
		_resetTrustCircle();
		lists.clear();
		asked.length = 0;
		broken.sync = false;
	});
	it('never throws, even when the read throws before any promise: no circle', async () => {
		broken.sync = true;
		await expect(ensureTrustCircle('me', 1_000)).resolves.toBeUndefined();
		expect(get(trustCircle)).toBeNull();
	});
	it('reads my list, then the lists of the newest people I trust (at most 25), once per ten minutes', async () => {
		const mine = Array.from({ length: 30 }, (_, i) => p(`t${i}`, 5));
		lists.set('me', mine);
		lists.set('t0', [p('zoe', 4)]);
		await ensureTrustCircle('me', 1_000);
		expect(asked.length).toBe(1 + MAX_TRUSTED_LISTS);
		expect(asked).not.toContain('t25');
		expect(trustMarkerFor(get(trustCircle), 'zoe')).toEqual({ kind: 'vouched', n: 1 });
		await ensureTrustCircle('me', 1_000 + 9 * 60_000);
		expect(asked.length).toBe(1 + MAX_TRUSTED_LISTS);
		await ensureTrustCircle('me', 1_000 + 11 * 60_000);
		expect(asked.length).toBe(2 * (1 + MAX_TRUSTED_LISTS));
	});
});
