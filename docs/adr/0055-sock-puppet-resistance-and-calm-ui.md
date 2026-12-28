# ADR-0055: Sock-Puppet Resistance — Plain-Words FAQ Now, Quiet Background Defences Next

**Status:** Accepted (decisions 1, 2, 4 and 5, and M1 + M2 of decision 3, all shipped in v1.24.10; M3, M4, M6's listing cap and M9 shipped in v1.24.11); Proposed (M5, M6's size brackets, M7, M8, each to be accepted in its own release)

**Context:**

People who run or use other no-KYC markets told us two things in December 2026. First, scammers and sock puppets (one person running many accounts to fake a track record) are the main reason traders leave those markets. Second, they would try Morphit only if they could see for themselves how hard it is to fake a reputation here. Developers of a swap tool and a listings market also asked whether they could read Morphit's reputation data and orderbook from their own apps.

What Morphit already does was checked in the code on 2026-12-20:

- **A review needs a real conversation and a real trade** (ADR-0014, ADR-0038; `apps/indexer/src/indexer/handlers/feedback.ts`). The two accounts must have exchanged at least 2 on-chain chat messages each way over at least 15 minutes, the review must name an order of theirs whose listing fee was paid (or the free first buy), and a pair already flagged for swapping reviews cannot post new ones.
- **Repeat reviews are discounted** (ADR-0049). Only a reviewer's latest review counts in full; an earlier one counts half, and only for a proven, spaced trade.
- **Scores start from the middle** (`apps/indexer/src/indexer/reputation/score.ts`). Bayesian shrink toward 3.0 with weight 4, so one 5-star review gives about 3.4; reviews lose half their weight a year; the experience bonus is capped at 0.5.
- **Pattern detectors** (`apps/indexer/src/indexer/signals.ts`, Signals A–E). Same creator and first used minutes apart; mutual top reviews with no one else; a pile-on by new accounts; one reviewer aiming most reviews at one trader; one peer supplying most of a trader's trades. Flagged reviews stay visible, greyed out and marked as not counted.
- **Signups are rationed** (`apps/relay/src/config/index.ts`). 2 per IP per day, spacing between them, a proof-of-work challenge, and a site-wide daily ceiling (default 50). Each account costs the site about 104 BLURT.
- **Every listing after the free first buy costs a fee**, and BLURT-paid fees climb with volume.
- **The 🌱 mark** shows until 4 completed, fee-paid trades.
- **Anyone can re-derive a score**: `GET /v1/accounts/:account/reputation-receipt` (docs/API.md) lists every review, whether it counted, and why not.

Two problems remained. The FAQ explained these defences in pieces, in fairly technical words: the umbrella article "How does Morphit protect me from scammers…" (`how_morphit_protects_me`) packed several rules into each paragraph, and no article answered the question people actually ask: "can someone just make fake accounts?" The defences also have honest limits, set out under "Known limits" below.

## Decision

### 1. The trade flow stays "check, click, chat, send, done"

Every anti-abuse measure in this ADR, and any later one, must follow these rules:

- **It runs in the background.** It works on data Morphit already has (the chain, the indexer) and asks the trader for nothing.
- **At most one plain trust line** next to a trader's name or order, in words a first-time user understands (for example a count of real trading partners). No scores-within-scores, graphs or badges grid on the order or trade screens.
- **No new step, screen, form or confirmation** in posting, answering, chatting or reviewing.
- **Anything opt-in lives on the profile page only** (a stake, a trade-size bracket, a vouch). Nobody who ignores it is slowed down.
- **Detail is one click away, never in the way**: the reputation receipt, the FAQ and the API.

A measure that can't meet these rules is not shipped, however strong it is.

### 2. Two plain-words FAQ articles, in all 10 locales

- **`how_morphit_protects_me` is rewritten for a first-time reader.** Short headed paragraphs: your coins stay with you; your keys stay with you; nothing about you to steal; strangers can't flood you; reviews are hard to fake; the site is locked down; what only you can do. The question is unchanged so links and searches keep working. Each paragraph points to the detailed article by its exact question, so search strips those pointers (`stripCrossRefs`).
- **New `sock_puppets`: "Can someone use fake accounts to give themselves a good reputation?"** An umbrella over `sybil_protection`, `why_self_trading_fails`, `why_multi_accounts_fail` and `feedback_suppressed`. It states only checked facts (above) and ends with an honest paragraph: no open system can make faking impossible without asking for ID, and Morphit never will; it can make faking slow, costly and easy to spot. It points other apps at the public API (`public_api`).
- **Placement.** The new key sits in section 8 (Security & anti-abuse), right after `sybil_protection`. `FAQ_RELATED` links it both ways with `sybil_protection` and `how_morphit_protects_me`. English synonyms ("sock", "puppet(s)", "sybil", "multiple", "alt(s)", "boost", "farm(ing)") route people's own words to it. "How does morphit stop fake reviews" still ranks `sybil_protection` first (`faq-search-grandma-coverage-smoke`).
- **What the articles do not claim.** No device or location tracking (there is none). Nothing that names a detector's exact thresholds beyond what the existing articles already publish. No forward secrecy for chat (ADR-0015).

### 3. Roadmap of background defences (Proposed)

Each item below is accepted, built and documented in its own release, and must pass decision 1.

| # | Measure | What the trader sees | Notes |
|---|---|---|---|
| M1 | **Independent-partner count.** Count a trader's distinct partners, and discount partners who mostly trade inside the same small cluster (graph-based ring detection, beyond the pairwise Signals B/D/E). | One line: "Traded with N different people". | Highest value; first. |
| M2 | **Reviewer-age ramp and rise cap.** A review weighs less while the reviewer's own account and track record are young; a score can only climb so fast per 30 days. | Nothing new. | Cheap, invisible; with M1. |
| M3 | **Personal trust view.** Rank and mark traders the viewer, or the viewer's past partners, have traded with honestly. | A small "traded with someone you trust" marker. | After M1; computed per viewer, in the browser where possible. |
| M4 | **Safe-trade plan in chat.** For a first trade between two accounts, one short system line suggesting who sends first by reputation, splitting a large trade, and repeating that Morphit has no escrow. | One dismissible chat line. | After M1. |
| M5 | **Opt-in visible stake.** A trader may show the Blurt Power they hold. It is never locked by Morphit, never burnable by others, and only displayed. | On the profile only. | Shows skin in the game without escrow. |
| M6 | **New-account listing cap and opt-in size brackets.** A new account's listings are capped in size until it has completed trades; traders may show the trade size their history supports. | A limit message only when exceeded; brackets on the profile. | Must not block small honest first trades. |
| M7 | **Provable scam reports.** A victim can disclose the per-message keys of the relevant chat messages so anyone can check what was said, without revealing the rest of the chat. | A report action on the trade, in the overflow menu. | Needs a crypto review first (key commitment, ADR-0015); no forward secrecy changes. |
| M8 | **Vouching.** An established trader may vouch for a newcomer; a vouchee's proven scam costs the voucher reputation. | On the profile only. | Last; needs M7 to prove scams. |
| M9 | **Interop for other markets.** Keep the reputation receipt and `/v1` API stable and documented; publish a short integration note for other markets and swap tools that want to show Morphit reputation or read the orderbook. | Nothing in Morphit. | Docs work; can ship any time. |

Suggested order: M1 + M2, then M3, then M4; M9 alongside; M5–M8 as demand shows.

### 3a. M1 and M2 as built (v1.24.10)

Both are display-only weights, like `feedback.review_weight`: no consensus rule reads them. `apps/indexer/src/indexer/reputation/reviewTrust.ts` works them out again every 10 minutes from the chain-derived rows and the clock (migration v76), so two instances agree to within one pass. A new review gets its own factors as it is recorded (`workOutPairTrust`), so a score no longer jumps when a review comes in and falls back at the next pass. Not worked out yet weighs 1, as before.

- **Partners.** Two accounts are partners when one completed a fee-paid order naming the other (a free first-buy waiver does not count, as for the trade count) or when either left the other an order-bound review. Pairs flagged by Signal A or B are left out.
- **M1, ring factor.** For a review by R of S, R's *outside partners* are R's partners who are neither S nor one of S's partners. The review's weight is multiplied by min(1, 0.1 + 0.3 × outside partners): 0.1 with none, full at three. In a closed ring everyone R trades with is also S's partner, so every review inside it counts a tenth. A ring of six that each trade with the other five went from about 4.1 to below 3.3.
- **M1, the line.** A trader's *independent partners* are partners who also trade with someone outside the trader's circle. The profile and the chat header show "Traded with N different people" when N is at least 1, and the reputation receipt carries `partners` and `independent_partners`.
- **M2, maturity factor.** The weight is also multiplied by 0.5 + 0.5 × min(1, account age in days / 30) of the reviewer's account. An account created before the indexer watched the chain (every Steem-era and older Blurt account) counts as mature.
- **M2, rise cap.** The composite score is at most 1 point above the same score computed from the reviews written 30 days earlier or before (3.0 when there were none). A falling score is never held up. Every order-card surface and the receipt compute it the same way (`reputationScoreOfRow`, `computeReputationScoreDetailed`).
- **Trade-off.** A review between two newcomers who have traded with nobody else starts at a small weight (0.1 × 0.5). It rises as either of them trades with other people and as the reviewer's account ages; the factors are worked out again as they do. The 🌱 sprout and the trade count are unchanged.
- **Checks.** `test/integration/review-trust.test.ts` (the six-account ring, an honest seller with well-connected buyers, a brand-new reviewer, a burst of perfect reviews held to 4.00, and the orderbook card agreeing with the receipt), `test/integration/reputation-scale.test.ts` (the pass over 50,000 reviews in under two seconds, pages still fast), `test/indexer/reviewTrust.test.ts`.

### 3b. M3, M4, M6 and M9 as built (v1.24.11)

All four are worked out in the browser from public chain data, except M9, which is a document. None is a consensus rule.

- **Partners route.** `GET /v1/accounts/:account/partners` (`apps/indexer/src/api/accountPartners.ts`) lists an account's partners, as in §3a (fee-paid completed orders either way, order-bound reviews either way, Signal A/B pairs left out), with the latest order-bound rating each way and when they last traded; newest first, at most 500; `no-store` like every account-named response.
- **M3, your own circle of trust.** `apps/web/src/lib/trust/trustCircle.ts`: the viewer's partners, the ones the viewer rated 4★ or more (*trusted*, the newest 25), and those trusted partners' own lists. Order cards (after the poster's identity) and the chat header show one line: "You rated them ★★★★★" (amber at 2★ or fewer), "You traded with them before", or "Rated 4★ or more by N people you trust". A ring that only rates itself never reaches a viewer's circle unless the viewer, or someone the viewer rated 4★+, rated one of its members 4★+. Read once per 10 minutes per viewer.
- **M4, the first-trade plan.** `apps/web/src/lib/trades/safeTradePlan.ts`, `SafeTradeLine.svelte`: when the two have not traded before (the viewer's partner list), a short note at the top of the chat. Who usually sends first: the one with the shorter record, when one record is at least 3 completed trades longer (a record whose score is under 3.5 counts as none); otherwise "agree who sends first". A trade that can be worth $100 or more (the order's maximum): a small first part, then the rest. A peer with fewer than 3 trades: said. Always: Morphit holds no escrow. "Got it" hides it per (viewer, peer, order) on that device.
- **M6, the listing cap.** `apps/web/src/lib/orders/newTraderCap.ts`: until an account has completed 5 trades, an order (its maximum, else its minimum, in USD through the instance's FX table) may be at most $100 with no trades, $250 after 1–2, $500 after 3–4. The post and edit forms refuse a larger one with that reason. Not enforced by the indexer: an older app, or another site's form, can still post a larger order. (v1.24.11 also marked such an order on its orderbook card, "New account, large order: trade a small part first"; v1.24.12 removed that line, the maintainer's call.)
- **M6's size brackets: not built.** Morphit records an order's range, not the amount actually traded, so "the trade size their history supports" would be a guess; and they were to be opt-in, which needs a new profile field. Proposed until a completed trade records its amount.
- **M9.** `docs/INTEGRATING-MORPHIT-REPUTATION.md`: how another market or swap tool shows a Morphit trader's reputation, honestly — what to read, what to show, what not to claim.
- **Checks.** `trustCircle.test.ts`, `TrustMarker.test.ts`, `safeTradePlan.test.ts`, `SafeTradeLine.test.ts`, `newTraderCap.test.ts`, `newTraderCap.wiring.test.ts`, `OrderCard.newTraderCap.test.ts`, `test/integration/account-partners.test.ts`, `accountRoutesNoStore.test.ts`; each seen failing on a broken copy.

### 4. What we will not do

- **No KYC, no phone or email checks, no device fingerprinting, no IP-based scoring.** They break the no-KYC promise and hurt Tor and VPN users first.
- **No escrow, and no bond that someone else can burn.** Anything that holds or can seize user money is something to attack and a custody risk (see `no_escrow_arbitration`).
- **No Monero transaction-key proofs as a reputation input.** They would push traders to reveal payment details on a public chain.
- **No hidden shadow-bans.** A review that doesn't count stays visible and says so; the operator can clear a wrongful flag.

### 5. Interop

The public `/v1` API needs no key and its documented fields are stable (`public_api`). The reputation receipt already gives another market everything needed to show and re-check a Morphit score, and `/v1/orderbook` (with `/v1/orderbook/stream`) the live orderbook. M9 adds an integration note; no new endpoint is needed for a first integration.

## Known limits

The articles are honest about these, and the roadmap targets them:

- **Signups.** Accounts made through a site's own signup service all share that service as creator, so the same-creator check cannot separate them. Their cost falls on the site, not on the person making them; the per-IP limits and the daily ceiling are the brake.
- **Spread-out rings.** A group of accounts that spreads its reviews and trades evenly could stay under the pairwise detectors. Since v1.24.10, M1 discounts every review whose reviewer has no partners outside the subject's circle, and M2 slows any score's climb. A large farm whose accounts each trade with several others the subject never touches can still earn weight; it now has to keep many accounts trading for months to do it.
- **Trade size.** Reputation is not yet tied to trade size, so a record built on small trades looks the same as one built on large ones. Since v1.24.11 a new account's orders are capped (M6) in the forms, not by the indexer; the size brackets wait for a trade to record its amount.
- **Circle of trust.** M3 helps a viewer only once they have traded and rated: a newcomer's circle is empty, and the line says nothing rather than something wrong.

## Consequences

- People new to Morphit get two short articles they can read in a minute and share. Operators of other markets get a direct answer and a way to integrate.
- The FAQ promises only what the code does today. Any roadmap item that ships must update `sock_puppets` (and `llms-full.txt`) in the same release. M1 and M2 did: `sock_puppets` gained "Closed circles count for little" and "Slow on purpose", and `what_is_reputation` three bullets, in all 10 locales.
- Decision 1 becomes the bar for every future anti-abuse change.
- v1.24.11 kept the FAQ in step: `sock_puppets` gained "Your own circle counts most" and "Big orders wait for a track record", `how_morphit_protects_me` "A plan for your first trade with someone", and `trade_size_limits` the new-account cap, in all 10 locales.
- Guards: `faq-search-grandma-coverage-smoke` (fake-review search still finds `sybil_protection`), `faq-keys-themed-section-smoke`, `native-translations-floor-smoke`, `public-claims-truth-smoke`, `llms-full-freshness-smoke`, `ip-disclosure-single-source-smoke`.
