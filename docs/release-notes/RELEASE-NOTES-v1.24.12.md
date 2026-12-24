# Morphit v1.24.12

**Operators: install this release before 5 January 2027, 00:00 UTC.** It adds a consensus rule
that starts at that time (by block time): a BLURT transfer between two traders can prove their
trade. An instance still on an older release would refuse partner names and reviews that every
other instance accepts. There is nothing else to do: the indexer records the transfers the rule
needs as it applies each block (migration v78) and reads nothing older back from the chain. If
an instance does apply blocks from that time with an older release (a late upgrade, a rollback,
an older snapshot), v1.24.12 notices at start, stops before applying anything more, and its log
(`trade_evidence_gap`) says how to go on.

**Five gold stars everywhere, a trade proven by its BLURT transfer, offline notices on SimpleX
and on Blurt, and an explorer that finds a block by its date.**

- **A BLURT transfer proves a trade.** On 2026-12-22 a buyer's five-star review of a quick trade
  was refused: the two had exchanged four chat messages, short of the rule (at least 2 messages
  each way, 15 minutes or more apart), although the BLURT had moved between them on the chain.
  From 5 January 2027, when the two talked about the order in the chat but not enough for that
  rule, at least 50 BLURT sent between them in one transfer, either way, after the order was
  posted, proves the trade: the owner can name the other as trade partner when he completes
  the order, and each can review the other. A pair flagged for trading in a closed circle is
  still refused, and the review weights (closed-circle and new-account factors) still apply.
  Such a review carries a **BLURT transfer** badge on the profile, in place of "Verified chat".
- **A review that did not count says why.** Under the review in the chat and on the profile
  ("Reviews given"), in plain words: the chat does not yet show that you two traded (and what
  would), the order is not yet a trade between you two, or you already reviewed this trade and
  the first review counts. The chat asks again by itself, and when a review would count now, the
  card comes back with your stars and words filled in, under a box that says "please send it
  again" (it was a small grey line, easy to read past).
- **Five gold stars, the same everywhere.** A trader's reputation is now five small gold stars,
  the last one filled to the exact score (4.62 fills four and most of the fifth), then the score,
  the number of reviews and the number of trades, on one line that stays compact on a phone. The
  same line is on order cards, the order page, the chat header, under the name on a profile, on
  both of a profile's review lists and in the review form; the score pop-up shows the stars too.
  Point at "(23)" or "41 trades" (tap, on a phone) for a short explanation of what the number
  means. A profile's review lists now show each reviewer's score and trades exactly as their
  order cards do (they showed the raw average, so one trader could read two different numbers).
- **No green stars.** Every star on the site is gold: the inbox, the chat's "trade complete"
  lines, the review form, the profile's stars and bars, and "You rated them ★★★★☆". The green
  🌱 new-trader badge stays as it is.
- **The amount asked, big on the address card.** When the seller shares where to pay him, the
  amount he asked is now shown in large type above the address ("Send exactly this amount").
  It was a small faded figure in the card's header, and on 2026-12-22 a buyer paid an amount of
  his own instead. The "I sent it" form starts with the amount asked; while it does, it now says
  so, and asks you to change it to what you sent if you sent another amount.
- **A reused payment address is a suggestion, not a block.** Sharing an address you shared
  before now shows a note suggesting a fresh one (a payment to a reused address is harder to
  tell apart from an earlier one), and lets you share it. The chat still marks a payment made
  before the address was shared in that chat, and one already cited for another order.
- **Offline notifications reach you when you are away.** A notice is skipped while you are on
  the site, so you are not told about a message you can see arrive. "On the site" counted any
  open tab, even one in the background, so a tab left open kept every notice from going out.
  Now only a tab you are looking at counts: three minutes after you switch away, notices can go
  out again.
- **Offline notices on SimpleX.** *Settings → Offline Notifications* now offers SimpleX Chat on
  every site, beside Matrix, Session and XMPP. SimpleX has no user names: the card shows the
  site's SimpleX address (a link, a QR code to scan with your phone, and a copy button) and a
  code; connect to it in SimpleX Chat and send it the code. Notes come end-to-end encrypted, from
  the site's own SimpleX bot.
- **Offline notices on your Blurt account.** If you spend time on blurt.blog, your notes can go
  to your Blurt account too: a tiny transfer (0.001 BLURT, paid by the site) with the note as its
  memo, shown in your Blurt wallet and notifications. It is a checkbox, ticked by default once one
  of your other apps is on; untick it to stop, or turn it on alone. Blurt is public: anyone can
  see that the site sent your account a note, and when — never who wrote to you or what.
- **The 🌱 beside your name on your profile.** A trader with fewer than four trades shows the
  seedling beside his name on his profile page too, as on his order cards, until it goes by itself.
- **The explorer finds a block by its date and time.** Type a date and time (UTC) in the
  explorer's search, `2026-12-22 10:00`, and it opens the first block made then. It finds it in a
  handful of reads from the chain head, by the method @khrom described on blurt.blog (with
  @drakernoise's refinement): Blurt makes a block every 3 seconds, so the time left says how far
  to jump.
- **BLURT's price and the network fees, under the explorer's search.** Two cards: BLURT in USD,
  BTC and XMR, and the fees every transaction pays (the flat fee per operation and the fee per
  kilobyte, as the chain sets them). Both are taken every 4 hours, and say when they were taken
  and when the next will be.
- **PayJoin v2.** Bitcoin's PayJoin has a newer version (BIP 77, "v2") that needs no server of
  your own: the two wallets meet through a relay mailbox and need not be online at once. The
  share form now takes your wallet's whole payment link (`bitcoin:…?pj=…`) or its PayJoin URL, of
  either version, checks it is for the address you share, and builds the buyer's link the way v2
  wallets expect.
- **The order cards lose a line.** "New account, large order: trade a small part first" is no
  longer shown on order cards. The size limit for new accounts is unchanged: the posting and
  editing forms still explain it and refuse a larger order.
- **FAQ.** "How does Morphit stop fake reviews?", "Can someone use fake accounts to give
  themselves a good reputation?", "How do I build a high reputation score on Morphit?" and "How
  do I leave feedback after a trade?" describe the BLURT-transfer proof; "What is the "Verified
  chat" badge on a review?" names the new badge. All in 10 languages.

## For operators

**Install before 5 January 2027, 00:00 UTC** (see the top). Migration v78 adds the
`trade_transfers` table, the `indexer_state.trade_evidence_through_block` marker and
`feedback.proven_by_transfer`; v79 lets the offline-notice table hold the two new apps. Both are
quick. Nothing to configure.

**SimpleX notes need nothing from you.** The upgrade installs SimpleX's own program
(`simplex-chat` v7.1.10, its SHA-256 checked; about 90 MB, from the offline bundle when the
upgrade brought one, else from SimpleX's GitHub release, through Tor if the direct download fails,
or only through Tor on a zero-clearnet site) as the service `morphit-simplex`, waits for it to
answer, and only then has the relay offer SimpleX. It listens on `127.0.0.1` only and reaches
SimpleX's servers through your Tor. If it does not answer, it is stopped, SimpleX is not offered,
and the next upgrade tries again; nothing else is affected. `sudo morphit-ops offline-notify` has
a small SimpleX entry, like Session's: *Set up SimpleX* (does it now and shows the bot's address),
then *Change SimpleX*: keep it, make a new SimpleX bot (a new address; users link again), or turn
it off. docs/OPERATIONS.md §54.5.

**Blurt notes are paid by your relay's account**: 0.001 BLURT plus the network fee each, at most
200 a day for all users together (`MORPHIT_NOTIFY_BLURT_DAILY_MAX`); keep the account funded.
Off: `MORPHIT_NOTIFY_BLURT=off`. docs/OPERATIONS.md §54.6.
`sudo morphit-ops offline-notify status` shows both.

If an indexer an older release ran past the activation time starts on v1.24.12, it stops with
`trade_evidence_gap`. Two ways on: `sudo morphit-ops fast-sync`, from a snapshot made by
v1.24.12 or later (fast-sync shows which version made it before it changes anything), or the
reset (docs/OPERATIONS.md §46), which replays the chain with this version.

**A read-only check: `morphit-reputation-check-v2.sh`** (it changes nothing, and prints no
account names and no addresses). On the server, `sudo bash morphit-reputation-check-v2.sh`. Over
v1: the trust pass's "Last worked out" (which moved only when a weight changed) is now "Last run"
and "A review's weight last changed"; a new section counts the BLURT transfers recorded, the
reviews they admitted, and whether the record is in step with the blocks applied.

**The release broadcast says "Block 5 can start".** For v1.24.11 the history wait never said it:
one node reported its head at block 1 (not synced, so it could never list the release) and held
the go-ahead for good. Nodes far behind the chain are now left out of the wait and named on a
line of their own; the go-ahead comes when every clearnet node and a majority of all list it.

## For developers

### Consensus v4: a BLURT transfer proves a trade (`apps/indexer/src/`)

- `indexer/consensusActivation.ts`: `CONSENSUS_V4_ACTIVATION_TIME = '2027-01-05T00:00:00Z'`,
  `consensusV4Active(blockTime)`.
- Migration v78: `trade_transfers` (PK `block_num, trx_in_block, op_in_trx`; `sender`,
  `recipient`, `block_time`, `trx_id`, `amount_blurt`; `sender <> recipient`; index on
  `(sender, recipient, block_time)`), `indexer_state.trade_evidence_through_block`,
  `feedback.proven_by_transfer`. Snapshots: local state; `snapshotChainCheck` samples
  `trade_transfers` rows against their blocks (a mismatched amount, sender, recipient, place or
  time quarantines the snapshot).
- `indexer/tradeTransfers.ts` (new): records every transfer of at least
  `TRADE_PROOF_MIN_TRANSFER_BLURT` (50, the waiver minimum) between two accounts either of which
  holds an order posted by then, in blocks stamped at or after the activation time; a pass before
  and after each block's ops in the dispatcher.
- `indexer/chatGates.ts`: `transferProvesTradeSql(a, b, permlink, asOf)` (the order is held by
  one of them; a transfer between them, either way, stamped at or after the order was posted,
  the activation time, and no later than `asOf`; a chat message between them tagged with the
  order), `hasProvenCounterparty` (the chat rule OR that), and `transferProvesCounterparty`
  (also not flagged for reciprocity). Used by `handlers/orderComplete.ts`, `handlers/feedback.ts`
  (sets `proven_by_transfer`), `headTailer.ts`, `api/feedbackStatus.ts` and
  `api/orderCounterparties.ts`.
- `indexer/tradeEvidenceGuard.ts` (new): `TradeEvidenceGapError`; the marker follows
  `last_applied_block` (poller `markApplied`), and a node whose blocks past the activation time
  were applied without recording stops at start. The same shape as the v1.21.17 and v1.23.5
  guards.
- `api/feedbackStatus.ts`: a review refused with `no_verified_counterparty` now gets
  `resend_from` once the pair has the conversation or the transfer.
- Tests: `trade-transfer-proof` integration (13), `trade-evidence-guard` integration,
  `transferProof.test.ts` (8), `snapshotChainCheckTrade.test.ts` (9); `schema-migration-coverage`
  pins v78. Each seen failing on a broken copy.

### Reviews (`apps/web/src/lib/`)

- `feedback/sentReviews.ts`: `TRADE_TRANSFER_PROOF_FROM` (kept equal to the indexer's by
  `consensus-activation-web-parity-smoke`), `refusalWhy()` (conversation / order / duplicate /
  other) and `NOT_COUNTED_TEXT`; the watcher asks again about conversation and order refusals.
  `ConversationView` and the profile show the reason; the profile shows the **BLURT transfer**
  badge.
- API: `proven_by_transfer` on feedback rows; `resend_from` for `no_verified_counterparty`; see
  docs/API.md.

### The reputation line

- `RatingChip.svelte` (rewritten): `PartialStars` (gold, filled to the score) and the score in a
  button that opens `TrustScoreModal`, then "(reviews)" as a tooltip (`reputation.reviews_tip`).
  `TradeRepCluster.svelte`: the trade count as a tooltip (`reputation.trades_tip`). `Tooltip`
  hands a custom trigger its `toggle`, so a tap pins it on a phone. The pill and its v1.5.5
  hollow star below 3 reviews are gone.
- The line through `TradeRepCluster` on every surface: `OrderPosterIdentity` (cards, order
  page), `ConversationView` (chat header), the profile (under the name; both review lists, with
  the 🌱 badge), `LeaveFeedbackForm`. `TrustScoreModal` shows the stars.
- Indexer: `api/accountReputation.ts` (new) gives the review lists' `reviewer_reputation` and
  `subject_reputation` the order card's numbers (`reputation_score`, `trade_count`,
  `is_new_trader`) through the orderbook's own joins and score function, in one query.
- Every star gold (`amber-400`): the inbox, the chat's trade-done lines, the review form's
  picker, the profile's headline, review stars and histogram, `TrustMarker` (the stars split out
  of the translated sentence at a marker, so each language keeps its word order).
- i18n: `reputation.stars_aria`, `reputation.reviews_tip`, `reputation.trades_tip` (10
  languages); `orderbook.order.rating_aria` and `rating_tooltip` removed (the aria label called
  the review count "completed trades").
- Guards: `reputation-line-smoke` (new: one component draws the line; every surface uses it; the
  parts; no star drawn green anywhere, failing 8 ways on the v1.24.11 tree),
  `TradeRepCluster.test.ts` (12), `review-row-reputation` integration (3), `TrustMarker.test.ts`
  updated; `order-card-smoke` now fails when its second section fails (it printed ✗ and still
  ended "all passed").

### Chat payments and notices

- `ChatMessage.svelte`: the asked amount above the address (`chat.address.ask_label`).
  `FundsSentModal.svelte`: `chat.funds_sent.amount_is_ask` while the field holds the ask.
  `AddressShareModal.svelte`: `reuseBlocked` → `reuseUnchecked` (waits only for the local reuse
  check); `chat.address.reuse_suggest_body` replaces `reuse_blocked_body`.
- `notifications/offlineNotify.ts`: the presence heartbeat only while the page is showing
  (`visibilitychange` beats at once on return).
- Tests: `FundsSentModal.amountAsk.test.ts` (3), `chatMessageEcx.test.ts` (+2),
  `AddressShareModal.account.test.ts` and `address-share-modal-ux-smoke` re-aimed,
  `offlineNotify.test.ts` (+1). Each seen failing on a broken copy.

### Offline notices: SimpleX and Blurt (`apps/relay/src/notify/`)

- Channels `simplex` and `blurt` (`addresses.ts`; migration v79 widens
  `offline_notify_channels.channel`). `config.ts`: `MORPHIT_NOTIFY_SIMPLEX_PORT` (needs Tor),
  `MORPHIT_NOTIFY_BLURT` / `MORPHIT_NOTIFY_BLURT_DAILY_MAX` (default 200), `BlurtNoteSender`;
  the order in the card: Matrix, Session, SimpleX, XMPP, Telegram, email, Blurt.
- `channels/simplex.ts` (new): the bot API of SimpleX's CLI over its localhost WebSocket
  (Node's own `WebSocket`; `{corrId, cmd}` → `{corrId, resp}`): `/user`, `/_show_address` or
  `/_address`, `/_address_settings` (auto-accept), `/_send @<contact> json …`, and the
  `newChatItems` event for codes. Commands checked against SimpleX v7.1.10's `bots/api`.
- `channels/blurt.ts` (new): a 0.001 BLURT transfer from the relay's account with the note as
  memo (`main.ts` signs it, never while `ActiveKeyGuard.signingRefused()` or the kill switch),
  the daily cap counted before sending.
- Store: Telegram's link-by-code generalised (`beginBotLink`, `botCodeWaiting`, `linkBotChat`;
  Telegram's own keep their keys). Blurt: `setBlurt`; on by default once another channel is on
  (`verifiedChannels`); off kept as a row with no address that the clean-up never expires and
  that alone keeps no queue or links. The API's status shows the default only where the site
  offers Blurt; "set blurt" turns it on, "remove blurt" off; cancel keeps "off".
- Worker: SimpleX codes heard on the bot's events (the Telegram rules: only a match answered, five
  wrong codes from a contact and it is ignored for a day).
- `adminCli.ts`: status reports SimpleX's port and Blurt's sender and cap; `check simplex` asks the
  bot for its address; no test note to either.
- Web: `OfflineNotificationsCard.svelte` — SimpleX (code, link, QR as an image, copy) and the
  Blurt checkbox (shows what the relay says after every change, also a failed one);
  `offlineNotify.ts` `startBotLink`, `setBlurtNotes`, `isSimplexAddress` (only SimpleX's link
  forms are linked to). i18n: 12 keys and the FAQ entry, 10 languages.
- Ops: `lib/simplexBotHeal.ts` (new; the after-restart unit, after the Kubo update; a fresh
  install's end) with `ops/systemd/morphit-simplex.service` (new); `build-offline-bundle.sh`
  carries `vendor/simplex/`; `offline-notify` lists SimpleX and Blurt in its status and has the
  SimpleX entry (`setupSimplex`; `setSimplexWanted`, `forgetSimplexProfile`).
- Tests: `offlineNotifySimplexBlurt.test.ts` (21, with a stand-in socket and with Node's own WebSocket), the endpoint tests
  (+5), `offline-notify-store-smoke` (+7, Postgres), the card (+7), the signature parity test
  (+3 requests), `simplexBotHeal.test.ts` (20, with a real WebSocket handshake),
  `offlineNotifyAutoChannels.test.ts` (3), `offlineNotifySimplexWizard.test.ts` (7),
  `afterRestartBound` counts every step. Each seen failing
  on a broken copy.

### Explorer: a block by its date, price and fee cards

- `apps/indexer/src/blurt/blockAtTime.ts` (new): from the head, by block headers only; the
  bounds `A ≥ b − ⌊(t_b − T)/3⌋` (when `t_b ≥ T`) and `A ≤ b + ⌈(T − t_b)/3⌉`, then bisection
  after 8 rounds; at most 48 reads. `GET /v1/chain/block-at` (docs/API.md), answers well behind
  the head cached.
- `api/explorerMarket.ts` (new): `GET /v1/explorer-market`, one snapshot every 4 hours (a failed
  part again after 10 minutes) from the instance's own price feeds and the chain's fees.
- Web: the search takes a UTC date and time (`parseUtcDateTime`); two cards with "updated" and
  "next update" times. i18n ×10.
- Tests: `blockAtTime.test.ts` (9), `chainBlockAt.test.ts`, `explorerMarket.test.ts` (5),
  `search.test.ts` (+3), `market.test.ts`.

### PayJoin v2 (BIP 77)

- `chat/payload.ts`: `parsePayjoinInput` takes a whole `bitcoin:` link (its `pj`, case-
  insensitive) or a bare PayJoin URL, checks the link is for the shared address (bech32 compared
  case-insensitively), allows `https` or `http` to an `.onion`; `isPayjoinV2Url` (the mailbox's
  fragment parameters `RK1`/`OH1`/`EX1`). `buildPaymentUri` writes `pj` last, percent-encoded
  (its `#` as `%23`), with `pjos=0`.
- `AddressShareModal.svelte`: the field takes either; a v2 link says so. i18n ×10.
- Tests: `payjoinV2.test.ts` (9); `payjoin-uri-wire-shape` smoke still passes.

### Profile

- The 🌱 beside the profile's name while the trader has fewer than four trades
  (`profile-new-trader`); `reputation-line-smoke` checks it.

### CI (a request from the Agorise server admin)

- `scripts/run-smokes.sh` prints one line per smoke, passed or failed, with its seconds, and runs
  one shard of `n` with `MORPHIT_SMOKE_SHARD=i/n`. Shard 1 holds the three toolchain smokes
  (vitest-must-pass, workspace-typecheck, web-build), run one after another; the rest are dealt
  in turn over the other shards.
- `ci.yml`: one pulse a push, as a 3-shard matrix (fail-fast off) after the integration job; the
  per-smoke 240 s limit and the 90-minute job limit are kept. `release.yml`: three pulses in a
  row, each the 3-shard matrix; the release waits for the third.
- New `smoke-runner-shards-smoke`; `ci-workflow-hardening-smoke` rewritten for the layout.
- **Each job starts its own PostgreSQL** (`scripts/ci-local-postgres.sh`, new): no more `postgres`
  service sidecars. The runner puts every job on one shared Docker network and names each service
  container by its key, so the integration job and the three shards each started a `postgres`
  there, and every connection reached any of the four (the first sharded push failed in all three
  shards: relations vanished, role settings changed mid-test). The script installs the current
  16.x server and client from the PGDG repository (its key checked by fingerprint), makes a
  UTF-8 / C.UTF-8 cluster, and pins the name `postgres` to it in the job's `/etc/hosts`, checked
  before use. `ci-workflow-hardening-smoke`: no job may declare a postgres service; every job that
  runs the suite starts its own database first; the integration job installs psql 16 through the
  script.
- The lint gate in two smokes (`lint-gate-smoke`: prettier; new `lint-gate-eslint-smoke`):
  together they passed the 240 s a smoke may take on the busy runner. Both now have the long
  smoke limit. Prettier runs as one process in a CI shard and at most two otherwise: each
  process peaks at about 550-700 MB, and four at once beside a toolchain smoke in another shard
  starved the runner (the first release run's second pulse).
- Timing on a busy runner (the same pulse): the fast-sync and launcher Ctrl+C tests send it once
  the stand-in restore or CLI has started, not after a fixed delay that could land before the
  handlers existed; the MCP smoke waits up to 30 s for a freshly built server's first answer
  (was 5 s), ends the wait as soon as the server exits, and prints what the server said; five
  tight time limits are wider apart (the e-mail check, the keystore floor, the redirect chain's
  single deadline, the operator-tag lookup, the federation smoke's deferred verification), each
  still failing against the fault it guards.
- The settings card's SimpleX test waits for its QR picture on real time (the library loads from
  disk), not on event-loop turns.
- Installing PostgreSQL in the job also brings Debian 12's systemd (252), so the timer tests that
  skipped without `systemd-analyze` now run in CI. One read only systemd 255's wording for the
  second run ("Iteration #2:"; 252 says "Iter. #2:", per its `analyze-calendar.c`); it reads both,
  and prints systemd's own answer if it ever cannot.
- `order-by-text-alias-smoke` caught the snapshot check sorting `trade_transfers` by its text
  copy of `block_num`; it names the table's column now.

### Housekeeping

- Personal names out of the tests (sample accounts and a real order id replaced).
- `release-broadcast`: `historyListing.ts` leaves nodes far behind the chain out of the wait
  (`STALE_BEHIND_BLOCKS` 100) and names them; +6 tests.

### Dependencies

- New advisories on 2026-12-22. `sanitize-html` 2.18.1 → 2.19.0 (GHSA-8g6g-w2rq-xcmc) and its
  `domutils` 4.0.2 → 4.1.2 (six domutils advisories), `hono` 4.13.18 → 4.13.28
  (GHSA-fchq-xxfc-3c5m, low), `postcss-selector-parser` 6.1.5 → 6.1.6 (GHSA-67xj-gfww-g738): all
  in-range updates, through `overrides` where a dependency pins the older one.
- `domutils` 3.2.2 under `html-to-text` (the Matrix alert bot's SDK) has no fixed 3.x release and
  `htmlparser2` 8 needs domutils 3; the SDK calls it only for HTML the bot itself would send,
  which Morphit's bot never does. Listed in `scripts/audit-allowlist.json` as not reachable.

### Not in this release

- A dollar value beside the asked amount on the address card: the card has no price of its own
  to show it with.
