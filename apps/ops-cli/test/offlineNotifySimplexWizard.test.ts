/**
 * v1.24.12 — `sudo morphit-ops offline-notify` → SimpleX: the owner asked for
 * "a very simple little wizard kinda thing for simplex, just like it has for
 * creating new session accounts". Set up (the upgrade's heal, then the bot's
 * address); then keep it, make a new bot, or turn it off.
 */
import { describe, expect, it } from 'vitest';
import {
	runOfflineNotify,
	type AdminAnswer,
	type SimplexWizardDeps
} from '../src/commands/offlineNotify.ts';
import type { HealResult } from '../src/lib/healTypes.ts';

async function wizard(
	answers: string[],
	opts: {
		offered?: string[];
		file?: Record<string, string>;
		heal?: HealResult;
		forgetOk?: boolean;
		purgeOk?: boolean;
	} = {}
) {
	const printed: string[] = [];
	const menus: string[][] = [];
	const steps: string[] = [];
	let offered = [...(opts.offered ?? [])];
	const next = (): string => {
		const a = answers.shift();
		if (a === undefined) throw new Error('the wizard asked more than the test answers');
		return a;
	};
	const simplex: SimplexWizardDeps = {
		heal: async () => {
			steps.push('heal');
			const r = opts.heal ?? {
				strategy: 'installed',
				verified: true,
				detail: 'SimpleX notes: installed.'
			};
			if (r.verified && !steps.includes('wanted:false')) offered = [...offered, 'simplex'];
			if (steps.includes('wanted:false')) offered = offered.filter((c) => c !== 'simplex');
			return r;
		},
		setWanted: (w) => {
			steps.push(`wanted:${w}`);
			return true;
		},
		forgetProfile: () => {
			steps.push('forget');
			return opts.forgetOk ?? true;
		}
	};
	const code = await runOfflineNotify(
		{ positional: [], colorEnabled: false, repoRoot: '/opt/morphit' },
		{
			isRoot: () => true,
			isTTY: true,
			print: (l) => printed.push(l),
			ask: async () => next(),
			askPassword: async () => next(),
			askYesNo: async () => next() === 'y',
			askChoice: async (_q, o) => {
				menus.push([...o]);
				const a = next();
				if (a === '#last') return o.length - 1;
				const i = o.findIndex((x) => x === a.slice(7));
				if (i < 0) throw new Error(`no "${a.slice(7)}" in [${o.join(' | ')}]`);
				return i;
			},
			admin: async (args): Promise<AdminAnswer> => {
				steps.push(`admin ${args.join(' ')}`);
				if (args[0] === 'status')
					return {
						ok: true,
						site: 'Vigilante Trading',
						link: 'https://vigilante.trading',
						hiddenOnly: false,
						tor: true,
						offered,
						off: {}
					};
				if (args[0] === 'check') return { ok: true, address: 'https://smp.example/a#/?v=1&x' };
				if (args[0] === 'purge-channel')
					return opts.purgeOk === false
						? { ok: false, error: 'failed', reason: 'db' }
						: { ok: true, removed: 3 };
				return { ok: true };
			},
			readEnv: () => ({ ...(opts.file ?? {}) }),
			writeEnv: () => undefined,
			restartRelay: async () => offered,
			simplex
		}
	);
	return { code, printed: printed.join('\n'), menus, steps };
}

describe('the SimpleX entry', () => {
	it('is in the menu right after Session, "Set up" until the relay offers it', async () => {
		const r = await wizard(['#last']);
		const menu = r.menus[0]!;
		expect(menu.indexOf('Set up SimpleX')).toBe(menu.indexOf('Set up Session') + 1);
		const on = await wizard(['#last'], { offered: ['simplex'] });
		expect(on.menus[0]).toContain('Change SimpleX');
	});

	it('set up: the bot installed and started, then its address shown', async () => {
		const r = await wizard(['#label Set up SimpleX', 'y', '#last']);
		expect(r.steps.filter((s) => s !== 'admin status')).toEqual(['heal', 'admin check simplex']);
		expect(r.printed).toContain('SimpleX notes: installed.');
		expect(r.printed).toContain('https://smp.example/a#/?v=1&x');
		// Back in the menu, it reads "Change" now.
		expect(r.menus.at(-1)).toContain('Change SimpleX');
	});

	it('set up where it was turned off: wanted again first', async () => {
		const r = await wizard(['#label Set up SimpleX', 'y', '#last'], {
			file: { MORPHIT_NOTIFY_SIMPLEX: 'off' }
		});
		expect(r.steps.filter((s) => s !== 'admin status')).toEqual([
			'wanted:true',
			'heal',
			'admin check simplex'
		]);
	});

	it('a bot that does not come up: said plainly, no address asked for', async () => {
		const r = await wizard(['#label Set up SimpleX', 'y', '#last'], {
			heal: {
				strategy: 'not-answering',
				verified: false,
				detail: 'SimpleX notes: the bot did not answer.'
			}
		});
		expect(r.printed).toContain('✗ SimpleX notes: the bot did not answer.');
		expect(r.steps).not.toContain('admin check simplex');
	});

	it('a new bot: users’ links deleted, the profile forgotten, set up again — only after a yes', async () => {
		const no = await wizard(
			[
				'#label Change SimpleX',
				'#label Make a new SimpleX bot for this site (a new address; users link SimpleX again)',
				'n',
				'#last'
			],
			{
				offered: ['simplex']
			}
		);
		expect(no.steps).not.toContain('forget');
		const r = await wizard(
			[
				'#label Change SimpleX',
				'#label Make a new SimpleX bot for this site (a new address; users link SimpleX again)',
				'y',
				'#last'
			],
			{ offered: ['simplex'] }
		);
		expect(r.steps.filter((s) => s !== 'admin status')).toEqual([
			'admin check simplex',
			'admin purge-channel simplex',
			'forget',
			'heal',
			'admin check simplex'
		]);
		expect(r.printed).toContain("3 users' SimpleX links deleted");
	});

	it('turned off: users’ links deleted, not wanted, the heal stops it; a failed delete changes nothing', async () => {
		const r = await wizard(['#label Change SimpleX', '#label Turn SimpleX off', 'y', '#last'], {
			offered: ['simplex']
		});
		expect(r.steps.filter((s) => s !== 'admin status')).toEqual([
			'admin check simplex',
			'admin purge-channel simplex',
			'wanted:false',
			'heal'
		]);
		const failed = await wizard(
			['#label Change SimpleX', '#label Turn SimpleX off', 'y', '#last'],
			{
				offered: ['simplex'],
				purgeOk: false
			}
		);
		expect(failed.steps).not.toContain('wanted:false');
		expect(failed.steps).not.toContain('heal');
	});

	it('keep it: nothing changed', async () => {
		const r = await wizard(['#label Change SimpleX', '#label Keep it as it is', '#last'], {
			offered: ['simplex']
		});
		expect(r.steps.filter((s) => s !== 'admin status')).toEqual(['admin check simplex']);
	});
});
