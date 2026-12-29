# Morphit v1.24.17

**Operators: a normal upgrade, with nothing else to do.** The dates in the earlier notes still hold:
v1.24.12 or later on every instance by 5 January 2027, 00:00 UTC, and v1.24.15 or later by
12 January 2027, 00:00 UTC. This version covers both.

**Meet the trader.** An order's page now opens with a card about the person behind it.

- **A larger picture in a green ring**, the name, the stars and the number of trades, and below them
  the trader's own **short bio**.
- No short bio yet? Write one in Settings. It then stands on each of your orders' pages.

**Chat**

- **"Trade complete" waits for a trade.** The menu offers it once both of you have written twice, or
  as soon as something says a trade took place, such as a receipt or BLURT that moved.
- **The money and address buttons share one line** on a computer when there is room.
- **An envelope and a truck** mark "Share mailing address" and "Record shipment".

**Wallet**

- **"Scan to pay" is there on tablets too**, and on a phone held sideways. A computer with a mouse has
  no Scan button, as before.
- The "Shop's sticker" button is still greyed out. It comes in a later version.

**Persian**

- The @ stands in front of usernames on order cards and order pages.

---

## Technical notes

### Web app

- `OrderPosterIdentity.svelte`: `large` and `bio`, used by the order page. The bio is the profile's
  `short_bio`, which the indexer limits to 128 characters and checks both when it is written and when
  it is read. It is drawn as plain text in its own direction (`bdi`), as is the name.
- `RatingChip.svelte`, `TradeRepCluster.svelte`: `large`, one text size up.
- `trades/tradeDone.ts`: `offersTradeComplete`. The other signs are a completed order and either
  side's review. While part of the chat's history is unread or could not be read, the option is
  offered, so that a finished trade never lacks it.
- `ConversationView.svelte`: the button row is `max-w-5xl`. `EnvelopeIcon.svelte`, `TruckIcon.svelte`
  (new); the truck turns around in right-to-left languages.
- `MyBalanceCard.svelte`, `SendBlurtModal.svelte`: the scan buttons go by the pointer from 640 px up
  (`pointer-fine:hidden`), and always show below that.

### Upgrade notes

- No database migration, no new settings, no consensus change. Only the website changed. Upgrade the
  indexer and the website together, as usual.
