# Morphit v1.24.9

**Kubo (IPFS) 0.43.1, a newer frontend nginx, and Morphit ready for Node.js 26.**

- **Kubo v0.42.0 → v0.43.1.** Kubo 0.43 fixes several ways a stranger could make the IPFS daemon
  use up its memory or crash (malformed blocks, WebTransport and HTTP/3 messages, a routing race).
  Until now a changed Kubo pin reached new installs only: every running server kept the Kubo it was
  installed with. The upgrade now updates Kubo on installed servers too.
- **Frontend nginx 1.30.7 → 1.30.8** (Alpine 3.24.4), the newest stable nginx, to stay current.
  The frontend serves plain HTTP behind BunkerWeb and over Tor and I2P, so the TLS 1.3 bug fixed in
  1.30.8 (CVE-2026-132779) never reached it.
- **Node.js 26.** Node 26 has been the long-term-support line since 2026-10-28; Node 22's security
  support ends 2027-04-30. Morphit still runs on Node 22. This release fixes everything that broke
  when the whole test suite ran on Node 24 and Node 26, so a later release can move to Node 26
  safely. The most serious: on Node 26, a zero-clearnet server's guard against the open internet
  left every refused request waiting forever (nothing leaked; the server would have stopped
  working). It never happens on Node 22, which every server runs.

This is a security release: servers on v1.24.7 or newer install it by themselves early in the
morning.

## For operators

### Kubo is updated on upgrade (OPERATIONS.md, "IPFS release hosting")

**Nothing to do.** During the upgrade, an installed `/usr/local/bin/ipfs` older than v0.43.1 is
brought up to it:

- from the offline bundle (`vendor/kubo`) when the upgrade brought one, otherwise downloaded from
  dist.ipfs.tech or Kubo's GitHub release (directly, else through this server's Tor; through Tor
  only on a zero-clearnet server);
- kept only when its SHA-512 is the one this release names, and only when the binary inside reports
  v0.43.1;
- a running `ipfs` is restarted and must answer on its API as v0.43.1 and still be running a moment
  later. If it does not, the previous Kubo is put back and `ipfs` restarted on it, so release
  hosting is never left down;
- a newer Kubo you installed yourself is left alone.

You will see `IPFS (Kubo): updated v0.42.0 → v0.43.1 …`. Kubo 0.43.1 no longer sends the
`X-Ipfs-Path` header (it sends `Ipfs-Uri`); nothing in Morphit reads it. Its telemetry is off by
default now; Morphit already turned it off.

### Matrix alert bot

**Nothing to do.** Its database library, better-sqlite3, moves from 11.10.0 to 13.2.0. The new
version carries its native file inside its npm package, so it is no longer downloaded from GitHub:
it is checked against the SHA-256 this release names and loaded once before the bot starts. A
zero-clearnet server no longer needs the offline bundle for it (the Matrix crypto add-on is still
downloaded from GitHub, as before).

### Fast chat on a slow server

**Nothing to do.** A server measures how long each incoming fast-chat message holds its queue and
accepts only as many as it can still show inside six seconds; the rest go by chain, as every chat
message did before fast chat. That measurement now includes the time the rest of the server runs
between messages, and the bound keeps a margin of half again. On a slow or busy server,
`morphit-ops health` may show `intake queue held to N` with a smaller N than before. Messages
past it still arrive, by chain.

### Not in this release

- **BunkerWeb 1.6.18** is still a release candidate (rc3, 2026-11-05). HTTP/2 stays off until a
  stable BunkerWeb ships a fixed nginx.
- **i2pd 3.0.0**, offered by the i2pd repository on three servers, is still untested with Morphit.
- **The move to Node.js 26** itself comes in its own release, before Node 22's security support ends.

## For developers

### Kubo (`lib/kuboVersionHeal.ts`, new)

`KUBO_RUNTIME` names v0.43.1 and the SHA-512s of Kubo's own `.sha512` files for the linux-amd64 and
linux-arm64 tarballs (both downloaded and checked). It runs in the heal phase just before the IPFS
privacy heal, which then checks the settings against the new Kubo. The daemon's version is asked on
the API address it writes into the repo (`/var/lib/ipfs/.ipfs/api`), so it is the running daemon
that is checked, not the file on disk. The old binary is kept as `ipfs.morphit-prev` until the
outcome is settled, then removed.

The pin moved in all six places, and `ipfs-selfseed-smoke` now keeps them equal: `release.yml`,
`ops/ipfs/morphit-ipfs-setup.sh`, `group_vars/all.yml`, `roles/ipfs/defaults/main.yml`,
`scripts/build-offline-bundle.sh` and `KUBO_RUNTIME`.

Proven with the real binaries before the pin moved:

- `ipfs add` gives the same CIDs under v0.42.0 and v0.43.1: for a staged release folder with the
  release flags, and for the website build (2,753 files, 30 of them over one chunk) with the release
  flags and with Kubo's defaults. So CI's `ipfs_cid` and the seeded copies stay equal.
- A repo made and seeded by v0.42.0 with the hidden-only or the clearnet settings starts under
  v0.43.1 with `--migrate=false` (the Ansible unit) and `--migrate=true` (the setup script). It
  keeps the release pinned, serves it from the gateway, passes `morphit-ipfs-privacy.sh check-*`,
  and opens no outbound connection. The same holds for a fresh v0.43.1 repo.
- `kubo-no-phone-home-smoke` live run on v0.43.1: 20/20, including DHT seeding between two real
  nodes and no third-party lookups. Its model of Kubo's `init` values is now v0.43.1's (the
  telemetry key is no longer written by `init`).
- `ipfs stats dht` output is unchanged; `countDhtPeers` reads a real v0.43.1 table.
- The heal itself, end to end with the real binaries: a running v0.42.0 daemon on a hidden-only
  repo, the real v0.43.1 downloaded and checked, the daemon restarted and answering v0.43.1 on its
  API, the release still pinned and served. With a Kubo that will not start, v0.42.0 was put back
  and running again.

Tests: `kuboVersionHeal.test.ts` (new, 14, real `.tar.gz`). 10 mutations, each caught.

### better-sqlite3 13.2.0 (`scripts/fetch-matrix-bot-natives.mjs`, Ansible)

13.x is N-API and ships `prebuilds/linux-<cpu>.node` in its npm package (glibc 2.34+; every
supported base is Ubuntu 24.04). The natives script and the Ansible `morphit` role check that file
against `prebuiltSha256` / `morphit_sqlite_prebuilt_sha256`, remove a `build/` folder (better-sqlite3
loads `build/Debug` and `build/Release` before `prebuilds/`), and load it once (`new Database(':memory:')`).
The `matrix_bot` role's check, which looked for `build/Release/better_sqlite3.node` and would have
stopped every new install with the bot on, now loads it instead. Proven: npm replaces the whole
package folder, so the zero-clearnet update path (`npm install` over the previous `node_modules`)
leaves no 11.10.0 file behind. `npm-ignore-scripts-smoke` runs the real script on five fixtures (in
place, a `build/` copy, a changed prebuilt, one that does not load, a version without a pin); four
mutations caught, and the old script fails four of them. The Ansible tasks were run for real in
the same four cases.

The lockfile was refreshed with npm 11 (the old better-sqlite3's download chain is gone; it also
drops the stale `tailwindcss/node_modules/yaml` entry npm 11 kept removing, which made the audit
gate report a fix in range). It is stable under npm 10 and npm 11.

The web app imported `buffer` without declaring it: it came only with that download chain. Without
it the website build fails and BLT keys fall back to base64. It is now declared (`buffer` ^5.7.1,
the same 5.7.1 as before), so the shipped site is unchanged.

### Node.js 26 readiness

- `packages/hidden-transport/src/router.ts` `#refuse`: Node 26's `fetch` (undici 8) hands the
  dispatcher a handler with only the newer callbacks; the refusal called `onConnect`/`onError`,
  which that handler does not have, so the request never settled (no DNS, no socket, not even the
  abort signal). It now reports through `onResponseError(null, err)` when the handler has it, as
  undici itself does. `hidden-only-fail-closed-smoke` +3 with such a handler; the old router fails
  them on Node 22.
- `apps/web/vite.config.js`: test workers run with `--no-experimental-webstorage` (Node 26's own
  `localStorage` global otherwise shadows the test environment's).
- `apps/ops-cli/test/ogImage.test.ts` restores `process.env` key by key: since Node 26 a replaced
  `process.env` object no longer reaches child processes.

With these changes (and better-sqlite3 13.2.0 and `buffer`), the full suite on Node 22.23.5,
24.22.3 and 26.13.1 gave the same result as v1.24.8 on Node 22. The website built on Node 26 is the same as on Node 24 (all 454 pages and every
script and style file, apart from per-build ids and minified names).

### CI and the release build run with umask 022

The Forgejo runner moved to v12, which starts each job container with umask 000. On the first push
of this release, three smoke runners failed: every file their fixtures wrote was world-writable, and
Morphit's permission checks correctly refused them (shipped v1.24.8 fails the same way under umask
000). Worse, a release built that way would have carried world-writable files to the servers. The
published v1.24.8 tarball is clean, so no release has been built like that.

- Both workflows run every step through `sh -c 'umask 022 && exec sh -e "$0"' {0}`
  (`defaults.run.shell`). The runner splits that line and passes the step's script as `$0`, and
  `sh -e` is how a container job ran a step before.
- The step after every checkout fails when the umask is not 0022, and drops group and other write
  from the checked-out files (the checkout itself runs under the runner's umask).
- The release tarball and the offline bundle are packed with `tar --mode=go-w`, so no member is
  group- or world-writable whatever umask the build ran under.
- `run-smokes.sh` and `run-smokes-chunk.sh` set `umask 022` themselves.
- `ci-workflow-hardening-smoke` checks all four (7 mutations, each caught). The three failing runners
  pass through `run-smokes-chunk.sh` started from a `umask 000` shell.

### Fast-chat intake: the cost is the whole period, with headroom (`federationChatFast.ts`)

The second push of this release failed CI's `intake-queue-latency` test: on a slow runner the
intake admitted 500 messages, then drained them at 9.46 ms each, 4.7 s against the 4.6 s the queue
may take. The file is unchanged since v1.24.8; the runner was slower than before. Reproduced with
busy loops on the indexer's core: three of four runs failed on the old code.

- The per-message cost is sampled after the yield to the event loop, not before it. The next
  message waits for the whole period, and the yield is where the rest of the instance runs. Before,
  the estimate ran up to 27% under the period on a loaded core.
- `admissionDepthFor` divides the allowance by 1.5 times the cost (`COST_HEADROOM`). The estimate
  is a smoothed mean, so a full queue derived from the mean alone sat on the edge on every slow box.
  Over 22 loaded runs the queue drained at up to 1.46x the estimate. A fast box is still held only by
  the ceiling (500 at 5.75 ms is 4.3 s with the margin); a fresh instance admits 153 instead of 230.
- `federation-chat-fast-smoke` +1: with the event loop held for 60 ms each turn, the estimate must
  be the period the queue drained at. It fails when the sample is taken before the yield (61 ms
  against 125 ms). `intake-queue-latency` pins the headroom (a full queue still fits draining at
  1.4x the estimate); without it, or at 1.15, it fails. With both changes, 22 of 22 loaded runs
  pass.

### Also

- The outbound reference list in `group_vars/all.yml` names the hosts v1.24.8 added
  (`deb.nodesource.com`, `nodejs.org`, `deb.torproject.org`) and `github.com` for the Matrix crypto
  add-on, instead of the old better-sqlite3 build headers.
- `proxyConfigHeal.test.ts` reads the pinned tag from `FRONTEND_BASE` instead of naming it.
- Nine test files used a real account name as their sample user; they now use `sampletrader`.

### Docs

OPERATIONS.md (Kubo updated on upgrade; the Kubo pin; the Matrix bot's add-ons by hand; the fast-chat
intake bound). ADR 0052 (the intake bound).
