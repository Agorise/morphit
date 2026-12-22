# Showing a Morphit trader's reputation in another app

For other markets, swap tools and wallets that want to show what Morphit
knows about a trader (ADR-0055 M9, v1.24.11). Everything here is public chain
data that any Morphit site serves without a key; nothing needs Morphit's
permission.

## What to read

Any Morphit site will do, including one you run yourself
(`docs/RUN-A-MORPHIT-NODE.md`). Sites index the same chain, so they agree to
within a few minutes. The full field reference is in `docs/API.md`.

| You want | Read |
|---|---|
| The score, the review counts and completed trades | `GET /v1/accounts/:account/reputation-receipt` → `summary` |
| Every review, whether it counted, and why not | the same receipt → `rows` |
| The trader's live orders | `GET /v1/orders/:account`, or `GET /v1/orderbook` (`/v1/orderbook/stream` for live updates) |
| Who they traded with, and the ratings each way | `GET /v1/accounts/:account/partners` |
| Their completed trades, both sides | `GET /v1/accounts/:account/trades` |

Rate limits are per IP address (`docs/API.md`, "Rate limits"). Cache a
receipt for a few minutes; a score moves only when a review or a trade
lands.

## What to show

- **The score with its count.** `summary.reputation_score` (out of 5) next
  to `summary.count_weighted` (the reviews as weighed) and
  `summary.trade_count` (completed trades). A score without its count
  misleads: a single 5★ review is a score of about 3.4.
- **New traders.** Fewer than 4 completed trades: Morphit shows a 🌱 sprout.
  Show something like it, or the trade count, so a buyer knows to start
  small.
- **Different people.** `summary.independent_partners` is the number of
  different people the trader has traded with who also trade outside the
  trader's own circle — Morphit's "Traded with N different people". It is
  the single best defence a reader has against a ring of fake accounts.
- **A link back** to the trader's profile on the Morphit site you read
  from (`https://<site>/<lang>/@<account>`, e.g. `/en/@alice`), where the reviews can be read
  and checked.

## What not to claim

- **Not an identity.** A Blurt account is not a person. Morphit asks for no
  ID and never will; a good score says the account traded well, not who is
  behind it.
- **Not a guarantee.** The score is built to make faking slow, costly and
  visible, not impossible (`sock_puppets` in the FAQ explains how). Do not
  call a Morphit score "verified" or "trusted".
- **Not your own reviews.** Show Morphit's score as Morphit's. If your app
  has its own ratings, keep them apart; do not average the two.
- **Not an escrow.** Morphit holds no money. Do not suggest that a Morphit
  score protects a trade made in your app.

## Checking the math

The receipt carries the formula and every input, so a reader can re-derive
the score: each row's `decay_weight × weight` with its `rating`, the base and
bonus, and the 30-day rise cap (`reputation_previous_score`,
`reputation_rise_capped`). Rows that do not count stay listed with an
`excluded_reason`; showing those as "not counted" is more honest than
hiding them.

## Stability

The `/v1` fields listed above are stable: new fields may be added, existing
ones are not renamed or removed without a new version (`docs/API.md`,
"Versioning"). The source is open (AGPL), so how each number is made can be
read in `apps/indexer/src/api/reputationReceipt.ts` and
`apps/indexer/src/indexer/reputation/`.
