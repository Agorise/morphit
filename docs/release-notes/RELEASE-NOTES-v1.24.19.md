# Morphit v1.24.19

**Operators: a normal upgrade, with nothing else to do.** No database change and no new setting. The
dates in the earlier notes still hold: v1.24.12 or later on every instance by 5 January 2027, 00:00
UTC, and v1.24.15 or later by 12 January 2027, 00:00 UTC. This version covers both.

**The chat now takes you through the trade, one step at a time**

- **"Step 2 of 4".** Above the message box stands one thing to do, with one big button that sparkles,
  or a line that says there is nothing to do yet and whom you are waiting for.
- **Coin for coin** (you pay in Monero for BLURT, say): copy the address, pay, say "I sent it". The
  seller is asked "Did it arrive?", and his yes brings up the button to send.
- **Bank, PayPal and the like:** the seller shares his payment details and the amount, the buyer pays,
  the seller says that the money is there, then sends the coin.
- **Cash in person:** one of you suggests a place and a time, the other agrees, you count the cash,
  and the coin is sent while you are still together.
- **Who goes first?** The money, unless the seller agrees to go first. If one of you has a shorter
  record, the chat says that this side usually starts. You can ask the other to go first, and "No" is
  the easy answer.
- **The button knows how much to send:** what the money you agreed on is worth, not the order's
  minimum.

**While something is still owed**

- **"Trade complete" and the stars wait** until the BLURT you owe has left your account. The chat says
  so, with the button to send it.
- **Leaving the chat while you still owe something** asks you once whether to do it now.
- **"Your trade is done, rate it"** no longer comes before your BLURT has arrived, or before the money
  has, when the coin went first.
- **An order cancelled after somebody paid** keeps its steps, so that the rest can still be sent.
- **Your order leaves the orderbook** also when you say in these steps that you paid, that the money
  arrived, or that you will meet.

**Also**

- **A link that leads nowhere** now says so in your language, with a way back home. It was a bare "404
  Not Found".
- A review you gave that does not count yet shows the person's picture and name.
- There is no "Share your Blurt account" when you buy BLURT with money: it comes to the account you
  chat with.

---

## Technical notes

### Web app

- `lib/chat/nextStep.ts` (coin for coin) and `lib/chat/moneyGuide.ts` (money) are pure and work out
  the one next step. `TradeStepCard`, `MoneyGuide`, `MoneyDetailsModal`, `SparkleButton` and
  `StepStars` (new) show it. The buttons stand still for whoever asked his device for less motion.
- What the two say in the money steps are plain chat messages, readable in every version of the app
  and read back by their sign in any language (`🏦 `, `📍 `, `👍 `, `✅ `, `🔁 `, `1️⃣ … 2️⃣ …`, `… ✓`).
  They move nothing: the coin is still sent by its owner, from its own window. Only messages about the
  same order count.
- What a partner cannot do with them: put the other in first place (a line that names the other counts
  only as the answer to his own question), set the amount the seller sends (the buyer's figure counts
  once the seller agreed to it), or raise it with a BLURT request of his own (used only when it is
  within 5% of what is owed).
- `twoLegButtons`: a payment that was only told of ("Done") is asked about (`ask_arrived`).
  `chainBlurt.historyReaches`: "no BLURT left" is said only when the history read goes back far enough.
- `lib/trades/moneyOpen.ts` (new): a device's note that the coin came first and the money is still to
  come. It holds back the review prompt and the owner's self-completion; 14 days, swept at sign-out.
- Amounts in the new window are read by `orders/amountInput.ts` like every other amount.
- `routes/+error.svelte` (new).

### Indexer

- `GET /v1/accounts/:account/reviews-due` has `awaiting_blurt`: an order for BLURT whose BLURT never
  moved and whose buyer has not said that it came. No review reminder is sent for it.

### Dependencies

- Development tools only, nothing on a server uses it: js-yaml 4.3.3 (GHSA-2xrw-5p2q-h55j).

### Upgrade notes

- No database migration, no new settings, no consensus change. Upgrade the indexer and the website
  together, as usual.
