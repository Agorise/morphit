/**
 * The lint gate's eslint half (lint-gate-smoke.ts is the prettier half):
 * eslint for the web app, errors only. It had three when the gate arrived: two
 * disable-comments naming a rule the config does not load, and one useless
 * escape. Warnings are not gated; they are a separate decision.
 *
 * Its own smoke since v1.24.12: the first sharded CI push ran prettier and
 * eslint in one smoke on a runner busy with seven jobs, and together they
 * passed the 240 s each smoke may take (69 s on a quiet machine). Apart, each
 * has its own 240 s.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const REPO = join(import.meta.dirname, '..');

let pass = 0;
let fail = 0;
try {
	execFileSync(join(REPO, 'node_modules', '.bin', 'eslint'), ['--quiet', '.'], {
		cwd: join(REPO, 'apps', 'web'),
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024
	});
	pass++;
	console.log('  ✓ eslint reports no errors in apps/web');
} catch (err) {
	const e = err as { status?: number; stdout?: string };
	fail++;
	console.log(`  ✗ eslint reports errors in apps/web (exit ${e.status})`);
	console.log(
		`      ${String(e.stdout ?? '')
			.split('\n')
			.filter(Boolean)
			.slice(0, 6)
			.join(' | ')}`
	);
}

console.log('');
console.log(`${pass} passed, ${fail} failed`);
if (fail > 0) {
	console.log('✗ lint gate (eslint) FAILED');
	process.exit(1);
}
console.log(`✓ all ${pass} lint-gate eslint scenarios passed`);
