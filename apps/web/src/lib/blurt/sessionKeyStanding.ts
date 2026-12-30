/**
 * Is the posting key of this session still one of its account's? (v1.24.18)
 *
 * The same 12 words open Morphit, PalmPay and PeerHub, so an account can get
 * new keys somewhere else (PalmPay's "My phone was stolen" replaces all of
 * them) while this browser still remembers the old ones. The old password
 * still unlocks them here, and until now nothing said that they no longer
 * work: the first order or message failed with "This tab is signed in with a
 * different account's keys".
 *
 * 'replaced' is said only when the chain listed the account's keys and this one
 * is in none of its roles. Throws when that could not be found out: never an
 * answer. The BLT formatter is loaded on demand (it drags bip39 + secp256k1).
 */
import { fetchAccountKeys } from './accountKeys';
import { MORPHIT_INDEXER_ORIGIN, resolveOrigin } from '$net/config';
import { verifyPostingKey } from '$crypto/postingVerify';

export type KeyStanding = 'current' | 'replaced' | 'unknown';

export async function sessionKeyStanding(
	postingPublicKey: Uint8Array,
	account: string
): Promise<KeyStanding> {
	const { formatPublicKeyBLT } = await import('$crypto/keygen');
	const pub = await formatPublicKeyBLT(postingPublicKey);
	const keys = await fetchAccountKeys(resolveOrigin(MORPHIT_INDEXER_ORIGIN), account);
	if (keys === null) return 'unknown';
	const verdict = verifyPostingKey(keys, pub);
	if (verdict.kind === 'ok') return 'current';
	return verdict.kind === 'not-found' ? 'replaced' : 'unknown';
}
