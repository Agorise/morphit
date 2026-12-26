# Morphit v1.24.14

**Operators: a normal upgrade, with nothing else to do.** The date in v1.24.12's notes still
holds: every instance must run v1.24.12 or later by 5 January 2027, 00:00 UTC.

**Reviews that take care of themselves.** After a trade, nobody has to press "complete", send a
review twice or remember to come back and rate.

- **You are never asked to send a review twice.** Some reviews count only once the other side's
  order is marked complete. Until then the chat used to say "not counted" and that you would have to
  send it again. Now your review is kept and shown as saved, with your stars, and Morphit sends it in
  again by itself, on any page while you are signed in, as soon as it can count.
- **Your order completes itself, wherever you are on the site.** Once the chain shows that you got
  what you were to get, your own app marks the order complete and names your trading partner. It
  used to do that only with that very chat open.
- **"How did your BLURT trade with @bob go?"** A finished trade you have not rated shows up as one
  line with five stars, on every page. Tap a star and the chat opens with your rating picked.
  "Later" puts it off until tomorrow.
- **A reminder when you have left.** If you turned on phone or browser notifications, or Offline
  Notifications (Matrix, Session, SimpleX, XMPP, Telegram, email, your Blurt account), you are
  reminded to rate a finished trade: a quarter of an hour or more after it was done, and once more
  the next day. Never a third time, and never once you have rated.
- **Both sides are asked to rate right away when BLURT is traded for another coin** (Monero, for
  example): the seller once the BLURT has left, the buyer once it has arrived and the chat has said
  so. Nobody is asked before doing their own part.
- **A confirmed BLURT payment stays confirmed.** In a chat with two Payment Receipts (Monero and
  BLURT), the BLURT one could go back to "Verifying your transfer on chain…" until the page was
  reloaded. Sending a little more than was asked is no longer reported as a wrong amount.
- **My orders lists every trade still to rate**, not only those where the other side rated first.

---

## Technical notes

### Indexer

- Migration v80 (local tables only, additive): `review_reminders`, `offline_notify_review_pending`,
  `offline_notify_links.for_review`.
- `indexer/reviewsDue.ts` (new): the finished trades of the last days from public chain data, and
  who has sent a review of whom. A review counts as sent whatever became of it. A stranger's review
  makes no trade of someone who never wrote to them. One BLURT transfer settles one order.
- `GET /v1/accounts/:account/reviews-due` (new, docs/API.md), and `indexer/reviewReminders.ts` (new,
  every 5 minutes, only for accounts that turned notifications on here).
- `chatPushEnqueue.ts`: a review reminder is no message, so it never counts toward the one-a-day
  limit for people you have not answered.

### Relay

- `notify/worker.ts`: review reminders beside the message notes, in ten languages, naming nobody.
  Checked again before sending: on the site, review sent, blocked, the daily limit. Their links
  open the rating card.

### Web app

- `lib/trades/tradeFollowUp.ts`, `finishRun.ts`, `finishOrders.ts` (new): once a minute while signed
  in and showing, the site layout asks for the finished trades and completes the owner's order by
  the chat's own rules. At most three times per order; the open chat is left to do it itself. The
  signing code is loaded only when there is an order to complete.
- `components/RateTraderBar.svelte` (new). `/chat/<peer>?order=…&rate=1&stars=5` opens the rating
  card.
- `lib/feedback/autoResend.ts` (new): watches the reader's reviews that have not counted
  (`/v1/feedback/status`, the reader's own instance) and broadcasts the same review again once the
  answer carries `resend_from`. One tab at a time where the browser has locks; three times at once,
  then once a day; a duplicate is refused by the indexers.
- `tradeStatusPure.ts`: `blurtChecks`, the chain's answer per BLURT payment; a receipt's badge reads
  its own. `tradeVerify.ts` looks again with the amount received when it is more than was asked.
- `tradeDone.ts`: coin-for-coin trades with BLURT on one side; the confirmed receipts count at once,
  before the account history shows the transfer.

### Upgrade notes

- One small database migration (v80), applied by the upgrade. No new settings, no consensus change.
- **Install v1.24.12 or later on every instance before 2027-01-05 00:00 UTC** (v1.24.12's notes).
