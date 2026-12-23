# Morphit v1.24.12

**Operators: install this release before 5 January 2027, 00:00 UTC.** It adds a consensus rule
that starts at that time (by block time): a BLURT transfer between two traders can prove their
trade. An instance still on an older release would refuse partner names and reviews that every
other instance accepts. There is nothing else to do: the indexer records the transfers the rule
needs as it applies each block (migration v78) and reads nothing older back from the chain. If
an instance does apply blocks from that time with an older release (a late upgrade, a rollback,
an older snapshot), v1.24.12 notices at start, stops before applying anything more, and its log
(`trade_evidence_gap`) says how to go on.

**Five gold stars everywhere, a trade proven by its BLURT transfer, and reviews that say why
they did not count.**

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
`feedback.proven_by_transfer`; it is quick. Nothing to configure.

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

### CI (a request from the Agorise server admin)

- `scripts/run-smokes.sh` prints one line per smoke, passed or failed, with its seconds, and runs
  one shard of `n` with `MORPHIT_SMOKE_SHARD=i/n`. Shard 1 holds the three toolchain smokes
  (vitest-must-pass, workspace-typecheck, web-build), run one after another; the rest are dealt
  in turn over the other shards.
- `ci.yml`: one pulse a push, as a 3-shard matrix (fail-fast off) after the integration job; the
  per-smoke 240 s limit and the 90-minute job limit are kept. `release.yml`: three pulses in a
  row, each the 3-shard matrix; the release waits for the third.
- New `smoke-runner-shards-smoke`; `ci-workflow-hardening-smoke` rewritten for the layout.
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
