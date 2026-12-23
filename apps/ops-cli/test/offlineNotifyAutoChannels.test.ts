/**
 * v1.24.12 — `morphit-ops offline-notify status` names the two apps it does
 * not set up: SimpleX (the upgrade's bot) and Blurt notes (the relay's account).
 */
import { describe, expect, it } from 'vitest';
import { autoChannelLines } from '../src/commands/offlineNotify.ts';

describe('SimpleX and Blurt in the status', () => {
	it('both on', () => {
		const [sx, bl] = autoChannelLines({
			ok: true,
			offered: ['matrix', 'simplex', 'blurt'],
			off: {},
			blurt: { from: 'vigilante-relay', dailyMax: 200 }
		});
		expect(sx).toMatchObject({ label: 'SimpleX', ok: true });
		expect(bl).toMatchObject({ label: 'Blurt', ok: true });
		expect(bl!.text).toContain('@vigilante-relay');
		expect(bl!.text).toContain('at most 200 a day');
	});
	it('SimpleX without Tor is a warning; not running points at the upgrade; Blurt off says how', () => {
		const [noTor] = autoChannelLines({ ok: true, offered: [], off: { simplex: 'no_tor' } });
		expect(noTor).toMatchObject({ ok: false, warn: true });
		expect(noTor!.text).toContain('Tor');
		const [missing, bl] = autoChannelLines({ ok: true, offered: [], off: {}, blurt: null });
		expect(missing!.text).toContain('sudo morphit-ops upgrade --heals');
		expect(missing!.warn).toBe(false);
		expect(bl!.text).toContain('MORPHIT_NOTIFY_BLURT=off');
	});
	it('text from the relay is printed as plain text', () => {
		const [, bl] = autoChannelLines({
			ok: true,
			offered: ['blurt'],
			blurt: { from: 'x\u001b[31mred', dailyMax: 1 }
		});
		expect(bl!.text).not.toContain('\u001b');
	});
});
