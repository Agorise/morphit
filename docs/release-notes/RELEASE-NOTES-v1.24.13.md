# Morphit v1.24.13

**Operators: a normal upgrade, with nothing else to do.** The date in v1.24.12's notes still
holds: every instance must run v1.24.12 or later by 5 January 2027, 00:00 UTC.

**A livelier Featured pill, tidier featured cards, plainer trade-partner lines, and operator
earnings that count.**

- **The 🎉 Featured pill glows and twinkles.** A soft gold halo rises and fades behind the pill,
  with small glints of light around it that go on after the glow. It stands still for anyone
  whose device asks for reduced motion.
- **Featured cards.** A featured trade in the box above the orderbook now has the same **Message**
  button as every other card. The time left and the price share the pill's row, and the title
  uses the whole width of the card.
- **The Featured box shows the featured trades, and only those.** The clearing-price sentence, the
  bar chart and the 7/30/90-day buttons under them are gone.
- **"1 trading partner".** The chat header and the profile said "Traded with 1 person". They now
  say "1 trading partner" or "12 different trading partners". Point at it (tap, on a phone) and
  it says what the number means: how many different people the trader has traded with, counting
  only people who also trade with others.
- **The chat header no longer repeats your own good rating** of the trader you are talking to. The
  warning when you rated someone 2 stars or lower stays, and so does "Rated 4★ or more by N
  people you trust".
- **The Operators page, easier to read.** What an operator earned is always on one line, the cards
  arrange themselves by the width they have, and the "Paid to the Morphit treasury" line is gone.
- **Offline Notifications in Settings.** Each app now shows its logo, large and faded, behind the
  start of its row. Blurt has the same green "✓ On" as the other apps, shown only while notes to
  your Blurt account really go out, and its box now says "Notify my Blurt account".
- **Operators who chose the shared treasury for their fees see their earnings.** The Operators page counts
  a site's BLURT fees once its on-chain registration names its fees account. The upgrade adds that
  by itself, but it skipped sites whose fees account is the shared Morphit treasury, so morphit.io
  showed 0 BLURT earned with 40 orders to its name. It now does it for them too.

## For the maintainer

- **Hotfix releases.** A release runs the smoke suite three times on the tagged commit before
  anything is published. A tag signed as a hotfix runs it once, for a fix people need now:
  `bash scripts/eli5-release.sh <version> "<message>" --hotfix` (docs/OPERATIONS.md, "Hotfix
  releases"). The signature check, the reproducible build and the on-chain record are the same.

## Technical notes

### Web

- `FeaturedBadge.svelte`: a halo and 7 glints, `opacity` and `transform` only,
  `pointer-events: none`, still under `prefers-reduced-motion`.
- `FeaturedAuctionHistory.svelte` is now `FeaturedBox.svelte` (heading and `FeaturedOrders`; hidden
  while nothing is featured). `clearing_price.*` left the 10 languages; its heading is
  `featured.box_heading`. The web client's `getClearingPriceHistory` is gone; the indexer's public
  endpoint stays.
- `FeaturedOrders.svelte` passes the Message link by the orderbook's own rules (never on your own
  order, nor for a trader you blocked). `OrderCard.svelte` puts expiry and price on the badge's row.
- `PartnersLine.svelte` (new) with `reputation.partners_line` and `reputation.partners_tip`;
  `trustMarkerFor(…, 'chat')` leaves out your own rating of 3 stars or more.
- `OfflineNotificationsCard.svelte`: `.notify-row` draws `--row-logo` behind the row, mirrored in
  right-to-left languages. The Matrix, Session, SimpleX, XMPP and Telegram marks come from
  simple-icons and are served by the site itself (`static/icons/`). `blurt_label` reworded in the 10
  languages.
- `operators/+page.svelte`: a container query decides the layout; the amount never wraps.

### ops-cli

- `lib/feeRecipientHeal.ts`: the early exit for the canonical treasury (`not_needed_canonical`) is
  gone when the operator set it as the fees account; a site that set none is left alone, or it
  would be credited with BLURT it never received. For the treasury the heal reads `fee_account` from this node's `/v1/operators` (the chain,
  when an older indexer does not list it), because `/v1/instance` calls the treasury registered
  whatever the chain says. When it cannot publish by itself it prints one line about the Operators
  page; nothing else depends on it.

### Release workflow

- `scripts/ci-release-lane.sh` (new) reads the tag's own message in the jobs of pulses 2 and 3; with
  the line `Hotfix: yes` every later step of those jobs is skipped and the job ends green, so the
  release job's `needs` hold as always. A tag it cannot read means three pulses.
  `ci-workflow-hardening-smoke` runs the script against scratch repositories and checks that no
  other job has such a condition.

### Upgrade notes

- No database migration, no new settings, no consensus change.
- **Install v1.24.12 or later on every instance before 2027-01-05 00:00 UTC** (v1.24.12's notes).
