# Morphit v1.24.10

**Finishing a trade is clear on both sides, new members no longer run out of BLURT mid-trade, and
sock-puppet rings get almost nothing from their reviews.**

- **"Mark this trade complete" too early.** On 2026-12-20 two members traded BLURT. The buyer paid,
  and the chat at once asked him to "Mark this trade complete": the review card opened whenever any
  Payment Receipt was in the chat, his own included, and its heading told someone who does not own
  the order to mark it complete. He rightly said no; the seller had not sent the BLURT yet. When
  the seller then sent it, marked the order complete and rated him, nothing in the buyer's chat said
  so, and he could not find a way to rate back: his own receipt was forgotten after a reload, My
  Orders lists only your own orders, and the "rate them back" reminder waited 48 hours. Now:
  - posting your own Payment Receipt opens nothing; the card opens by itself only when the other
    side has paid you;
  - when the other side finishes first, a **Trade complete** line in the chat says what they did
    (with their stars) and offers **Rate @them**. The order's owner, when the other side rated
    first, is asked "Do you agree?" with **Yes, complete & rate** and **Not yet** (which starts a
    reply saying so);
  - **Trade complete** in the chat's menu opens the review card at any time, on both sides;
  - the card's heading says **Rate @them**, or **Complete & rate @them** for the order's owner;
  - the "rate them back" list on My Orders shows a review as soon as it arrives; the phone
    notification still waits 48 hours.
- **Running out of BLURT mid-trade.** Each chat message costs a little BLURT (about 0.2 for a short
  one). The same buyer went from his 4 BLURT starter balance to about 1.5 in one trade's chat. The
  relay's top-up never reached him: only members who had posted a fee-paid order on the site
  qualified, the top-up came below 0.5 BLURT (about two messages left), and it was checked every 6
  hours. Now a member the site signed up who chats qualifies too, the top-up is 2 BLURT below 1.5
  BLURT, and it is checked every hour. The chat shows a calm line above the message box when about
  seven messages' worth is left ("A free top-up of 2 BLURT is on its way", or a link to get more),
  and it stops sending on-chain read receipts below 1 BLURT so the last BLURT goes to messages.
- **Sock puppets** (ADR-0055). A review now counts in full only when the reviewer also trades with
  people outside the trader's own circle; inside a closed ring every review counts a tenth. A review
  from a brand-new account counts half until the account is a month old. A score can rise at most 1
  point in 30 days. Profiles and the chat header say "Traded with N different people". A new FAQ
  article, "Can someone use fake accounts to give themselves a good reputation?", and a rewritten
  "How does Morphit protect me from scammers…?" explain it all in plain words.

This is an ordinary release: servers update when their operator runs the upgrade.

## For operators

### Low-balance top-ups (OPERATIONS.md, "Why the relay needs upfront BLURT", item 3)

**Nothing to do.** The new defaults arrive with the release:

| Setting | Was | Now |
| --- | --- | --- |
| `MORPHIT_INDEXER_LOW_BALANCE_THRESHOLD_BLURT` | 0.5 | 1.5 |
| `MORPHIT_INDEXER_LOW_BALANCE_REFILL_AMOUNT_BLURT` | 1 | 2 |
| `MORPHIT_INDEXER_LOW_BALANCE_REFILL_INTERVAL_MS` | 6 hours | 1 hour |

Who counts as active also widens: a member your relay signed up who sent a chat message in the
activity window (7 days) now qualifies, as well as one who posted a fee-paid order on your site. The
cooldown (3 days per member) is unchanged, so a member receives at most 2 BLURT every 3 days. If you
set any of these yourself in `/etc/morphit/indexer.env`, your values stay.

What it costs you: a member who chats through a trade every few days could receive 2 BLURT every 3
days, about 20 BLURT a month at most, against the 104 BLURT the signup already cost. Only your own
relay's signups qualify through chat, so no site pays for another site's members.

### Reputation (ADR-0055)

**Nothing to do.** Migration v76 adds four columns to `feedback` and a `trader_partners` table. The
indexer works the new factors out every 10 minutes in the background (about 2 seconds for 50,000
reviews); until the first pass after the upgrade, every review weighs what it weighed before.
Scores move once that pass has run: traders reviewed mostly by accounts that trade with nobody else
go down, and a newcomer's first reviews count for less. Nothing on chain changes and no op is
judged differently: the factors are display-only, like the review weights before them.

### Not in this release

- **M3–M9** of ADR-0055 (sign-up cost by behaviour, warning before sending to a stranger, and the
  rest) are proposed, not built.

## For developers

### Trade complete (`lib/trades/tradeDone.ts`, new)

`tradeDoneView` decides what the chat shows from the order (owner, status, counterparty), the
peer's review of us citing this order, whether we rated them, and whose receipts are in the thread:
`none`, `peer_finished` (the line and **Rate @peer**), `owner_confirm` (the owner's "Do you agree?")
or `auto_card` (the card opens by itself: the peer paid us). `TradeState` records
`receiptFromMe` / `receiptFromPeer`. `chatService.recordOwnTradePayload` records our own receipts
both when sent and when the live history replays them, so a reload remembers them.
`ConversationView` reads the peer's review of us (`getFeedback`) and the order on each peer
message, on becoming visible and every 60 s, and only once the order is known. `canLeaveFeedback` is
the menu's **Trade complete**, a resend, or `auto_card` not dismissed. `LeaveFeedbackForm` takes
its heading from whether the subject is locked and pre-filled. `ChatComposer` takes a `prefill`
(for **Not yet**).

Tests: `tradeDone.test.ts` (11), `ConversationView.tradeDone.test.ts` (6, every one fails on the
old view: the buyer's own receipt opens nothing, the line after the seller rated, the owner's
confirm, the menu item, the heading, nothing once rated), `ownReceiptReplay.test.ts` (fails without
the replay).

### Low BLURT

- `lowBalanceScanner.ts`: the candidate query also takes `a.creator = relay` with a chat message in
  the window, sampled at random; `topUpEligibility()` answers the same question for one account.
  `GET /v1/account/:account/topup` (new, `no-store`) returns `{eligible, threshold_blurt,
  amount_blurt, cooldown_until, scan_every_minutes}` (docs/API.md).
- `lib/balance/lowBlurt.ts` (new): the cost of a short message from the chain's own fee schedule
  (`operation_flat_fee` + `bandwidth_kbytes_fee` × 0.75 kB), the line's text, and
  `chainReadAckAffordable` (at least 1 BLURT). `ConversationView` watches the liquid balance every
  20 s, asks the top-up route only at 1.5 BLURT or less (at most every 5 minutes), shows
  `chat-low-blurt`, and skips the on-chain read receipt below 1 BLURT.

Tests: `low-balance-refill` integration (a chat-only relay signup is topped up; an outsider and an
old chatter are not; `topUpEligibility` agrees with the scanner), `accountTopup.test.ts` (4),
`lowBlurt.test.ts` (5), `ConversationView.lowBlurt.test.ts` (5), and the read-receipt case in
`ConversationView.auditFlows.test.ts`. Each seen failing on the old code.
`accountRoutesNoStore.test.ts` caught the new route before it was mounted there.

### Sock puppets: M1 and M2 (`reputation/reviewTrust.ts`, new; ADR-0055 §3a)

- **Partners**: a completed fee-paid order naming the other (not a free first-buy waiver), or an
  order-bound review either way; pairs flagged by Signal A or B left out.
- **Ring factor** (M1): `min(1, 0.1 + 0.3 × outside_partners)`, outside partners being the
  reviewer's partners who are neither the subject nor one of the subject's partners.
- **Maturity factor** (M2): `0.5 + 0.5 × min(1, reviewer account age in days / 30)`; 1 for an
  account created before the indexer watched the chain.
- `recomputeReviewTrust` stores both on `feedback` (`outside_partners`, `ring_factor`,
  `maturity_factor`, `trust_computed_at`) and fills `trader_partners`, every 10 minutes from the
  poller. A second pass with nothing new changes no row.
- `reviewWeightSql` and the counted weight `k` multiply by `ring_factor × maturity_factor`, so the
  orderbook, order pages, featured slots and the receipt all use them.
- **Rise cap** (M2): `computeReputationScoreDetailed(inputs, previous)` holds the score to the score
  from the rows written 30 days earlier, plus 1 (3.0 + 1 with none). Every SELECT that shows a score
  carries the previous window's sums (`PREVIOUS_SELECT_COLUMNS_SQL`), and `reputationScoreOfRow`
  is the one place a row becomes a score.
- The receipt shows each row's factors and `weight`, and the summary `partners`,
  `independent_partners`, `reputation_previous_score` and `reputation_rise_capped`.
- The profile and the chat header show `reputation.partners_line` when `independent_partners` is at
  least 1.
- `trader_partners` is classified chain-derived for snapshots (rebuilt by the first pass either
  way), and the consensus guard now refuses any read of it from consensus code (seen failing on a
  planted read).

Tests: `reviewTrust.test.ts` (6), `review-trust` integration (5: a ring of six that each trade with
the other five drops from about 4.1 to below 3.3; an honest seller with well-connected buyers keeps
a high score; a brand-new reviewer counts half; a burst of perfect reviews is held to 4.00; the
orderbook card shows the receipt's score), `reputation-scale` +1 (the pass over 50,000 reviews,
pages still fast).

### FAQ

The FAQ articles from the sock-puppet review (`sock_puppets`, new, and `how_morphit_protects_me`,
rewritten) in all 10 locales, with M1 and M2 added ("Closed circles count for little", "Slow on
purpose") and three bullets in `what_is_reputation`. The top-up figures on the Rewards page, the
operator FAQ and the run-a-node page now say 2 BLURT below 1.5, checked every hour.
`vs_bisq_haveno` adds RetoSwap's halt of 18 December 2026. `llms-full.txt`, the native-translations
snapshot and the media kit are regenerated.
