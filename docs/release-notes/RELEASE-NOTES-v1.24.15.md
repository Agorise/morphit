# Morphit v1.24.15

**Operators: install this on every instance before 12 January 2027, 00:00 UTC.** From that moment
the indexers accept some reviews that older versions refuse. An instance that is late does not lose
anything, but its indexer stops and asks to be brought back in step (see "Upgrade notes").
(v1.24.12's date still holds as well: v1.24.12 or later by 5 January 2027, 00:00 UTC.)

**A newcomer who doesn't come back can't hold up your review any more.**

- **Your review of a newcomer's first trade no longer depends on them.** A new account's first order
  is free, so a review of it counted only once that person's own app had marked the order complete.
  If they never opened Morphit again, an honest five-star review waited for ever. From 12 January
  2027 it counts without that, when the blockchain shows you were the first to pay them for the order
  (at least 50 BLURT in one transfer) and they wrote to you about it.
- **Nothing to do for reviews already waiting.** They are kept, and Morphit sends them in by itself
  while you are signed in, from that day on, or earlier if the other person comes back. Until then the
  chat says which date is the latest.
- **No new way to farm reviews.** One free order can still earn reviews from one partner only.

---

## Technical notes

### Indexer

- `reviewCitation.ts`, FIRST PARTNER: from `CONSENSUS_V5_ACTIVATION_TIME` (2027-01-12T00:00:00Z, by
  block time) a first-buy waiver order that names no partner, whatever its status, is a valid citation
  for the first account whose qualifying transfer reached its owner, if the owner wrote to that
  account about the order at or before the review. From the same time a partner named after a review
  of another partner was admitted for that order does not count, so one free order stays worth one
  partner. The review handler, the fast notification and `/v1/feedback/status` share the one
  predicate. Nothing changes for reviews in earlier blocks.
- `firstPartnerGuard.ts` (new) and migration v81 (`indexer_state.first_partner_through_block`): an
  indexer whose blocks past that time were applied by an older version stops and says how to go on.
- `/v1/feedback/status`: `resend_from` names that time while it is ahead (docs/API.md).

### Web app

- A review waiting for a date keeps asking the instance, so a completion before the date sends it in
  at once.

### Upgrade notes

- One small database migration (v81), applied by the upgrade. No new settings.
- **Install v1.24.15 or later on every instance before 2027-01-12 00:00 UTC.** An indexer that an
  older version ran past that time does not start (`first_partner_gap`); its message gives the two
  ways on: `sudo morphit-ops fast-sync` from a snapshot made by v1.24.15 or later, or the reset
  (OPERATIONS.md §46).
