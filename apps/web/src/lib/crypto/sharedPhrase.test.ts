/**
 * The same 12 words open Morphit, PalmPay and PeerHub (v1.24.18): all three
 * derive the account's keys by Morphit's recipe, and open its keyfiles. So the
 * recipe ('morphit-v1/master', 'morphit-v1/<role>') and the keyfile format
 * ('morphit-keystore-v1') are frozen. If a test here fails, do not change the
 * expected values: people would get another account in the other two apps, and
 * their keyfiles would stop opening.
 *
 * The keys below were also worked out without any of this code (Python's
 * PBKDF2 and BLAKE2b, and plain secp256k1 arithmetic).
 */
import { describe, expect, it } from 'vitest';
import { formatPublicKeyBLT, importFullIdentityFromSeed, mnemonicForBackup } from './keygen';
import { blobToEnvelope, decryptIdentity } from './keystore';

const PHRASE =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const KEYS = {
	owner: 'BLT73xMBc5QHtobmaeDb7zVng19UQ8qzejS563Jnf2JejQFBA3axc',
	active: 'BLT5GCqHaqLFx9twVvSfhDVMv5E9JjP84iggygabz2gNAFype9PJ1',
	posting: 'BLT8Z3xrSrZh7gvytPB6vJZkozkmiBipj79Ucm5wytnVUyNPYNSoq',
	memo: 'BLT8B4taFPPSEWJvHPGkZJAEY1Pxp6TXcRFRCt3B8GaUnDukcpdEG'
} as const;
/** Made by v1.24.18 from PHRASE, with the password below. */
const KEYFILE = `{"format":"morphit-keystore-v1","scheme":"simple-passphrase","v":1,"kdf":"argon2id","kdfParams":{"opslimit":2,"memlimit":67108864},"salt":"n/ECKeIDfveWJ+wTbvPiNA==","nonce":"VbZeZP3NEpwuda8tUgrtVj7F5V25eN3+","ciphertext":"pex+jepeJXz6Vp2J4roWH3iYT7wrxB2bJ/fVxJwc/cqScUUN8lvaKo9EV+BAIbQep97SOjsMCEnp8XMhC5WOZLwGFrqpOudZ+h1dfjzrtjS/L/Hhu18J8yHoyEtgGDRSGfLjzoRPYyudwzN25NHYLrXQnIStCzdxIpBzlc3uKh5UGjmInrbV4+Uw1SGBQcdRjdHei0Wo+m0MNPbKwc/EmLqbj9oh5CuW3vrfZoQ/JVSkh6rwoMZbEqGAAxNx67Pkp3NMKjqW3K2hEoy/pucSb32uH+QxuCjCmjB2uuBlP7+uE6lLw862tiim55R16EbOr7MmnSv1+eSbOcnUAdmCNUI7+Ur2+ssbsQFiL6xjXw/Lf6V4HGiycK7Ha/SBdKb5P5C/yYcxxZzCWimxdxIJvVZhMexZ5nQwrNaoHyvVJDuHdB/07T3T29KqPrenInep0TvPvP2PBWQenhLpGJ/gn1XnetVPk69nHPT3pRz5MpHTZ0hwnuPZnnIezwK9SVJzmYgrkdvZf8LDCinauOb8nlK6iuHyu3R93S7tIbz9B5JqTIJvN4O1zqsq89K8AgATC6nclNep26J1tnDFGyq+rzBkdPsn7H0CyoMbaA/+3DLLnRIY8zC7cT/fxEGvgE270pBQhB70gIohDHNF3ei2/zLf7eAGg5fLshoT8kjhB6e65gaDBpHz+Xah7Qjs3e88ZhmsTEN1Gs0MlCnNOl7ayWUkNCVPRYBzCqmmqb1YRx/yVtsA81nl9dQvVc3srZ0ILd7JDzFGyRHoueVFok/VEfjKt4VWME98ayTqgglmoHLOVZXXthRkbPPcCq90y/XAYeo=","createdAt":1798592022260}`;
const PASSWORD = 'correct horse battery staple';

const publicKeys = async (id: Awaited<ReturnType<typeof importFullIdentityFromSeed>>) => ({
	owner: await formatPublicKeyBLT(id.keys.owner!.publicKey),
	active: await formatPublicKeyBLT(id.keys.active!.publicKey),
	posting: await formatPublicKeyBLT(id.keys.posting!.publicKey),
	memo: await formatPublicKeyBLT(id.keys.memo!.publicKey)
});

describe('the 12 words shared with PalmPay and PeerHub', () => {
	it('this phrase gives these four keys', async () => {
		expect(await publicKeys(await importFullIdentityFromSeed(PHRASE))).toEqual(KEYS);
	});

	it('a keyfile made earlier still opens, to the same words and keys', async () => {
		const id = await decryptIdentity(await blobToEnvelope(new Blob([KEYFILE])), PASSWORD);
		expect(await publicKeys(id)).toEqual(KEYS);
		expect(mnemonicForBackup(id)).toBe(PHRASE);
	});
});
