/**
 * The certificate e-mail check: `/.+@.+\..+/`
 * backtracks cubically on a long paste of '@' characters, freezing the wizard.
 */
import { describe, expect, it } from 'vitest';
import { validateAcmeEmail } from '../src/init/ansibleVars.ts';

describe('validateAcmeEmail', () => {
	it('answers at once on a long hostile paste', () => {
		const t = Date.now();
		expect(validateAcmeEmail('@'.repeat(2500))).not.toBe(true);
		// The old pattern took 6.5 s on this input (2-CPU host, 2026-12-23); the
		// fixed one, microseconds. 2 s leaves a busy CI runner room to pause us.
		expect(Date.now() - t).toBeLessThan(2_000);
	});
	it('still takes ordinary addresses and refuses non-addresses', () => {
		expect(validateAcmeEmail('me@example.org')).toBe(true);
		expect(validateAcmeEmail('a.b+c@mail.example.co.uk')).toBe(true);
		expect(validateAcmeEmail('me@example')).not.toBe(true);
		expect(validateAcmeEmail('me @example.org')).not.toBe(true);
	});
});
