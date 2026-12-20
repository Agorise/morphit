/**
 * BunkerWeb 1.6's scheduler reaches its instance by name (BUNKERWEB_INSTANCES),
 * not through the Docker API (v1.24.9): the shipped compose gives it no Docker
 * socket and no docker group, so `morphit-ops bunkerweb` no longer writes
 * DOCKER_GID before bringing it up (1.5.10's compose refused to start without it).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as bw from '../src/commands/bunkerweb.ts';

const REPO = resolve(__dirname, '..', '..', '..');
const read = (p: string): string => readFileSync(resolve(REPO, p), 'utf8');

describe('no Docker socket for BunkerWeb 1.6', () => {
	for (const f of [
		'ops/bunkerweb/docker-compose.yml',
		'ops/ansible/roles/bunkerweb/templates/docker-compose.yml.j2'
	])
		it(`${f}: no socket, no docker group, the instance named in the settings`, () => {
			const t = read(f).replace(/^\s*#.*$/gm, '');
			expect(t).not.toMatch(/docker\.sock|group_add|DOCKER_GID|bunkerweb_docker_gid/);
			expect(t).toMatch(/bunkerity\/bunkerweb-scheduler:1\.6\.20|bunkerweb_scheduler_image/);
		});
	for (const f of [
		'ops/bunkerweb/bunkerweb.env.example',
		'ops/ansible/roles/bunkerweb/templates/bunkerweb.env.j2'
	])
		it(`${f}: BUNKERWEB_INSTANCES=bunkerweb`, () =>
			expect(read(f)).toMatch(/^BUNKERWEB_INSTANCES=bunkerweb$/m));
	it('the installer neither writes nor asks for DOCKER_GID', () => {
		expect((bw as Record<string, unknown>).ensureDockerGidEnv).toBeUndefined();
		expect(bw.bunkerwebCommands('/opt/morphit', 'x.example', '-n').bringUp.join('\n')).not.toMatch(
			/DOCKER_GID/
		);
		expect(read('apps/ops-cli/src/commands/bunkerweb.ts')).not.toMatch(/DOCKER_GID/);
	});
	it('the Ansible role no longer resolves the docker group', () =>
		expect(read('ops/ansible/roles/bunkerweb/tasks/main.yml')).not.toMatch(/bunkerweb_docker_gid/));
});
