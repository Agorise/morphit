# Morphit v1.24.16

**Operators: a normal upgrade, with nothing else to do.** The dates in the earlier notes still hold:
v1.24.12 or later on every instance by 5 January 2027, 00:00 UTC, and v1.24.15 or later by
12 January 2027, 00:00 UTC. This version covers both.

**Pay in a shop with your phone.** Shops that use PalmPay show a code at the till.

- **Scan to pay.** Open your wallet, tap "Scan to pay" and point the camera at the shop's code. You
  see the shop, the amount, the tip and what it is worth. Type your password, and it is paid. Shop and
  tip go in one payment.
- **The price is held while a fuse burns down.** When it is out, nothing is sent, and you scan the
  shop's new code.
- **No camera?** Copy the bill from the shop's page and paste it.
- The "Shop's sticker" button is there already, but greyed out. It comes in a later version.
- **A bill you have paid says so.** Open the same bill again and you see "Already sent" with the
  receipt, not a Send button.

**Nobody pays twice because of a bad connection.**

- If the answer to a payment gets lost, Morphit now looks on the blockchain until it knows. "Try
  again" appears only when it is certain that nothing was taken. This holds for shop payments, Send,
  "Pay now" in chat, listing fees, Featured spots and first-message fees.

**Chat and trades**

- **Every coin amount says what it is worth**, in USD and in the order's own currency: "≈ 500 INR
  (5.90 USD)".
- **"Pay in BLURT"** is there on orders that also take cash, Zelle and the like, with the right amount
  filled in.
- **"Highest rated first" sorts by the score you see on the cards.**
- **Your score no longer jumps when a review comes in** and falls back minutes later.

**Wallet**

- On a phone: three round buttons, "Scan to pay", "Send" and "Export P&L". "Top up BLURT" is gone; when
  your BLURT runs low, a line says where to get more.

---

## Technical notes

### Web app

- `lib/blurt/paymentQr.ts` (new): reads `blurt:<shop>?amount=…&memo=…&tip=<account>:<part>&expires=…`.
  The code is untrusted: every transfer is shown, both accounts are checked on chain, and a code that
  is not sound is refused. `expires` goes by the chain's clock and caps the transaction's expiration.
- `lib/blurt/sendOnce.ts` (new): one signed transaction, handed in again while it is valid. "Not sent"
  is said only after every block that could hold it was read (`/v1/chain/block/:num`), because some
  nodes keep no transaction index and call a payment that landed unknown.
- `payOnce.ts` (new): the same for operations that carry a fee. `unclearPayments.ts` (new): a payment
  without a clear answer is asked about first when the same payment is opened again.
- `shopBill.ts`, `/pay` (new): a bill from a shop's page, the clipboard or the share menu. It stands
  after the `#` and never reaches a server. The shop's page opens in a new tab without a referrer. On
  the login page a waiting bill can be copied into the app the customer uses.
- `stickerReader.ts` (new): a shop's NFC sticker. Switched off (`STICKERS_ENABLED`) until it was tried
  with a real one.
- `paidBills.ts` (new): the last 50 bills paid from this browser, swept at sign-out.
- `openPaymentLeg` (`chat/cryptoLegs.ts`), `UsdValue.svelte`, `chat/orderRate.ts`. A payment in another
  coin than the order's own never completes such an order by itself, and a receipt that names no order
  counts for none.

### Indexer

- `sort=rating` goes by `reputation_score` (`reputationScoreSql`), with a new page cursor; an old one
  starts from the top (docs/API.md).
- A review's display weights are worked out as it is recorded (`workOutPairTrust`), not only at the
  ten-minute pass. Display only: no consensus rule reads them.

### Build

- A web build without `SOURCE_DATE_EPOCH` gave its pages and its app two versions, so no JavaScript
  started. Releases set it and were never affected.

### Upgrade notes

- No database migration, no new settings, no consensus change. Upgrade the indexer and the website
  together, as usual.
