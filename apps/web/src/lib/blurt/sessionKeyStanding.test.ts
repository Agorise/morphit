/** Is the session's posting key still the account's? (v1.24.18) */
import { beforeEach, describe, expect, it, vi } from 'vitest';

let reply: () => unknown = () => null;
vi.mock('./accountKeys', () => ({ fetchAccountKeys: async () => reply() }));
vi.mock('$net/config', () => ({
	MORPHIT_INDEXER_ORIGIN: '',
	resolveOrigin: () => 'https://x.test'
}));
import { formatPublicKeyBLT, generateFullIdentity } from '$crypto/keygen';
import { sessionKeyStanding } from './sessionKeyStanding';

type Id = Awaited<ReturnType<typeof generateFullIdentity>>;
let old: Id;
let fresh: Id;
const keysOf = async (id: Id, posting: Uint8Array[] = [id.keys.posting!.publicKey]) => {
	const auth = async (...pubs: Uint8Array[]) => ({
		weight_threshold: 1,
		account_auths: [],
		key_auths: await Promise.all(pubs.map(async (p) => [await formatPublicKeyBLT(p), 1]))
	});
	return {
		owner: await auth(id.keys.owner!.publicKey),
		active: await auth(id.keys.active!.publicKey),
		posting: await auth(...posting),
		memo_key: await formatPublicKeyBLT(id.keys.memo!.publicKey)
	};
};
const standing = () => sessionKeyStanding(old.keys.posting!.publicKey, 'alice');

beforeEach(async () => {
	old ??= await generateFullIdentity();
	fresh ??= await generateFullIdentity();
});

describe('sessionKeyStanding', () => {
	it('listed, alone or beside another: current', async () => {
		const mine = await keysOf(old);
		reply = () => mine;
		expect(await standing()).toBe('current');
		const two = await keysOf(fresh, [fresh.keys.posting!.publicKey, old.keys.posting!.publicKey]);
		reply = () => two;
		expect(await standing()).toBe('current');
	});
	it('the account has other keys: replaced', async () => {
		const other = await keysOf(fresh);
		reply = () => other;
		expect(await standing()).toBe('replaced');
	});
	it('no such account, or the same key in another role: not called replaced', async () => {
		reply = () => null;
		expect(await standing()).toBe('unknown');
		const odd = { ...(await keysOf(fresh)), memo_key: '' };
		odd.memo_key = await formatPublicKeyBLT(old.keys.posting!.publicKey);
		reply = () => odd;
		expect(await standing()).toBe('unknown');
	});
	it('could not find out: throws, never an answer', async () => {
		reply = () => {
			throw new Error('502');
		};
		await expect(standing()).rejects.toThrow('502');
	});
});
