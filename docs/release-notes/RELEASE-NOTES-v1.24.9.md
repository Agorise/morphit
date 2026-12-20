# Morphit v1.24.9

**BunkerWeb 1.6.20 with HTTP/2 back on, Kubo (IPFS) 0.43.1, a newer frontend nginx, two signup
fixes, and Morphit ready for Node.js 26.**

- **BunkerWeb 1.5.10 → 1.6.20.** BunkerWeb 1.6.20 runs nginx 1.30.9, which fixes the two HTTP/2
  bugs that let a stranger run code on the server (CVE-2026-123633, CVE-2026-123007), so HTTP/2 is
  on again, after being off since v1.24.6. nginx 1.30.9 also fixes six bugs found in December
  (CVE-2026-137663, -141128, -141132, -141133, -141135, -141138); one of them, a crash on TLS 1.3
  connections, applies to Morphit's sites. New installs get 1.6.20. The upgrade moves an installed
  server: it keeps a full copy first, checks the site, `www`, certificate renewals, HTTP/2 and the
  privacy settings after the move, and puts the old BunkerWeb back by itself if any check fails.
- **Account names with a year** (`sws2009`, `bob1990`) were refused at signup as "reserved for
  legitimate-claim review". A rule meant to catch counter names from scripts (`user001`) read
  `sws2009` as `sws2` + `009`. Such names are accepted now, and a name the server would refuse no
  longer shows as available while it is typed.
- **Copying the 12 recovery words** copied the list's "1." … "12." numbers and a line break per word
  too, so a password manager got a numbered list. The new Copy button, and any selection copied by
  hand, gives the words alone, one space apart.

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

### BunkerWeb 1.6.20 (OPERATIONS.md §32, "BunkerWeb 1.6.20")

**Nothing to do.** On a server with Morphit's BunkerWeb 1.5.10 stack (or 1.6.19, where it was moved
by hand), the upgrade's background step (the web firewall checks it already runs after each
upgrade) moves BunkerWeb to 1.6.20:

- it downloads 1.6.20 first and uses it only when it is the exact image Morphit checked (by its
  digest); otherwise nothing changes and the next upgrade tries again;
- it keeps a full copy of BunkerWeb's data, compose file and settings file in
  `/var/backups/morphit/bunkerweb-<version>-<time>/` (the site stays up while it is made);
- from 1.5.10, it removes the "Pro preview" plugins BunkerWeb 1.5 downloaded without a licence,
  which do nothing;
- it restarts BunkerWeb on 1.6.20. **The site is unreachable until the new BunkerWeb has loaded its
  settings**;
- it checks that the site and `www` answer as before, that Let's Encrypt's check file is still
  served (certificate renewals), that browsers get HTTP/2, that BunkerWeb runs with Morphit's privacy
  settings and that it downloads nothing. If any check fails, everything is put back from the copy
  and the old BunkerWeb serves the site again (on 1.5.10 with HTTP/2 off, as before); it is not
  tried again until the next release.

You will see `BunkerWeb 1.6.20: BunkerWeb now runs 1.6.20 (was 1.5.10) with nginx 1.30.9 …` in
`/var/log/morphit/web-heal.log` and the upgrade summary. To go back later:
`sudo morphit-ops bunkerweb restore` (it puts back the newest copy; the upgrade then leaves
BunkerWeb on that version until `/var/lib/morphit-ops/bunkerweb-hold` is removed).

What changes in BunkerWeb from 1.5.10: its scheduler holds the settings and reaches BunkerWeb by
name, so it no longer mounts the Docker socket; `HTTP3=no` (only TCP 443 is published); and a
location of Morphit's serves Let's Encrypt's check file, which BunkerWeb 1.6 serves only for its own
ACME client. From 1.6.19 only the image tags change. A stack that is not Morphit's layout (another
version, not started by Docker Compose, several compose files) is left as it is, and the upgrade
says why.

### Signup: names with a year, and copying the recovery words

**Nothing to do.** Both fixes arrive with the release:

- the relay's high-value name rule (OPERATIONS.md §18, Layer 7) no longer refuses a short name
  followed by a dashless year (`sws2009`, `bob1990`), as its own rules always said it should; and
  the name check the signup page runs while the user types applies the same rule with your relay's
  settings (`MORPHIT_RELAY_HIGHVALUE_NAME_POLICY`, `…_SHORT_NAME_THRESHOLD`), so a name the claim
  would refuse is shown as not available instead of "available";
- onboarding and Backup keys show the 12 words with a Copy button that copies them alone, one
  space apart; the list numbers cannot be selected, and a selection copied by hand is copied the
  same way.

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

### "Automatic security updates have stopped working" on the 1st of the month

**Nothing to do.** On 2026-12-01 a server whose automatic updates were all succeeding sent this
WARN, saying its last successful run was "never". Ubuntu moves the unattended-upgrades log aside on
the night of the 1st of each month, hours before that day's automatic run, and the check read only
the current log. It now also reads the log from before the move. A server whose automatic runs
started less than 2 days ago (a new install, or automatic updates just turned on) is not reported
as stalled either. The alert also no longer says the same sentence twice.

### Not in this release

- **i2pd 3.0.0**, offered by the i2pd repository on three servers, is still untested with Morphit.
- **The move to Node.js 26** itself comes in its own release, before Node 22's security support ends.

## For developers

### BunkerWeb 1.6.20 (`lib/bunkerweb16Heal.ts`, new)

Read from the v1.5.10, v1.6.19 and v1.6.20 sources, and run: the real 1.5.10, 1.6.19 and 1.6.20
schedulers (their image entrypoints, every job, the generator, the push to the instance) outside
Docker, in network namespaces that record every attempt (`bunkerweb-egress/scheduler-run.sh`, which
replaces `run.sh`). What 1.6 changes for Morphit:

- the scheduler finds its instance by `BUNKERWEB_INSTANCES`, not the Docker socket;
- it migrates the database itself on start (alembic; 1.5.10 → 1.6.20 in one go);
- `/.well-known/acme-challenge/` is served only when `AUTO_LETS_ENCRYPT=yes`, and its whitelist
  (which let the check pass BunkerWeb's other checks in 1.5) too. Morphit's certbot hook writes into
  that folder, so renewals would have failed within 90 days. `CUSTOM_CONF_SERVER_HTTP_morphit_acme`
  serves `^/\.well-known/acme-challenge/[A-Za-z0-9_-]+$` from it with `access_by_lua_block { return }`
  (1.5's exemption). 1.6's ssl plugin already skips the http→https redirect for that path;
- `HTTP3` defaults to yes; `HTTP3=no`;
- the four jobs that phone home whatever the settings are still there; `ops/bunkerweb/scheduler/1.6/`
  holds the 1.6 lists (1.6's own, without them; `mmdb-local.py` runs 1.6's `update_runtime_mmdb`
  with its download replaced by "not available");
- Pro preview plugins in the database would be regenerated and run: removed first with 1.5.10's own
  `update_external_plugins([], _type="pro")` (morphit.io has six).

1.6.20 against 1.6.19: nginx 1.30.9 and SQLite 3.54.1 in the images, and a database step that
records the version and clears `last_pro_check` (BunkerWeb checks its Pro plugins again). Its job
lists, plugin and setting files and Python requirements are 1.6.19's byte for byte, so Morphit's
1.6 lists and settings serve both. Privacy defaults are the same in all three; every Morphit value
passes 1.6's setting checks.

The heal (first step of the background web heals; skipped with a note when the run has under 20
minutes left) moves 1.5.10 or 1.6.19 (`BW_FROM`): pull → the images' RepoDigests must hold the
digests Docker Hub served vigilante for the tag (`IMAGE_DIGESTS`; compose files keep naming the tag,
as for 1.5.10, so an offline install from a bundle still finds the loaded images) → copy
(scheduler stopped; `tar` of the volume with the old scheduler image), named for its version →
Pro plugins (from 1.5.10) → `planCompose16` / `planEnv16` (pure, idempotent; from 1.6.19 only the
image tags change) → `compose up -d --no-deps` of the scheduler and instance → wait for
`Successfully reloaded bunkerweb` (the 1.6 scheduler also sends `/reload?test=yes` for the old
configuration right after it starts, which is not a load) → probe from this server (the site,
`www` and the check file following redirects as Let's Encrypt does, TLS ALPN for h2, `nginx -v`,
`variables.env`, the job lists, the rule count) against the same probes before the move →
otherwise `restoreFromCopy`, and `/var/lib/morphit-ops/bunkerweb-16-tried` keeps the same release
from trying again. `morphit-ops bunkerweb restore` runs the same restore from the newest copy (by
the time in its name, whatever version it holds; a copy whose layout names another version is
refused) and writes a hold file the heal respects.

Also: the jobs heal knows the 1.6 lists (for 1.6.19 and 1.6.20) and their log format (`Executing
job '<job>' from plugin '<plugin>'...`, quoted) and every end of the first job run; the scheduler
verdict counts `Successfully reloaded bunkerweb` (1.5.10 and 1.6) and 1.5's plain `/reload` line,
not 1.6's early test reload; the WAF heal keeps HTTP/2 off only where BunkerWeb's nginx is older
than 1.30.7, and on 1.6 keeps `HTTP3=no` and the check-file location (Fix H). Fresh installs:
1.6.20 images, no socket or docker group (the role no longer resolves the docker gid; the installer
no longer writes `DOCKER_GID`), no `/data` on the instance, `HTTP2=yes`, `HTTP3=no`,
`BUNKERWEB_INSTANCES=bunkerweb`.

Proof:

- `bunkerweb16-migration-smoke` (new, 25), live with the real schedulers in this release's battery:
  1.5.10 on v1.24.8's files, a Pro plugin added and taken out by the heal's script, then 1.6.20 on
  the same data with the heal's settings: database moved, every job run, config loaded, no host
  tried, privacy settings, HTTP/2 on, HTTP/3 off, the check-file location, the www rule and the API
  exception once, a clean second start. And from 1.6.19 as the owner's trial left vigilante: 1.6.20
  on its data moved the database and loaded its config with nothing tried outside (its Pro re-check
  included), no Pro plugin, a clean second start. Mutations caught: no check-file setting; the 1.5
  job lists on 1.6; 1.6.20 without Morphit's lists (it then reached assets.bunkerity.com,
  api.github.com and db-ip.com).
- `bunkerweb-no-phone-home-smoke` runs 1.6.20 live (60) and refuses a checkout of another version.
- `bunkerweb16Heal.test.ts` (new, 55): the plans on v1.24.8's rendered files and on vigilante's
  1.6.19 files (byte for byte what the owner's trial script wrote, with the new tag), and the heal on
  a fake server from 1.5.10 and from 1.6.19, every failure put back, the restore choosing the newest
  copy by time. 29 mutations caught. The real runtime ran against a stand-in stack (Docker Compose,
  images standing in for BunkerWeb 1.5.10, 1.6.19 and 1.6.20): 1.5.10 → 1.6.20, 1.6.19 → 1.6.20,
  `restore` back to each, the hold.
- An owner-run trial script moved vigilante.trading from 1.5.10 to 1.6.19 on 2026-12-08: the
  database moved, the settings loaded, and every check passed (the site, www, the check file for
  both, HTTP/2, nginx 1.30.8, the privacy settings, the job lists, the API exception once). Its
  first try had put 1.5.10 back by itself over one miss, the www check file, which the probe had not
  followed through Morphit's www redirect (Let's Encrypt does); the probe follows redirects now.
  After the move, `certbot renew --dry-run` there passed for the domain and www (Let's Encrypt's
  staging server, through BunkerWeb 1.6.19 and Morphit's check-file location).
- A second owner-run trial script moved vigilante.trading from 1.6.19 to 1.6.20 on 2026-12-20,
  changing only the three image tags: the database moved, the settings loaded, and every check
  passed (the site, www, the check file for both, HTTP/2, nginx 1.30.9, the privacy settings, the
  job lists, the API exception once, no Pro plugin). `certbot renew --dry-run` there then passed for
  the domain and www. The images Docker Hub served it are the digests the heal checks
  (`IMAGE_DIGESTS`).
- `bunkerweb-http2-heal-smoke` +7 (1.6.19 and 1.6.20), `bunkerwebJobsHeal.test.ts` +4,
  `bunkerwebScheduler.test.ts` +1, each with its mutations caught.

### Signup names and the recovery-word copy

- `policy/highValueName.ts`: `NUMERIC_SUFFIX_RE` is `/^[a-z][a-z0-9-]{0,3}-?(?<![0-9])[0-9]{3}$/`.
  The lookbehind makes "exactly 3 digits" the trailing run, as the rule's comment and tests always
  said; without it the prefix class took a digit, so `sws2009` matched as `sws2` + `009` (refused on
  morphit.io, 2026-12-19). `availability.ts` applies the same Layer 7 policy (main.ts passes the
  relay's policy and threshold) after the chain read, so a registered name still reads as taken;
  `name_high_value` has page text in every locale. Tests: the name cases, the availability route
  under each policy, every reason it can return has text in all ten locales;
  `squatter-defense-smoke` 22 (three dashless-year names, and the call site that hands the policy
  to the route). Each seen failing on the old code.
- `SeedWordList.svelte` (new) shows the words in onboarding and Backup keys: a Copy button
  (`CopyButton`, `seedPhraseText`: the words, one space apart), unselectable numbers, and a copy
  handler that copies the selected words (by `Range.intersectsNode` on the word elements) one
  space apart when the selection lies inside the list. Tests (jsdom): the button, a whole and a
  partial hand selection, a selection reaching outside left to the browser, both pages render it
  and no other component lists the words with numbers. Five mutations caught.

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

### CI: one smoke pulse per job

On the third push of this release, the first smoke pulse passed (43,831 scenarios, none failed) and
the second was stopped by the job's 90-minute ceiling 44 minutes in: a pulse now takes 44 minutes
on the CI runner (38 on 2026-11-03, 32 on 2026-10-17), so two do not fit one job.

- `ci.yml` runs each pulse in its own job: `smokes` (pulse 1), `smokes-pulse-2` and
  `smokes-pulse-3`, each after the one before, so no two share the runner.
- `release.yml` ran one pulse and then built and published in the same job, under 60 minutes: at 44
  minutes a pulse, that job would have run out of time at the tag. The pulse now runs in its own job
  (`release-smokes`, 90 minutes), and the job that publishes the release starts only after it
  passed. That job uses no signing secret or token.
- `ci-workflow-hardening-smoke` +3: every job that runs `run-smokes.sh` runs it once, `ci.yml` keeps
  three pulses chained one after another, and the release pulse runs in its own job that the
  publishing job needs. 7 mutations, each caught (a loop of two pulses, the suite twice in one
  step, an unchained or a missing pulse job, the publishing job without `needs`, the old
  `release.yml`, a loop in the release pulse).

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

### apt monitor: across the monthly log rotation (`ops/scripts/morphit-apt-monitor.sh`)

Ubuntu's `/etc/logrotate.d/unattended-upgrades` rotates the log monthly, compressed, with no new file
until the next run writes one. `logrotate.timer` fires at midnight, the automatic run at 06:00 plus up
to an hour, and this monitor at 05:00 UTC plus up to two hours. So on the 1st it could find no log at
all and report `automatic_updates_stalled` with "never" (it did on 2026-12-01). It now reads
`unattended-upgrades.log.1.gz` (or `.1`) and then the current log, and takes the newest successful
run. With none, it reports a stall only when the logs it read start at least 2 days back, or, with
no log at all, when the newest of the automatic-updates settings files (`52morphit-automatic-updates`,
`20auto-upgrades`) is that old. The hint now only says how to look; the alert text says when.

`apt-monitor-exec-smoke` +9 (20): the Dec 1 case (only `.1.gz`, yesterday's run successful), `.1`
without compression, a success in both logs (the newest counts), the last success 5 days before
the rotation, a month of failed runs, runs that started 1 day ago, no log with the settings 1 hour or
3 days old, no log and no settings file. The shipped script fails 9 checks (3 of them only on the
wording, "in its logs"); 7 mutations caught
(each rotated file dropped, the order reversed, either start date dropped, the 2-day wait on it
dropped, the repeated sentence). The monitor runs from `/opt/morphit/ops/scripts/`, so the upgrade
brings it to every server.

### rpc-reply-bomb-smoke checks each limit against the service that reads at it

Its four 40 MiB scenarios (the worst replies the guard still accepts at the 10,000-entry history
budget, read twice at once) were held to the relay's 512M and failed about one run in four here,
on v1.24.8 as well (peaks 410-530 MiB): a release battery stopped on one. The relay never asks for
such a page. Its history walk (`settleTransfer`) asks for 1,000 entries, a reply budget of 8 MiB,
from at most 3 nodes at once; only the indexer (MemoryMax 1536M) reads 10,000-entry pages. Nothing
in the relay or the guard changes; the smoke now checks, with each MemoryMax read from the shipped
unit:

- the relay's real history walk, against a node that records it, asks for pages whose reply budget
  is the 8 MiB base cap;
- the four bombs at that budget, three at once, stay under the relay's 512M (peaks up to 320 MiB);
- the four bombs at the 10,000-entry budget, two at once, stay under half the indexer's 1536M
  (peaks up to 492 MiB; the other half is its own working set, 278 MiB idle).

8 runs, 8 passed. 5 mutations caught: the relay asking for 10,000-entry pages, either MemoryMax
lowered, the per-entry history budget doubled, the base cap raised to 32 MiB.

### Also

- **filelock 4.0.9 → 4.3.3** in `.forgejo/ansible-lint-requirements.txt` (CI's ansible-lint only;
  nothing on a server runs it). Releases before 4.3.0 have 30 published lock races (5 moderate,
  most of them between local users or on Windows). Only that entry changed, with the SHA-256s
  PyPI lists for 4.3.3. It is standard library only (its one `socket` call is `gethostname`), and
  ansible-lint asks for `filelock>=3.8.2`. Installed with `--require-hashes` on Python 3.11, as CI
  does, `ansible-lint --offline --strict` passes on the playbook (70 files) and so does
  `ansible-lint-smoke`.
- **cross-spawn 7.0.6 → 7.1.2** (lockfile only; used by the MCP server's SDK and by ESLint).
  GHSA-ghv9-86vm-4v8m (critical, published 2026-12-01) is a command injection when it runs batch
  files on Windows; no Morphit server runs Windows, but the audit gate stops a push on a critical
  advisory with an in-range fix. Checked before taking it: the same publisher and dependencies as
  7.0.6, no install scripts, and the code diff changes only the Windows escaping. One lockfile entry
  changed; the lockfile is stable under npm 10 and npm 11.
- **DOMPurify 3.4.17 → 3.5.1** (the root override is now `^3.5.1`). GHSA-hrxw-jjj6-2g2j (high) and
  GHSA-qm7q-q8h9-jg8q (moderate) are `SAFE_FOR_TEMPLATES` bypasses. DOMPurify comes only with
  jsPDF, and the chat PDF export never uses jsPDF's HTML path, so Morphit never runs it; it is taken
  because the fix is in range. Same publisher and dependency, no install scripts.
- **minimatch 11.0.9 → 11.0.12** (lockfile only; used by the TypeScript ESLint parser, never
  shipped). GHSA-3924-r96c-gp9w (low) is a cache-key bypass in its shared matcher cache. Same
  publisher and dependencies, no install scripts. Only these two lockfile entries changed.
- **semver 7.8.0 → 7.8.6 and qs 6.16.1 → 6.16.3 / 6.5.5 → 6.5.6** (lockfile only).
  GHSA-rfgr-cjwv-66j6 (semver, moderate) is a slow regular expression in its range parser; the qs
  releases are in-range updates the audit gate asks for (the 6.5 copy is the Matrix alert bot's
  `request`, whose two accepted qs advisories stay listed). Same publishers and dependencies, no
  install scripts; only these three lockfile entries changed.
- **Vite's dev server listens on this machine only.** GHSA-p4f5-76q4-ffq7 (critical) lets anyone
  who can reach a Vite dev server run code. No server runs it (they serve the built website), and
  neither CI, the release build nor any smoke starts it; but apps/web's `dev` and `preview` scripts
  passed `--host`, which opens it to the network. They no longer do (`npm run dev -- --host` still
  does, on purpose). The fix is Vite 6.4.6, a major version tied to SvelteKit's and Vitest's; the
  advisory is accepted in `scripts/audit-allowlist.json` until that upgrade.

- The outbound reference list in `group_vars/all.yml` names the hosts v1.24.8 added
  (`deb.nodesource.com`, `nodejs.org`, `deb.torproject.org`) and `github.com` for the Matrix crypto
  add-on, instead of the old better-sqlite3 build headers.
- `proxyConfigHeal.test.ts` reads the pinned tag from `FRONTEND_BASE` instead of naming it.
- Nine test files used a real account name as their sample user; they now use `sampletrader`.

### Docs

OPERATIONS.md (BunkerWeb 1.6.20: the move from 1.5.10 or 1.6.19, the Let's Encrypt location, going
back; HTTP/2; the high-value name rule and the availability check; the
Docker snippet with the scheduler; Kubo updated on upgrade; the Kubo pin; the Matrix bot's add-ons by
hand; the fast-chat intake bound). SECURITY.md (HTTP/2). ops/bunkerweb/README.md. ADR 0052 (the
intake bound).
