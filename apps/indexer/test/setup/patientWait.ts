/**
 * vi.waitFor / vi.waitUntil give up after ONE second unless told otherwise. On
 * the shared CI runner a test that loads a language file or mounts a page can
 * need longer: a release run failed on exactly that (2026-12-31).
 *
 * Here the default is 20 s, in every workspace (setupFiles). It costs nothing:
 * a wait ends as soon as its condition holds. A wait that names its own limit
 * keeps it, such as the short ones that give something forbidden a chance to
 * happen.
 */
import { vi } from 'vitest';

export const PATIENT_WAIT_MS = 20_000;

type Limit = number | { timeout?: number; interval?: number };
const patient = (o?: Limit): Limit =>
	typeof o === 'number' ? o : { ...o, timeout: o?.timeout ?? PATIENT_WAIT_MS };

const { waitFor, waitUntil } = vi;
vi.waitFor = ((cb: Parameters<typeof waitFor>[0], o?: Limit) =>
	waitFor(cb, patient(o))) as typeof vi.waitFor;
vi.waitUntil = ((cb: Parameters<typeof waitUntil>[0], o?: Limit) =>
	waitUntil(cb, patient(o))) as typeof vi.waitUntil;
