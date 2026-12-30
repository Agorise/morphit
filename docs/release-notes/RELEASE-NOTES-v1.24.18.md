# Morphit v1.24.18

**Operators: a normal upgrade, with nothing else to do.** An instance on an older version goes on
listing an order whose owner is already trading on it, until it is upgraded. The dates in the earlier
notes still hold: v1.24.12 or later on every instance by 5 January 2027, 00:00 UTC, and v1.24.15 or
later by 12 January 2027, 00:00 UTC. This version covers both.

**An order leaves the orderbook while you trade on it**

- **Nobody writes to you about an order that is taken.** When you mark your payment as sent in the
  chat, on an order you posted, that order leaves the orderbook at once and reads "In a trade".
- **If the trade falls through**, press "Put back in orderbook" in My orders. It goes back to its old
  place in the list.
- Only the person who posted an order can take it off or put it back. The note on the blockchain says
  that the order is in a trade, never with whom.
- **The chat no longer says "Live"** once both of you have marked your payments as sent. "Paid" still
  waits for the blockchain to show the money, or for the order to be completed.

**Chat**

- **"Mark as sent" becomes "✓ Sent"** on an address you have already paid, with a "Fix receipt" link
  beside it.
- **"Trade complete" leaves the menu** once you have rated the other person.
- The QR icon is on "Show QR", and on "Show QR code" where a listing fee is paid.

**New keys**

- **Your account got new keys in another app?** The same 12 words open Morphit, PalmPay and PeerHub.
  Morphit now says so on every page, with the way to log in again, instead of an error about "a
  different account".
- **Your settings are saved again** after such a change. Until now they silently were not.
- "Unlock" on Post, Edit and My orders asks for your password and brings you back. It used to ask for
  the 12 words.

---

## Technical notes

### Indexer

- `handlers/orderInTrade.ts` (new): `morphit_order_in_trade_v1`, `{permlink, in_trade}`, posting key,
  the order's owner only. It sets `orders.in_trade` and `in_trade_at`. `status` stays `live`, so
  completing, cancelling, editing, reviews, the chat rules, the listing-fee tier and the price feed are
  unchanged; `updated_at` is not bumped.
- Left out of the orderbook, its stream and feeds, the featured strip and the live counts in
  `/v1/stats` (`buildWhereClauses`, `eligibleFeaturedBidsSql`). `/v1/orders/:account` and
  `/v1/conversations/:account` carry `in_trade`; `/v1/orderbook/featured/bids` `order_in_trade`.
- `headTailer.ts`, `orderbookEventBus.ts`: taking an order off reaches open orderbooks from the head
  block, like a cancel. Putting it back is shown by the durable pass only (ADR-0051).
- The assistant server's `get_listing` does not serve such an order.

### Web app

- `lib/orders/inTrade.ts` (new) holds the rule: the owner's own receipt of the last 24 hours, newer
  than his last put-back. `ConversationView.svelte` reads the order afresh before it signs.
  `PutBackButton.svelte` (new) is on My orders and on the order's page.
- `lib/chat/inboxPaid.ts`: one rule for the chat header and the chat list.
- `lib/chat/paidCards.ts` (new), `QrIcon.svelte` (new).
- `lib/blurt/sessionKeyStanding.ts`, `KeysChangedBanner.svelte` (new); `settingsSync.ts` saves again
  over a settings record locked with the account's old key, once the chain confirms that this
  session's key is the account's.
- The explorer names "Order completed" and "Order in a trade".

### Dependencies

- Development tools only, nothing on a server uses them: minimatch 11.0.31 (GHSA-p9q2-3w37-w9wr),
  brace-expansion 5.1.6 and 1.1.22, @isaacs/nonrecursive-glob-match 1.1.14.

### Upgrade notes

- Database migration v82, additive and quick: `orders.in_trade`, `orders.in_trade_at`. Its data step
  also applies in-trade records that reached the instance before it was upgraded.
- No new settings, no consensus change. Upgrade the indexer and the website together, as usual.
