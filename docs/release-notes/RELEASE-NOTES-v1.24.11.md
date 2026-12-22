# Morphit v1.24.11

**A BLURT price from the market that still trades, trades that finish themselves on the chain,
and more protection against scammers and sock puppets.**

- **The BLURT price comes from real trades.** Hive-Engine was hacked and went down in December
  2026. api.blurt.blog's price service reads only Hive-Engine, so it kept showing its last
  price ($0.00049487) while BLURT traded on Cexius at about $0.0006. Morphit averaged the two,
  so its price sat about 9% low; a trader noticed it on 2026-12-21. Now BLURT's price is the
  median of Cexius's BLURT/USDT trades of the last 24 hours, so one odd trade cannot move it and
  a market where nobody traded for a day gives no price. api.blurt.blog serves only when Cexius
  gives no price, and never while it is frozen. Any price source that stops moving while the
  market keeps moving is left out until it moves again. The public price sites are no longer
  asked for BLURT: their BLURT pages are stale, some at more than twice the traded price. When
  you pay BLURT in a chat, the dialog now says "Market price from Cexius trades (the median of
  the last 24 hours)".
- **Trades finish themselves when the chain proves them.** On 2026-12-21 a BLURT-for-XMR trade
  was done (both receipts posted, the XMR checked, the BLURT on the chain) and the order still
  said "Paid", because only its owner can mark it complete and he had not clicked. Now the
  owner's app marks it complete by itself, naming the other side, as soon as it is open on that
  chat: when the BLURT he was to receive is on the chain (at least what he asked for, or the
  order's minimum at the market price less 5%; a few BLURT of dust prove nothing), or another
  coin was seen arriving in full at the address he shared, and he has sent his own part. Morphit
  holds no one's keys, so it is his app that signs it. An order paid in cash or by bank is never
  completed by itself: only its owner can see his bank account.
- **"My orders" shows your trades on other people's orders.** It lists the orders you posted, so a
  trade made on someone else's order appeared nowhere on it. A new section, "Trades on other
  people's orders", lists them: completed (from the chain) or paid and waiting for the owner,
  each with a link to the chat.
- **You may change an amount the other side asked for.** The seller who wanted to sell at the
  live rate could not: the buyer's asked amount was fixed. Now it fills the field and the payer
  may change it. The dialog says "@buyer asked for 2000.000 BLURT" and how far you are from it.
  When you send less, it warns you that their screen will show the payment as short, so you can
  say why in the chat.
- **The chain finishes a BLURT trade.** On 2026-12-20 the seller sent the BLURT from his own
  wallet, outside Morphit, and the buyer's chat showed nothing. Now the chat reads the transfer
  on the chain. When the BLURT has arrived, the buyer sees "@seller sent you 2000.000 BLURT. It
  has arrived in your account" and the rating card opens. The seller's card no longer opens
  before his own BLURT has left: he gets a line once it has. The "Trade complete" line now sits
  at the top of the chat, under the header, with a bold border, not at the very bottom.
- **The whole chat in one frame.** When a payment arrived, the "Mark this trade complete" card
  sat as a fixed panel above the message box and, on a laptop screen, squeezed the history into
  a strip with a tiny scroll bar (a trader's report, 2026-12-21). The card is now part of the
  message list, after the last message: the history and the card scroll together, and the
  chat brings the card into view when it opens.
- **The listing fee in dollars, at full size.** "208 BLURT ≈ $0.13", with a line saying the fee
  is set in dollars and paid in BLURT at the market price. 200-odd BLURT had read as expensive.
- **Your own circle of trust** (ADR-0055 M3). Order cards and the chat header now say "You
  rated them ★★★★★" (in amber for 2 stars or fewer), "You traded with them before", or "Rated
  4★ or more by 3 people you trust". Your browser works it out from the people you have traded
  with and rated 4+, and their own ratings. Sock-puppet rings never reach it unless you rated one
  of them well yourself.
- **A plan for your first trade with someone** (M4). The first time you trade with someone, a
  short note at the top of the chat says who usually sends first (the one with the shorter
  record), suggests splitting a trade of $100 or more, and says Morphit holds no escrow. "Got
  it" hides it for that order.
- **New accounts start small** (M6). Until an account has completed 5 trades, its orders are
  capped: $100 with no trades, $250 after one, $500 after three. The posting and editing forms
  explain and refuse a larger one; the orderbook marks one that got through anyway with "New
  account, large order: trade a small part first". An honest first trade is never in the way.
- **For other markets** (M9). `docs/INTEGRATING-MORPHIT-REPUTATION.md`: how to show a Morphit
  trader's reputation, honestly, in another app.
- **"Chatroom" on the browser tab** of a chat, instead of "Conversation", in all 10 languages.
- **FAQ.** A new article, "Why doesn't Morphit use Cloudflare?". OpenMonero's article adds the
  wallet drain of 6 December 2026 (the site was down three days while a new wallet was set up,
  its owner told users on Session). The price article, "Can someone use fake accounts…?", "How
  does Morphit protect me…?", the trade-size article and "How do I leave feedback?" describe all
  of the above. All in 10 languages.

This is an ordinary release: servers update when their operator runs the upgrade.

## For operators

**Nothing to do.** Migration v77 adds the small `price_source_state` table (the frozen-source
watch's memory). The indexer now asks Cexius for its BLURT trades
(`https://cexius.com/api/v2/markets/BLURT-USDT/trades`) instead of its ticker; allow `cexius.com`
if you firewall the indexer's outbound traffic (as since v1.24.0). It no longer asks CoinGecko,
CoinPaprika or the other aggregators for BLURT (BTC and XMR unchanged).

**A read-only check: `morphit-reputation-check-v1.sh`** (it changes nothing, and prints no
account names and no addresses). On the server, `sudo bash morphit-reputation-check-v1.sh`
shows:

- how the v1.24.10 trust pass is weighing reviews;
- the ten most-reviewed traders, numbered, with their reviews' weight before and after;
- where the BLURT price comes from now, and whether a price source is frozen;
- this week's low-BLURT top-ups.

## For developers

### BLURT price (`apps/indexer/src/indexer/price/`)

- `cexiusTradesFetcher.ts` (new; replaces `cexiusFetcher.ts`): pages `GET
  /markets/{market}/trades?limit=100&page=N` until it meets a trade it already has or one older
  than 24 h (at most 30 pages a call; a first fill longer than that goes on where it stopped at
  the next call), remembers trades by id, and returns the median price of those in the window;
  null when none. Reads `id`/`trade_id` and `created_at`/`timestamp` (the served and the
  documented shapes). Unreachable: the remembered day stands. A page is read with a 512 KiB cap
  (`readPriceBodyCapped` takes a cap; 64 KiB stays the default).
- `factory.ts`: BLURT's `primaryBlend` is empty; `primaryUpstreams` = [`cexius`,
  `blurt_price_feed`]; `aggregators: false` empties the aggregator tier for BLURT.
- `compositeSource.ts`: the frozen-source watch (`FROZEN_AFTER_MS_DEFAULT` 6 h; a source is
  frozen when unchanged that long and another source changed after it last did; `federated` and
  `morphit_native` exempt). It applies to every tier, kept across restarts through
  `PriceSourceStateStore` (`priceSourceState.ts`, table `price_source_state`, migration v77,
  local state for snapshots; an older save landing late never overwrites a newer one). The
  primary tier now asks all of its sources each refresh, so the backup's watch stays current.
  `priceReadings()` feeds `/v1/listing-fee` `blurt_price_source` and `blurt_price_readings`.
- Tests: `cexiusBlend.test.ts` (trades parsing, median, paging, the resumed first fill, no
  trades, unreachable, the factory's order), `frozenSourceWatch.test.ts` (9: frozen after six
  hours, stays out while Cexius is down, comes back when it moves, nothing judged when nothing
  moves, exemptions even from old stored rows, a frozen aggregator, memory across a restart, a
  failing store), `price-source-state` integration (Postgres round-trip, a restart),
  `listingFeeCoinPrices.test.ts` (the new fields), `price-primary-fallback-smoke` (re-aimed).
  Each seen failing on a broken copy.

### Chat, payment and orders (`apps/web/src/lib/`)

- `PayBlurtModal.svelte`: `askedAmount` (the ask fills the field, editable, with "asked for",
  "more" and a "less" warning; the order minimum no longer floors an asked amount) and
  `rateSource` ("Market price from …"). `ConversationView` opens the pill's Pay and the thread's
  ask that way; `prices/` carries the indexer's `blurt_price_source` as `origin`.
- `trades/chainBlurt.ts` (new): the BLURT moved between the two since the trade began, from the
  viewer's own history via the indexer (`/v1/account/:me/history`, 300 latest, no third party).
  `trades/tradeDone.ts`: for a BLURT order, `blurt_arrived` (the receiver: line and card),
  `blurt_sent` (the sender: line; card only when the other side posted a receipt); a seller's
  card waits for his BLURT; when the chain cannot be read, the v1.24.10 rule. The trade-done
  section moved under the header.
- `trades/autoComplete.ts` (new): when the order owner's app broadcasts
  `morphit_order_complete_v1` naming the peer by itself (BLURT received on the chain ≥ his ask,
  else ≥ 95% of the order minimum at the market price; another coin `seen` by the payment check
  in a two-leg trade, or verified against his ask in a one-leg trade; his own receipt when he
  also sends a coin; never fiat). Wired in `ConversationView` (once, unlocked, not paired
  read-only); the chain is read for BLURT orders and for orders paid in BLURT.
- `orders/takenTrades.ts` (new) and "My orders": trades on other people's orders
  (`/v1/accounts/:me/trades` completed naming me, plus this session's chats with a receipt).
- `trust/trustCircle.ts`, `TrustMarker.svelte` (M3), `trades/safeTradePlan.ts`,
  `SafeTradeLine.svelte` (M4), `orders/newTraderCap.ts`, `orders/fxStore.ts`, the post and edit
  forms and `OrderCard` (M6). Indexer: `GET /v1/accounts/:account/partners`
  (`api/accountPartners.ts`, `no-store`, docs/API.md).
- Tests: `PayBlurtModal.asked.test.ts` (5), `chainBlurt.test.ts`, `tradeDone.test.ts` (+7),
  `ConversationView.tradeDone.test.ts` (+9: the arrived line pinned above the list and the card;
  a transfer from before the trade ignored; the seller's card waiting for his BLURT; the chain
  read only for a BLURT order; the owner's order completed on the chain's proof, once, and not
  for dust, fiat, or someone else's order), `autoComplete.test.ts` (7), `takenTrades.test.ts`,
  `takenTrades.page.test.ts` (the real page), `trustCircle.test.ts`, `TrustMarker.test.ts`,
  `safeTradePlan.test.ts`, `SafeTradeLine.test.ts`, `newTraderCap.test.ts`,
  `newTraderCap.wiring.test.ts`, `OrderCard.newTraderCap.test.ts`, `account-partners`
  integration (3), `accountRoutesNoStore` (the new route mounted), and the audit test re-aimed
  (the ask is now editable; the pill's Pay too). Each seen failing on a broken copy.

### Release job

- The v1.24.10 tag's release smoke pulse failed one check, `publish-path-execution-smoke`: its
  harness started a stand-in kubo daemon in the background and ran the publish script at once;
  on a busy runner the stand-in had not exec'd yet, so its environment held no `IPFS_PATH` and
  the script stopped with "could not locate the IPFS repo root". The harness now waits until the
  stand-in has started (`ops/test/pin-indexer-snapshot-harness.sh`). Reproduced by starting the
  stand-in 1.5 s late: the old harness fails with the same 4 checks, the new one passes. The
  publish script is unchanged.
- The v1.24.11 commit's smoke pulse failed one ops-cli test: a heal child stopped at its time
  limit did not print what it had not done. The test ran the child through the `tsx` command
  and sent SIGTERM to it; tsx passes the signal on and kills its child outright when that child
  has not answered within 30 ms, which a busy runner can exceed. Three tests did this
  (`upgradeLastWord`, `upgradeHealNoWait`, `upgradeOutput`); they now start the child the way the
  upgrade does, with plain node (`node --import tsx`), so the signal reaches it directly, as
  `upgradeStopSignal` already did. Reproduced by keeping the child busy for 300 ms after it starts
  its slow step: the old tests fail, the new ones pass. The upgrade itself is unchanged (it starts
  the installed child with `node dist/main.js`).
- The next commit's integration job failed one speed check: the orderbook page at 50,000 reviews
  took a median of 643 ms against a fixed 600 ms. Nothing it measures changed in this release;
  the CI runner has slowed (this test file went from 1.6 s in November to 3.1 s now, about 2.3x a
  quiet machine). The page is now timed against a yardstick measured on the same machine in the
  same run, alternating with the page: the work every page did before v1.23.5 (NUMERIC POWER twice
  per review over the whole table). A quiet machine runs the page in a fifth to a third of it, and
  a slow machine slows both alike. What a timing check cannot see reliably, a page whose decay
  falls back to NUMERIC (about 2x slower, inside a busy runner's noise), is now checked exactly:
  `reputation-decay-sql-constant-parity-smoke` requires the decay to be computed in double
  precision, and fails on either cast removed. The other timing limits in the tests and smokes were
  checked against measured times and have room.

### Dependencies

- parse5 8.0.1 → 8.1.1 and its entities 8.0.0 → 9.0.0 (GHSA-wp8c-jm64-5g84, high: denial of
  service through incorrect low-surrogate pairing; an in-range update). Development only: jsdom,
  for the web app's tests. Same publishers, no install scripts; exactly those two lock entries.

### Not in this release

- ADR-0055 M6's **size brackets** ("the trade size their history supports"): Morphit records
  an order's range, not the amount actually traded, so a bracket would be a guess; and it was
  meant to be opt-in, which needs a new profile field. Proposed until a trade records its
  amount. M5, M7 and M8 stay proposed.
- The **automatic completion** is the owner's app, not a server: Morphit holds no one's keys, so
  an owner who never opens Morphit again leaves his order "Paid". Completion stays owner-only by
  the federation's rules.
