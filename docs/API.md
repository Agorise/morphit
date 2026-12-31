# Morphit public HTTP API

A documented, stable contract over the indexer's `/v1/*` endpoints.
Any Morphit instance you can reach exposes these endpoints — the
hostname changes, the contract doesn't.

This is what powers block explorers, federation aggregators, third-
party clients (CLI tools, mobile apps), and anyone who wants to
read Morphit data without going through the web frontend.

## What we promise

**Stable shape.** Once an endpoint is documented here, response
shapes don't break.  Fields can be ADDED (back-compatible) but not
RENAMED or REMOVED without a version bump (`/v2/...`).

**Stable URL.** Documented endpoints stay at the documented path.
We won't move `/v1/orderbook` to `/v1/orders/list` without leaving
a redirect or deprecation notice in place for 90 days.

**Public + free.** No API key, no signup, no rate-limit-by-account,
no payment.  Just hit the URL.

**Operator-tunable rate limits** (see "Rate limits" below).  Every
operator runs their own instance and sets their own caps; the
defaults below are what you'll find on most instances.

**Read-only.**  Almost every documented endpoint is `GET`.  Writes
happen on the Blurt chain via `custom_json` ops, not via this API.
If your tool needs to write data, it signs a transaction and
broadcasts it to a Blurt RPC node (the web app sends its signed
transactions through its own indexer's `POST /v1/broadcast`; see
`apps/web/src/lib/blurt/sign.ts`). The eight `POST` routes —
`/v1/broadcast`, `/v1/chain/condenser`, `/v1/chain/key-references`,
`/v1/orders/:account/:permlink/view`, `/v1/orders/:account/:permlink/check-fee`,
`/v1/pairing/forward`, `/v1/login-pairing/:pid/deliver` and
`/v1/federation/chat-fast` — accept only `Content-Type: application/json`
(415 otherwise).

**CORS.**  Reads (`GET`/`HEAD`) send `Access-Control-Allow-Origin: *`
and never use credentials, so any web page may read this public data.
Writes carry no `Access-Control-Allow-Origin`, so another website
cannot drive or read them from its visitors' browsers.

## What we DON'T promise

**Specific instance availability.** Any individual Morphit instance
can go down, get blocked in a region, run an old version, or
intentionally rate-limit a noisy client.  Don't pin to one
hostname; instead, query `/v1/instances` to discover the federation
and round-robin against multiple operators.

**Real-time freshness.** The indexer polls Blurt with ~3s block
time but applies blocks in batches.  Your data is at most a few
seconds behind chain head, sometimes more under load.  Endpoints
that need real-time deliver via SSE — see "Streaming endpoints"
below.

**Backwards-compatible operator overrides.** Operators can disable
endpoints (e.g. RSS feeds, SSE streams) per their threat model.
A 404 from one instance might mean "deliberately disabled"; try
another.

---

## Quick start

Pick a Morphit instance.  You can find a directory at any
instance's `/instances` page; for this example we'll use
`https://morphit.example.com` as the base URL.

```bash
# Live orderbook — most popular endpoint
curl 'https://morphit.example.com/v1/orderbook?asset=XMR&side=sell&limit=20'

# Health check
curl 'https://morphit.example.com/v1/health'

# Federation directory — find more instances
curl 'https://morphit.example.com/v1/instances'

# An account's reputation
curl 'https://morphit.example.com/v1/accounts/alice/feedback'
```

All responses are JSON unless explicitly noted (RSS endpoints
return `application/rss+xml`).

## Authentication

None.  Every documented endpoint is open to the public internet:
no API key, no login, no JWT, no signature.

If you need higher rate limits than the operator's default, the
intended path is **run your own indexer**.  The cost (~$5/month
VPS, see `RUN-A-MORPHIT-NODE.md`) is much lower than negotiating
allowlists with a federation of independent operators, and you
get the data closer to source with no rate limits at all.

## Rate limits

Per-IP, per-minute, enforced by the indexer's middleware:

| Tier        | Default      | Endpoints                                         |
|---|---|---|
| `resource`  | 600 req/min  | Single-record lookups, fee quotes                 |
| `list`      | 120 req/min  | Listings, search, history pagination, RSS, the federation directory `/v1/instances`, and CONNECTING to any SSE stream (`/v1/orderbook/stream`, `/v1/chat/:a/:b/stream`, `/v1/chat-activity/:account/stream`, `/v1/instances/stream`) |
| `payment-check` | 30 req/min | `/v1/payment-check` only (its own bucket; not operator-tunable) |

`/v1/health` and `/v1/instance` are not rate-limited (small
responses, no per-request database scan).

Open SSE streams are capped: at most 24 per client and 2,000 per
instance. Past a cap the connect answers `503 {code: "stream_capacity"}`
with `Retry-After: 30`. Visitors arriving over Tor/I2P share one client
identity (the proxy's), so only the instance-wide cap applies to them. The same holds for an untrusted private
proxy that forwards a client address (a proxy the instance wasn't told
about): its address stands for everyone behind it, so only the
instance-wide cap applies — the per-client cap never becomes a cap on the
whole site. A public peer gains nothing by sending forwarding headers.

"Per-IP": behind a reverse proxy the client is read from
`X-Forwarded-For` (the rightmost address not in the trusted-proxy set) —
trusted by default: loopback and Docker's bridge pool `172.16.0.0/12` —
see `MORPHIT_INDEXER_TRUSTED_PROXY_CIDRS` in `OPERATIONS.md`.

Defaults are operator-tunable via `MORPHIT_INDEXER_LIST_RATE_PER_MIN`
and `MORPHIT_INDEXER_RESOURCE_RATE_PER_MIN`.  An instance running
behind a CDN or reverse proxy may also enforce upstream rate limits
that are stricter.

When you hit the limit, the response is `HTTP 429 Too Many Requests`
with a `Retry-After` header (seconds).  Back off.

For aggregator/explorer use cases that do polling, **respect the
list tier of 120/min by polling no more often than every ~500ms
average per endpoint per instance**.  Spread load across multiple
instances if you want higher aggregate throughput.

## Versioning

The path `/v1/...` is the stable contract.  Breaking changes will
introduce `/v2/...` with `/v1/...` remaining available for at
least 12 months after `/v2/...` ships.

The release an instance runs is in `GET /v1/release` and in the
page's own build; `/v1/health` carries `version` only for the
operator's local tools (see below).

---

## Endpoints

### Health & metadata

#### `GET /v1/health`

Tier: none (not rate-limited)

Liveness check — block lag, sync progress and coarse health flags.
The public body:

```json
{
  "status": "ok",
  "chain_head_block": 17234569,
  "indexed_block": 17234567,
  "lag_blocks": 2,
  "lag_blocks_note": "0–30 is normal (~90s behind; Blurt makes a block every 3s)",
  "stale": false,
  "sync": { "behind": false, "pct_complete": 100, "eta_seconds": 0, "eta_utc": null },
  "rpc_ok": true,
  "ipfs_seeding": { "state": "ok" },
  "relay": { "up": true },
  "price_feed": {
    "enabled": true,
    "blurt_fiat": 0.00130526,
    "denomination_fiat": "USD",
    "stale": false
  }
}
```

`status` is `"ok"` (lag below the configured threshold) or
`"degraded"` (lag exceeds it, or the node has no chain head yet).
`stale` is the same check as a boolean. `chain_head_block` is the
most recent block the indexer has seen on its RPC pool;
`indexed_block` the most recent it has fully written; `lag_blocks`
the difference, with `lag_blocks_note` as a human hint. `sync`
reports catch-up progress on a fresh node. `rpc_ok` says whether at
least one configured RPC endpoint is answering. `price_feed`
summarises the display-only fiat price (the same number as
`blurt_price_fiat` on `/v1/listing-fee`); `enabled` is `false` when
the operator turned the feed off.

**Operator-only fields.** When the request carries
`X-Morphit-Local-Health: 1` — which `morphit-ops` sends on the box
itself, and which every public edge strips, so a public caller can
never set it — the body also has `version`, `uptime_sec`,
`rpc_endpoints_healthy` / `rpc_endpoints_total`, `system` (CPU,
memory, disk), `ipfs_seeding.detail`, `price_feed.source`,
`sync.blocks_per_sec`, `price_feeds`, `block_check` and `fastpath`.
Operators who set `MORPHIT_INDEXER_VERBOSE_HEALTH=true` and pass
`?verbose=1` also get a `diagnostics` block (breaker snapshots, queue
depths, the price-manipulation defenses). Both stay off the public
body because they leak below-threshold signal an attacker could use
to time a drain.

Use this endpoint for federation health monitors and uptime
probes.

#### `GET /v1/instance`

Tier: (no rate limit; very small static response)

Per-instance branding and metadata as configured by the operator.

```json
{
  "name": "Acme Morphit",
  "tagline": "Trade in Acme's community",
  "contact_url": "https://acme.example.com/contact",
  "alt_networks": {
    "tor":      "abc123...onion",
    "lokinet":  "abc123.loki",
    "i2p_b32":  "abc123.b32.i2p",
    "i2p_name": "acme.i2p",
    "i2p":      null,
    "ens":      "acme.eth",
    "nostr":    "npub1..."
  },
  "fee_recipient":   "acme-fees",
  "fee_recipient_registered": true,
  "relay_account":   "acme-relay",
  "operator_tag":    "acme",
  "clearnet_eliminated": false,
  "blurt_pictures":  true,
  "treasury":        { "btc": { "…": "…" }, "xmr": { "…": "…" } },
  "seo": {
    "title":       null,
    "description": null,
    "keywords":    null,
    "twitter_site": null
  },
  "chat_link_urls":  { "btc": null, "…": null },
  "disabled_assets": [],
  "disabled_payment_methods": [],
  "operator_matrix_room": "#acme:matrix.org",
  "mcp_url":         null
}
```

Fields are nullable when unset.  Use this to render an instance's
identity in directories and aggregators.

`alt_networks.i2p_b32` and `alt_networks.i2p_name` are the
preferred fields for I2P addresses (b32 hash and human-readable
name respectively).  `alt_networks.i2p` is a deprecated legacy
field kept for one release cycle; it's `null` when either of the
new fields is set.

`alt_networks.ens` is an optional registered ENS `.eth` name
(e.g. `acme.eth`) pointing at the instance, typically via an ENS
contenthash to an IPFS copy of the site.  Display-only — the
indexer does not resolve it; frontends render it as a footer pill
linking to an ENS gateway.

`operator_tag` is the operator-attribution tag written into orders
posted through this instance.  Null on untagged instances.

`fee_recipient` is the BLURT account this site tells its users to pay
the 90% share of a BLURT fee to. `fee_recipient_registered` says
whether the instance's CONFIGURED fees account is in its operator's
on-chain registration (`null`: could not tell). From 1 November 2026
(by block time), while it is verifiably not registered,
`fee_recipient` is the Morphit treasury (`morphit-fees`): the users'
fees go there whole until the operator registers the account. The
configured account itself (`configured_fee_recipient`) is returned
only to the operator's local tools.

`clearnet_eliminated` is the instance's **own claim** that it uses
no clearnet internet (all its private-transport legs pass on its
own checks). Other instances accept it only from an instance
registered at an onion/I2P/Lokinet origin, and nobody verifies it
leg by leg; directories show it with the badge "Zero use of clearnet
internet". The list of failing legs (`clearnet_eliminated_missing`)
is returned only to the operator's local tools.

`blurt_pictures` (v1.23.3) says whether this instance fetches accounts'
Blurt profile pictures for its pages (`GET /v1/avatars/:who`): `false`
on a hidden-only instance, which never reaches clearnet. The web app
offers its "Show Blurt profile pictures" switch only when it is `true`;
absent on older instances (treated as `false`).

`treasury.btc` / `treasury.xmr` are the listing-fee addresses this
node uses; `null` means that fee method is not taken here (an
explicitly empty address setting, an empty explorer list, or — on a
zero-clearnet node, which verifies through onion explorers only — no
onion explorer of that method answering right now; OPERATIONS §40.4a).

`seo.{title,description,keywords}` are optional per-instance SEO
overrides; null means the frontend uses its bundled localized
defaults.  Operators only set these if they want to override the
default page metadata for their instance.

#### `GET /v1/rpc-endpoints`

Tier: `rpc-endpoints` (its own bucket, at the `resource` rate)

How each public Blurt RPC node is doing, as this indexer measures it: the clearnet
nodes (only when the instance reads the chain over clearnet), the built-in hidden nodes
it uses, and the hidden nodes of the signed on-chain RPC directory — never an
operator's own upstreams. The indexer measures the nodes only while this endpoint is
read: each node every 20 s (one retry before a miss counts), from the first read after
a quiet spell until a minute after the last read; with nobody reading, it contacts no
node. The reply comes at once from those measurements, fastest first — after a quiet
spell some may be old (see `checked_at`). `?probe=1` re-measures every node not
measured in the last 10 s (each node at most once per 10 s, whatever the number of
callers) and answers within ~8 s with what has been measured by then.

Each `endpoints[]` row: `url`, `transport` (`clearnet`|`tor`|`i2p`|`local`), `healthy`,
`latency_ms` (null when the last measurement failed or none yet), `consecutive_failures`
(misses in a row; 2 per failed round), `cooldown_ms` (always 0), `failure_reason`
(`timeout`|`tls`|`dns`|`refused`|`network`|`transport_off`|`http`|`rpc_error`|`bad_body`,
or null), `http_status`, `checked_at` (ISO, or null before the first measurement),
optional `name` (directory handle). Top level: `network`, `generated_at`.

#### `GET /v1/witnesses`

Tier: `list`

Every Blurt witness for the `/witnesses` page (v1.23.0), read from the chain at most once a
minute for all callers together (while the chain cannot be read, the last list is served —
its `generated_at` says how old it is). Witnesses that are *producing* (signing key set, a block in
the last 30 days) come first, by `score`; the rest follow by vote rank.

The stars: `score = 5 × time × reliability × lately × version`, `stars` = the score rounded
down to a third. `time` = √(weeks since the witness was created ÷ 104), at most 1 (v1.23.2; was
weeks ÷ 260): full after two years, so past that a witness is judged on how well it does
the job; `reliability` = 1 ÷ (1 + missed blocks per week ÷ 25) (v1.23.2; was ÷ 50); `lately` (v1.23.2) = 1 ÷ (1 + `missed_recent` ÷ 20) —
blocks missed in the last 24 h as this instance counted them, so a witness starting to miss
loses stars the same day and gets them back a day after he stops (1 while `missed_recent` is
null); `version` = 1 on the newest major.minor at least three
producing witnesses run (the chain records whatever version a witness's blocks claim, so one
witness cannot move it), 0.75 a whole version behind. A witness that is not producing has no stars.

Top level: `network`, `generated_at`, `head_block`, `newest_version`, `avatars` (this instance
serves the pictures; always false on a zero-clearnet instance, which reaches no clearnet
host), `max_votes` (30), `producing_window_days` (30), `missed_window_hours` (24).

Each `witnesses[]` row: `owner`, `rank` (vote rank), `url` (the witness's own link, http(s)
only, or null), `created`, `weeks`, `total_missed`, `missed_recent` and `missed_window_hours`
(blocks missed in the last 24 h — or in fewer hours when this instance has watched for less;
null under an hour, or for a witness not producing), `version`, `version_behind`, `votes_bp`,
`needs_bp` (BP more needed to pass the witness one rank up; null for rank 1), `producing`,
`disabled` (signing key cleared), `score`, `stars`, `avatar` (this instance's path to the
picture, or null; only producing witnesses have one).

`missed_recent` comes from this instance's own record: every 10 minutes it writes down each
producing witness's running total of missed blocks (the chain keeps only that total) and keeps
26 hours of them (`witness_missed_samples`, never in a snapshot).

#### `GET /v1/witnesses/votes/:account`

Tier: `list`

Whom `account` votes for: `account`, `votes` (witness names), `proxy` (when set, the account
votes through it and cannot vote itself), `max_votes`. `404` for no such account. Not cached.

#### `GET /v1/witnesses/avatar/:witness`

Tier: `witness-avatar` (its own bucket, at the `resource` rate, so a page of pictures never
holds up a broadcast)

A witness's picture, fetched by **this instance** — the browser never contacts the picture's
host. Only for a producing witness in the current list, only when this instance may reach
clearnet, and only a PNG, JPEG, GIF or WebP (checked by its first bytes; never SVG) of at most
1 MiB and 4096 px a side (read from its header). The fetch has every defence of the
federation probe's (https only, every DNS record public, the connection pinned to it, no
redirects, the body capped); its DNS lookup goes through c-ares with its own timeout (not the
system resolver's shared threads) and counts toward the fetch's 10 s. Cached for a day per
picture URL, a failure for an hour; the `?v=` in the path the list gives changes when the
witness sets a new picture URL. Served with `Cache-Control: public, max-age=3600`,
`X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'`. `404` when
there is no picture to show.

#### `GET /v1/avatars/:who` (v1.23.3)

Tier: `account-avatar` (its own bucket, at the `resource` rate: an orderbook page shows
dozens of accounts)

An account's **Blurt profile picture** (`profile.profile_image` in its `posting_json_metadata`
or `json_metadata`), fetched by **this instance** with every defence of the witness pictures
above (and, when that host fails, the Blurt image proxy's copy); never on a hidden-only
instance. `404` when the account has a **Morphit avatar** — the page shows that one from the
account's profile (`/v1/profiles`), sanitized in the browser; this endpoint never serves the
stored avatar itself — and `404` when there is no picture (the page draws the identicon). The
account's picture URL is read from the chain with the requests of a moment batched into one
`get_accounts` call and kept an hour (so is "no picture"); the witness list's own read is
shared with it. At most 4 fetches run at once and 64 wait; beyond that the answer is `404`
for now (nothing is remembered as failed). Pages ask only after the visitor turned Blurt
pictures on, and only once they know the account has no Morphit avatar. Both the picture and
the `404` are served with `Cache-Control: public, max-age=900`; the picture with
`X-Content-Type-Options: nosniff`.

---

### Orderbook

#### `GET /v1/orderbook`

Tier: `list`

The live orderbook — every verified, non-expired order across the
federation.  This is the most-hit endpoint in the API.

Query parameters (all optional):

| Param            | Type    | Description |
|---|---|---|
| `asset`          | string  | Filter to `BTC`, `XMR`, `BLURT`, `USDT`, `USDC`, `DAI`, `BCH`, `LTC`, `DASH`, `DOGE`, `ZEC`, `ARRR`, `DCR`, `SOL`, `ETH`, `XRP`, `ECX`, `HIVE`, `STEEM`, or `BTS` |
| `asset_network`  | string  | For multi-network assets: USDT → `erc20`/`trc20`/`spl`/`bep20`; USDC → `erc20`/`spl`/`base`/`polygon`; DAI → `erc20`/`polygon`/`base`/`arbitrum`. Only orders on that network; refused for an asset that has one network or not this one |
| `side`           | string  | `buy` or `sell` |
| `fiat_currency`  | string  | ISO-4217, one or more, comma-separated, e.g. `USD` or `USD,EUR` |
| `payment_methods`| string  | comma-separated method keys, e.g. `bank_transfer,paypal` (`payment_method` is accepted as an alias) |
| `location_region`| string  | e.g. `US`, `EU` |
| `langs`          | string  | comma-separated language codes, exactly as written here (case-sensitive): `en`, `es`, `de`, `pl`, `fr`, `it`, `ru`, `fa`, `zh-CN`, `zh-HK`; returns only orders written in one of those languages (orders posted before v1.15.0 carry no language and are left out). Unknown codes in the list are ignored; a list with no known code is a `400`, on this endpoint and on the stream. Given twice, the last one counts |
| `min_trades`     | integer | minimum completed trades of the poster (0–100) |
| `sort`           | string  | `recent` (default), `rating` (by `reputation_score`, highest first, posters without one last), `trades` |
| `limit`          | integer | 1–100, default 50 |
| `cursor`         | string  | opaque cursor from previous response's `next_cursor` |

Response:

```json
{
  "items": [
    {
      "account":          "alice",
      "permlink":         "order-2026-04-25-aaa",
      "side":             "sell",
      "asset":            "XMR",
      "fiat_currency":    "USD",
      "amount_min":       100,
      "amount_max":       1000,
      "price_model":      { "kind": "spread", "percent": 5 },
      "location_region":  "US",
      "payment_methods":  ["cash_in_person", "zelle"],
      "terms":            "...",
      "fee_method":       "blurt",
      "feedback_count":   42,
      "weighted_rating":  4.7,
      "is_new_trader":    false,
      "engagement_24h":   3,
      "created_at":       "2026-04-25T14:23:00Z",
      "updated_at":       "2026-04-25T14:23:00Z",
      "expires_at":       "2026-05-09T14:23:00Z"
    }
  ],
  "next_cursor": "..."
}
```

Notable fields:

- `weighted_rating` excludes feedback flagged by the suspicious-
  reciprocity detector — it's the **trustworthy** rating, not raw
  average.  See `FEES-AND-REWARDS.md` if you need the breakdown.
- `engagement_24h` is the count of distinct accounts who messaged
  the order owner about THIS order in the last 24 hours.  Useful
  for "is this order actually being looked at" signals.
- `is_new_trader` is "fewer than 4 completed, fee-verified trades"
  (the poster's `trade_count`) — flag for the UI to badge
  inexperienced counterparties.
- `fee_method` is one of: `'blurt'` (paid in BLURT — fee split
  90/10 operator/treasury), `'waived_first_buy'` (the user's
  one-time first-buy waiver per ADR-0011), `'btc'` (paid in
  Bitcoin — 100% to treasury), or `'xmr'` (paid in Monero —
  100% to treasury).
- `price_model` is one of: `{kind:'fixed', price:N}` (a flat
  fiat price per unit), `{kind:'spread', percent:N}` (relative
  to current market rate, where `N` is the +/- percentage; 0
  means "market price"), or any other shape — unknown `kind`
  values pass through as-is for forward compatibility, and
  the frontend's `priceModelDisplay.ts` falls back to a
  "Custom price" rendering for them.  Note: an earlier draft
  of this API named these `market_premium`/`premium_pct` and
  `unspecified`; those names never shipped — the code paths
  use `spread`/`percent` and forward-compat respectively.

#### `GET /v1/orderbook/stream`

Tier: `list` for the connect (see "Rate limits" for the stream caps)

Server-Sent Events stream of orderbook changes.  Same filter params
as `/v1/orderbook`. On connect you get one `snapshot` event, then
`order_upserted` and `order_removed` events as the chain moves, and a
`:keepalive` comment every 25 s.

Use for explorers that need real-time orderbook display without
polling.

#### `GET /v1/orderbook/featured`

Tier: `list`

Featured-slot bidders, top 3 by paid bid amount (`max_slots`, the
indexer's hard cap, is echoed in the response).

Each item is `{ order, bid }`.  The `order` is a COMPLETE
`OrderRecord` — identical in shape to a `/v1/orderbook` item,
including the trust signals (`feedback_count`, `weighted_rating`,
the composite `reputation_score`, `is_new_trader` for the 🌱 chip,
`first_trade_at`, `posting_pubkey`), `engagement_24h`,
`asset_network` (a featured USDT order must name its chain) and
`created_at`.  Reputation and engagement come from the SAME
sock-puppet-filtered, time-decayed aggregates the orderbook uses
(`apps/indexer/src/api/reputationJoin.ts`), so the numbers rendered
on a featured card can never disagree with the ones on the same
trader's orderbook card.  `bid` carries `hours_requested`,
`blurt_paid`, `blurt_per_hour`, `effective_at` and `expires_at`.

#### `GET /v1/orders/:account`

Tier: `list`

All orders for a specific account (live + expired + cancelled +
completed), newest first, paged. Useful for "show me alice's
complete order history."

Each item also has `in_trade` (v1.24.18): true while its owner has taken
the order off the public orderbook to trade on it (it stays `live`), and
`in_trade_at`, when that last changed. `/v1/orderbook` leaves such an
order out.

#### `GET /v1/orders/:account/:permlink`

Tier: `list`

One order: `{ "item": { …the /v1/orderbook item shape… } }`, or 404.

#### `GET /v1/orders/:account/sybil_tier`

Tier: `list`

`{ "account", "at", "count" }` — how many orders count toward the
account's listing-fee multiplier now (or `?at=<ISO time>`).

#### `GET /v1/orders/:account/:permlink/views` and `POST …/view`

Tier: `list`

The order view counter. Both are **public and unauthenticated** (no
key, no signature): `POST` adds one view (`application/json`), `GET`
returns `{ "count": <n> }` only. The indexer stores no time and no
viewer for a view. The web app shows the count only to the order's
author; that is a display choice, not access control.

#### `GET /v1/orders/:account/view_counts?permlinks=a,b,…`

Tier: `list`

View counts for up to 100 of the account's orders: `{ "counts": { "<permlink>": <n>, … } }`.

#### `GET /v1/orders/:owner/counterparty_lists?permlinks=a,b,…`

Tier: `list`

For up to 50 of the owner's orders, the accounts that messaged the
owner about each one: `{ "owner", "lists": { "<permlink>": [ { "peer",
"reviewable" } ] } }` (up to 50 per order). `reviewable` is true when
the conversation clears the review bar (2+ messages each way over 15+
minutes, not a flagged pair). This is chat metadata that is public on
chain anyway; note that a `false` on a conversation that otherwise
clears the bar reveals that the pair is flagged.

---

### Reputation

#### `GET /v1/accounts/:account/feedback`

Tier: `list`

All feedback received by `:account`.

```json
{
  "items": [
    {
      "id":                  "12345",
      "reviewer":            "bob",
      "subject":             "alice",
      "rating":              5,
      "comment":             "Smooth trade, would do again",
      "order_permlink":      "order-2026-04-20-xyz",
      "created_at":          "2026-04-22T10:00:00Z",
      "source_trx_id":       "abc123...",
      "suppressed":          false,
      "pair_flagged":        false,
      "has_verified_chat":   true,
      "responses": [
        {
          "responder":  "alice",
          "comment":    "Thanks!",
          "created_at": "2026-04-22T11:00:00Z"
        }
      ]
    }
  ],
  "next_cursor": null
}
```

- `suppressed: true` means the row does not count toward the
  headline rating: the (reviewer, subject) pair is flagged by the
  anti-review-ring signals (`suspicious_reciprocity`,
  `related_accounts`), the review cites no order, or **the reviewer
  has a later order-bound review of this subject and this one is not a
  proven repeat trade**: a reviewer's latest review of a trader counts
  in full, and since v1.23.5 an earlier one counts at half weight when
  its trade is proven (both reviewed each other citing that order, both
  admitted by the same order — its fee paid in BLURT, or a first-buy
  waiver — which its owner completed naming the other, both reviews within
  7 days of the completion) and it is at least 72 hours from the
  reviewer's other counted reviews of the trader (the reputation
  receipt marks the others `superseded_by_later_review`, and shows each
  review's `review_weight` and `proven`). See ADR-0014 / ADR-0038.
- `pair_flagged: true` (v1.23.5) means the pair is flagged by those
  anti-review-ring signals: the one reason reviewing back cannot make
  the row count.
- `order_account` is the owner of the cited order: since v1.23.5 the one
  recorded with the review (the order that admitted it, of those whose fee
  was paid in BLURT or that are a first-buy waiver), else the cited order of
  either party.
- `has_verified_chat: true` means a real two-way conversation
  preceded the review. New reviews without one are rejected
  (`no_verified_counterparty`), so only older rows can show
  `false`.
- `proven_by_transfer: true` (v1.24.12) means the review was admitted by
  a BLURT transfer between the two instead of the chat rule: from
  2027-01-05T00:00:00Z (the v1.24.12 consensus activation time, by block
  time), when the pair talked about the cited order in the chat (at least
  one message tagged with it) but not enough for the chat rule, at least
  50.000 BLURT sent between them in one transfer, either way, stamped at
  or after the order was posted and no later than the review, proves the
  trade, unless the pair is flagged for reciprocity. The same proof
  admits the partner name on `morphit_order_complete_v1`. Such a row
  shows `has_verified_chat: false`.
- `reviewer_reputation` (here) and `subject_reputation` (on
  `/feedback-given`) are the other person's reputation line, so a review
  list can show it beside their name: `count` (reviews counted for the
  score), `weighted_rating` (the raw time-decayed average) and, since
  v1.24.12, `reputation_score`, `trade_count` and `is_new_trader`, the
  same numbers that person's order cards carry (one query, the same joins
  and score function as `/v1/orderbook`). Older indexers send only `count`
  and `weighted_rating`.

#### `GET /v1/accounts/:account/trades`

Tier: `list`

The account's finished trades on either side: completed orders it posted
AND completed orders of others that name it as the counterparty
(`completed_counterparty`), newest trade first (`completed_at`: the
completion op's block time, which only a completed order carries; `updated_at`
also moves on a fee re-check, an attestation or the partner named later),
`{ "items": [ …the /v1/orderbook item shape… ] }`. `?limit=` (default 50,
max 100); no paging (`cursor` is refused). An account this instance blocks
has none; other blocked owners' orders are left out. The profile's "Trade
history" reads this.

#### `GET /v1/accounts/:account/feedback-given`

Tier: `list`

Symmetrical: all feedback authored BY `:account`.  Same row shape
as `/feedback` above.

#### `GET /v1/accounts/:account/reputation-receipt`

Tier: `list`

(v1.24.11) To show a Morphit trader's reputation in another app, see
`docs/INTEGRATING-MORPHIT-REPUTATION.md`.

Everything that goes into `:account`'s published rating, so anyone can
re-derive the score: every review about the account (counted or not),
each one's exclusion reason (`null` when counted), its age, decay weight
and review weight (v1.23.5: 1 for the reviewer's latest review, 0.5 for
an earlier review of a proven, spaced repeat trade, 0 when it does not
count; `proven` says whether its trade is proven), and the formula. The
score's review count is `count_weighted`, the sum of the review weights.
Optional `?as_of=<ISO timestamp>` (default now).

v1.24.10 (ADR-0055 M1 + M2): each row also carries `outside_partners`
(the reviewer's trading partners who are neither this account nor one of
its partners; `null` until the background pass has worked it out),
`ring_factor` (min(1, 0.1 + 0.3 × outside_partners)), `maturity_factor`
(0.5 rising to 1 as the reviewer's account reaches 30 days; 1 for an
account older than this indexer's chain history) and `weight`, what the
review weighs in the score: `review_weight × ring_factor ×
maturity_factor`. `count_weighted` is now the sum of `weight`. The summary
adds `partners` and `independent_partners` (partners who also trade with
someone outside this account's circle; the "Traded with N different
people" line), `reputation_previous_score` (the score from the rows
written 30 days before `as_of` or earlier; `null` when there were none)
and `reputation_rise_capped` (true when the score was held to
`reputation_previous_score + 1`, or 3.0 + 1 with no earlier rows). The
factors are display-only, worked out again every 10 minutes from the
chain-derived rows, so two indexers agree to within one pass.

```json
{
  "account": "alice",
  "as_of": "2026-10-11T12:00:00.000Z",
  "decay_half_life_days": 365,
  "formula": "…",
  "summary": {
    "count_total": 44, "count_included": 42, "count_excluded": 2, "count_weighted": 40.5,
    "trade_count": 47,
    "weight_sum": 38.2, "weighted_rating": 4.7,
    "reputation_score": 91.3, "reputation_base": 88.0, "reputation_bonus": 3.3,
    "reputation_experience_frac": 1, "reputation_recency_frac": 0.9,
    "partners": 31, "independent_partners": 29,
    "reputation_previous_score": 4.6, "reputation_rise_capped": false
  },
  "rows": [
    { "source_trx_id": "…", "reviewer": "bob", "rating": 5,
      "created_at": "2026-09-01T…", "order_permlink": "order-…",
      "age_days": 40, "decay_weight": 0.93, "review_weight": 1, "proven": true,
      "outside_partners": 7, "ring_factor": 1, "maturity_factor": 1, "weight": 1,
      "included": true, "excluded_reason": null }
  ]
}
```

`trade_count` is completed trades (what the 🌱 new-trader mark uses), a
different number from the rating counts. There is no bare
`/v1/accounts/:account` route: the rating and review count come from
`/feedback` above, and each `/v1/orderbook` item carries the poster's
rating and completed trades.

#### `GET /v1/accounts/:account/partners`

Tier: `list`. (v1.24.11, ADR-0055 M3 and M4.)

Who `:account` has traded with: a completed, fee-paid order naming the other
(not a free first-buy waiver), or an order-bound review either way. Pairs
flagged by Signal A (`related_accounts`) or B (`suspicious_reciprocity`) are
left out. Each partner carries the latest rating `:account` gave them and
received from them (null: none). Newest first, at most 500.

```json
{
  "account": "alice",
  "partners": [
    { "account": "bob", "rating_given": 5, "rating_received": 4,
      "last_at": "2026-12-20T18:02:11.000Z" }
  ]
}
```

The web app reads it for "first trade with @peer?" (the chat's safe-trade
note) and for the viewer's circle of trust, which it works out in the browser
(the viewer's partners rated 4+, then their lists: "Rated 4★ or more by N
people you trust"). All of it is public chain data, gathered.
`Cache-Control: no-store`, as for every response that names an account.

#### `GET /v1/accounts/:account/reviews-due`

Tier: `list`. (v1.24.14.)

The account's trades of the last 14 days that the chain shows are done, newest
first, at most 20, with whether each side has sent a review of the other. Done
means: the order was completed naming the partner, or it is an order for BLURT
and the BLURT moved (at least 50 in one transfer) between two people who wrote
to each other about it, or one of them sent a review of the other citing it.
Pairs where either blocked the other, or flagged by Signal B, are left out.

```json
{
  "items": [
    { "peer": "bob", "order_owner": "alice", "order_permlink": "order-1",
      "order_status": "live", "side": "buy", "asset": "BLURT",
      "completed_counterparty": null, "done_at": "2026-12-25T20:01:09.000Z",
      "reviewed": false, "peer_reviewed": true, "blurt_in": 500,
      "nameable": true, "awaiting_blurt": false }
  ]
}
```

`reviewed`: a review was sent, whatever became of it. `blurt_in`: the BLURT
`peer` sent `:account` for it, or `null`. `nameable`: `:account` owns the order
and the indexers would accept `peer` as its partner now. `awaiting_blurt`
(v1.24.19): an order for BLURT whose BLURT the chain has not seen move, and
whose buyer neither completed it naming the seller nor rated him: only the
seller says that it is done, so nobody is asked to rate it. The web app reads it
once a minute while signed in and showing: for the "How did your trade go?"
bar, and to complete the owner's order by itself.

#### `GET /v1/feedback/status?reviewer=&subject=&order_permlink=`

Tier: `resource`

What this indexer did with one review — the `morphit_feedback_v1` op signed
by `reviewer` about `subject` citing `order_permlink` (leave it out for a
review that cites no order). Read from the indexer's own event log; never
cached.

```json
{
  "state": "refused",
  "reason": "order_permlink_not_found_or_unverified",
  "block_time": "2026-10-26T18:11:06.000Z",
  "trx_id": "…",
  "waiting_for_transfer": { "from": "dave", "to": "erin" },
  "rating": 5,
  "comment": null
}
```

- `state: "indexed"` — the review was applied (a later re-send refused as
  `duplicate_feedback` does not change that).
- `state: "refused"` — every such review was refused; `reason` is the newest
  refusal's slug (`order_permlink_not_found_or_unverified`: the order is not
  a valid citation for this pair; `no_verified_counterparty`: no
  substantiated two-way conversation; …).
- `state: "unknown"` — not seen: not broadcast, or in a block this indexer
  has not applied yet. `reason`, `block_time` and `trx_id` are absent.

With `state: "refused"` only:

- `resend_from` — when the same review sent again would now be accepted:
  it was refused with `order_permlink_not_found_or_unverified`, the order
  it cites now admits a review from this pair (a first-buy waiver order
  under the rule in force from the consensus activation time — see below —
  or a paid order, say one completed or verified since), and the pair still
  has the substantiated conversation a review needs (not flagged for
  reciprocity). The value is the time from which a resend counts: the
  activation time (`"2026-11-01T00:00:00.000Z"`) for a review refused before
  it, else the time of the answer. Since v1.24.12 also for a review refused
  with `no_verified_counterparty` that cites an order: once the order admits
  a review from this pair and the pair now has the conversation a review
  needs (or, from 2027-01-05T00:00:00Z, a BLURT transfer between them that
  proves the trade; see below), `resend_from` is the time of the answer.
  Since v1.24.15 also for a first-buy waiver order its owner has not
  completed, when the review would be admitted from 2027-01-12T00:00:00Z on
  (see below): that time while it is ahead, else the time of the answer. The
  owner may complete the order before then, and `resend_from` moves to now:
  ask again now and then. Absent otherwise.
- `waiting_for_transfer` — `{ "from": <partner>, "to": <owner> }` when the
  review was refused with `order_permlink_not_found_or_unverified`, cites a
  first-buy waiver order completed naming this pair (or, from
  2027-01-12T00:00:00Z, one naming nobody whose owner wrote to the other
  about it and whom nobody else has paid), the pair has the
  conversation a review needs, and only the proving transfer is missing:
  `from` has not yet sent `to` at least 50.000 BLURT in one transfer stamped
  at or after the activation time. Once they do, the review can be sent
  again. Never together with `resend_from`.
- `rating` (1–5) and `comment` (a string, or `null` when the review had
  none) — what the refused review said, each present only when it is
  well-formed, so a form can be filled in again.

A first-buy waiver order (`fee_method: waived_first_buy`) is a valid
citation when the order was completed naming the other party and that party
sent the order's owner at least 50.000 BLURT in one transfer, in a block
stamped at or after the consensus activation time (2026-11-01T00:00:00Z) and
no earlier than the one that posted the order (even earlier in that block),
up to and including the review's block (even later in that block). A review
in the very block that posted the order is refused. A transfer before the
activation time never counts: an older trade counts once the partner sends
the owner at least 50.000 BLURT again from then on. Such a review never pays
the welcome bonus.

For a review in a block stamped at or after 2027-01-12T00:00:00Z (v1.24.15),
the owner need not have completed the order. While the order names no partner,
whatever its status, it is a valid citation for the first party who sent the
owner such a transfer (nobody else's is earlier on the chain), if the owner
wrote to that party about the order (a chat message tagged with its permlink)
at or before the review. One free order gives one partner: from the same time
on, a partner the owner names after a review of the first one was admitted does
not count.

`400 bad_request` for a malformed account name or permlink.

---

### Federation

#### `GET /v1/operator-blocks/by-blocked/:account`

Tier: `resource`

Whether `:account` is currently operator-blocked **on this
instance**, and if so by whom and why.  The frontend banner uses
this to tell a signed-in user that their listings are hidden here.

When there is no block:

```json
{ "account": "alice", "blocked": false }
```

When the operator has an active block:

```json
{
  "account": "alice",
  "blocked": true,
  "operator": "acme-operator",
  "reason": "repeated payment-method spam",
  "since_block_num": 17234001,
  "since_trx_id": "a1b2c3...",
  "created_at": "2026-06-01T12:00:00.000Z",
  "updated_at": "2026-06-01T12:00:00.000Z"
}
```

#### `GET /v1/operator-blocks/by-operator/:operator`

Tier: `resource`

Every account `:operator` currently has blocked on this instance
(capped at 10,000 rows).

```json
{
  "operator": "acme-operator",
  "items": [
    {
      "blocked": "alice",
      "reason": "repeated payment-method spam",
      "since_block_num": 17234001,
      "since_trx_id": "a1b2c3...",
      "created_at": "2026-06-01T12:00:00.000Z",
      "updated_at": "2026-06-01T12:00:00.000Z"
    }
  ]
}
```

Both endpoints are **unauthenticated** and the data is
**instance-local**.  Moderation on Morphit is transparent by
design: a blocked user — and anyone else — can see what an
operator has blocked on their instance and the operator's stated
reason, so an operator cannot censor silently.  A block here has
no effect on any other Morphit instance; a user blocked here
remains fully visible everywhere else.

#### `GET /v1/instances`

Tier: `list`

Directory of all known Morphit instances the indexer has probed.

```json
{
  "items": [
    {
      "origin":               "https://acme.example.com",
      "operator_account":     "acmecorp",
      "name":                 "Acme Morphit",
      "tagline":              "Trade in Acme's community",
      "contact_url":          "https://acme.example.com/contact",
      "alt_networks":         { "tor": "...", "lokinet": "...", "i2p": "...", "nostr": "..." },
      "registered_at":        "2025-12-01T00:00:00Z",
      "last_probed_at":       "2026-04-30T14:00:00Z",
      "last_probe_status":    "good",
      "indexed_block":        17234567,
      "chain_lag_sec":        3
    }
  ]
}
```

- `last_probe_status` is one of: `good` (all checks pass), `syncing`
  (the peer is still catching up with the chain), `quiet`
  (live but no recent orders), `stale` (lagging chain), `unreachable`
  (probe couldn't connect), `clearnet_blocked` (unreachable over
  clearnet but the operator signed a Morphit op — any kind — in the
  last ~day: "censored but alive"; not counted toward the 7-day
  prune), `mismatch` (relay account doesn't match what's recorded
  on-chain), `never` (not checked yet — also shown for a peer this
  node cannot ask, e.g. its proxy for that network is down, or the
  peer is clearnet-only and this node is hidden-only).
- `?status=` filters by any of these values.
- The name, tagline, contact and alt addresses a peer reports in its
  own `/v1/instance` are validated like the register op (length,
  type, contact scheme, address shape); the on-chain alt addresses
  win over self-reported ones.

#### `GET /v1/instances/stream`

Tier: `list` for the connect

SSE stream of instance-directory changes: one `snapshot` event, then
`instance_added`, `instance_updated` and `instance_removed` events
(items in the `/v1/instances` shape), and a `:keepalive` comment
every 25 s.

#### `GET /v1/operators`

Tier: `list`

All registered operators on the chain: `{ "operators": [ { account,
tag, display_name, contact_url, registered_at, is_active, fee_account,
stats? } ] }`. `fee_account` is the fees account the operator registered
on chain most recently (`null` if none). `stats` = `{
cumulative_blurt_earned, total_orders_attributed }` (v1.21.8), for every
operator: `cumulative_blurt_earned` is the BLURT that reached the
operator's fees account in Morphit fee payments (listing, first-contact
and featured-slot fees) since inception, computed from chain data alone,
so every node shows the same; `total_orders_attributed` counts the orders
carrying the operator's tag whose fee this node holds as paid (any fee
method, free first orders included) — this node's judgement, so nodes can
differ a little. Both are recomputed in the background (within a minute
of a new fee payment, at least every 10 minutes); `stats` is absent for an
operator not counted yet: one registered since the last count, or every
operator before the first count after the upgrade or a restore, which
waits until the node has caught up with the chain. See
FEES-AND-REWARDS.md, "Auditing per-operator earnings". No query
parameters and no per-tag endpoint — filter client-side. Every account
that has broadcast `morphit_operator_register_v1` is listed: active ones
first, then most orders, then most earned. Distinct from /instances —
operators are the chain identities, instances are the running servers.

---

### Discovery & metadata

#### `GET /v1/listing-fee`

Tier: `resource`

Current listing-fee schedule for this instance.

```json
{
  "base_fee_blurt":              60,
  "feature_fee_blurt_per_hour":  50,
  "quote_ttl_seconds":           300,
  "base_fee_fiat":               0.12,
  "blurt_price_fiat":            0.002,
  "denomination_fiat":           "USD",
  "price_warning":               "NOT-AN-ORACLE: For Morphit UI display only. Do NOT use as oracle."
}
```

`base_fee_fiat`, `blurt_price_fiat`, `denomination_fiat`, and
`price_warning` are present iff the operator has price-feed
integration enabled AND the price is fresh.  If any are missing,
frontends should display BLURT only.

(v1.24.11) With a fresh price, `blurt_price_source` says where it came
from (`cexius`: the median of Cexius's BLURT/USDT trades of the last 24
hours; `blurt_price_feed`: api.blurt.blog; `federated`; `morphit_native`),
and `blurt_price_readings` lists each primary BLURT source's last reading:

```json
"blurt_price_source":   "cexius",
"blurt_price_readings": [
  { "source": "cexius",           "price": 0.0006,     "status": "used" },
  { "source": "blurt_price_feed", "price": 0.00049487, "status": "frozen" }
]
```

`status` is `used` (the price), `standby` (answered, not needed),
`frozen` (left out: its reading has not changed for six hours while
another source's has), `far_apart` or `down` (no answer).

The `denomination_fiat` field tells you which fiat the `_fiat`
numbers are in.  Default `"USD"`; operators in non-USD-native
markets (or hedging against USD erosion) can configure
`"EUR"`, `"GBP"`, `"JPY"`, `"BRL"`, `"CNY"`, `"INR"`, `"RUB"`,
`"AED"`, `"XDR"` (IMF Special Drawing Rights), `"XAU"` (gold
ounces), or any 3-8 character uppercase ticker.  See ADR-0040
for the design.

The `price_warning` field carries a loud NOT-AN-ORACLE warning
(see ADR-0039).  Downstream protocols using the
`_fiat` numbers as oracle input do so against this explicit
recommendation; the price is for Morphit UI display only and is
NOT designed to be cryptoeconomically secure as a price feed for
third-party value-bearing systems.  Use `/v1/price/morphit-native/receipt`
for the full derivation transparency.

> **Renamed fields**: earlier pre-launch builds named the optional fields
> `base_fee_usd` and `blurt_price_usd` (USD hardcoded).  No
> external consumers depend on the old names — the rename
> shipped during pre-launch hardening before any instance went
> live.

`asset_prices_usd` (v1.23.2) is a map of USD per coin for the coins this
instance has a fresh price for, out of every coin but BLURT, BTC, XMR and ECX
(that is ETH, LTC, BCH, DASH, DOGE, ZEC, ARRR, DCR, SOL, XRP, HIVE, STEEM, BTS,
USDT, USDC and DAI), e.g.
`{"ETH": 3005.2, "LTC": 89.5, "USDT": 1.0001}`. It is always USD,
whatever `denomination_fiat` says, and comes from the onion pricenodes
(not for HIVE, STEEM and BTS, which they are not known to quote) plus
(where the instance may reach clearnet) one CoinGecko and one
CryptoCompare request for all coins together. Display only, under the
same NOT-AN-ORACLE warning; a coin without a fresh price is absent, and
the field is absent when no coin has one. eCash (ECX) is never listed.

`quote_ttl_seconds` is how long a frontend should cache its quote
before re-fetching.  The frontend renders fee amounts using this
window; once it elapses, the next page render re-fetches.

The fee-recipient account is NOT on this endpoint; it lives on
`/v1/instance` as the `fee_recipient` field, since it's an
operator-identity property not a fee-schedule property.

#### `GET /v1/chain-fee`

Tier: `resource`

Current Blurt chain `account_creation_fee`.  Read from chain
dynamic global properties, with a configured fallback.

```json
{
  "account_creation_fee_blurt": 100,
  "operation_flat_fee_blurt": 0.05,
  "bandwidth_kbytes_fee_blurt": 0.2,
  "source": "chain"
}
```

`source` is `"chain"` if read from a live RPC, `"fallback"` if all
RPCs are unreachable and we returned the configured default.

`operation_flat_fee_blurt` and `bandwidth_kbytes_fee_blurt` (v1.21.17)
are the network fee every transaction pays from liquid BLURT: one per
operation plus one per kB of the signed transaction. Each is `null` when
the chain could not be read (`source: "fallback"`, asked again within
10 minutes) or when the node read gave more than 1 BLURT (a value that
implausible is not used; browsers then use the chain's known rates).

#### `GET /v1/chain/block-at?time=<ISO-8601 or unix seconds>` (v1.24.12)

Tier: `chain`

The first block produced at or after `time`: the explorer's search takes a
date and time with it. `time` is unix seconds, or an ISO-8601 date and time
that names its zone (`2026-12-22T10:00:00Z`, `…+02:00`); anything else is a
400.

```json
{ "block": 65811712, "block_time": "2026-12-22T10:00:09.000Z", "reads": 6, "after_head": false }
```

Found from the chain head by block headers alone (`get_block_header`), never
by reading blocks in turn: Blurt makes a block every 3 seconds, and a missed
slot only makes blocks later, so each header read gives a hard bound on how
far the answer can be, and the search jumps by the time left over 3 seconds,
then halves the range (after @khrom's article and @drakernoise's reply on
blurt.blog). `reads` counts the header reads (at most 48). `after_head`:
`time` is after the head's, and `block` is the head. An answer more than ten
minutes behind the head never changes and is cached (`immutable`); one near the
head is not. 502 when the Blurt network did not answer.

#### `GET /v1/explorer-market` (v1.24.12)

Tier: `resource`

The two cards under the explorer's search: BLURT's price and the network's
fees, one snapshot every 4 hours for every visitor (a part that could not be
read is tried again 10 minutes later).

```json
{
  "every_hours": 4,
  "price": {
    "value": { "usd": 0.0021, "btc": 2.2e-8, "xmr": 0.0000061, "denomination": "USD" },
    "updated_at": "2026-12-22T08:00:02.120Z",
    "next_update_at": "2026-12-22T12:00:02.120Z"
  },
  "fees": {
    "value": { "operation_flat_fee_blurt": 0.05, "bandwidth_kbytes_fee_blurt": 0.2 },
    "updated_at": "2026-12-22T08:00:01.954Z",
    "next_update_at": "2026-12-22T12:00:01.954Z"
  },
  "price_warning": ""
}
```

`price.value` is this instance's own price feed: BTC and XMR are BLURT's price
over theirs in the same currency; `usd` is given only when the feed quotes in
USD (`denomination`), else `null`. A part's `value` is `null` when it could not
be read; the fees as `GET /v1/chain-fee` reads them.

#### `GET /v1/release`

Tier: `resource`

Latest `morphit_release_v1` op the indexer has seen.  Use for
detecting stale instance bundles.  When the release carries a
chain-pinned `treasury` block it is surfaced here (BTC/XMR
addresses + amounts and the BLURT fee base under
`treasury.blurt.base`) — all public information.  Any Monero
view key on a legacy row is stripped before the response (it is
never stored or served).

#### `GET /v1/fx`

Tier: `resource`

The indexer's cached USD→fiat rate table, so a client can
compute the "$1 USD-equivalent" first-order minimum and other fiat
echoes in the user's LOCAL currency without itself calling an FX
provider. Response: `{ base: "USD", rates: { EUR: 0.92, … },
source, stale, updated_at, currency_count }`. The WHOLE table is
served and the client picks its own currency locally — there is
deliberately no per-currency lookup, so the indexer never learns
which fiat any individual user chose (the same privacy posture as
the server-side FX fetch). `404` when the FX feed is disabled on
the instance (`MORPHIT_INDEXER_FX_FEED_ENABLED=false`). Clients can
then only check a USD amount against the $1 first-order minimum; the
indexer rejects a free first buy whose currency it cannot convert
(`waiver_fiat_unconvertible`) instead of treating the amount as
already-USD (v1.20.0).

#### `GET /v1/profiles/:account`

Tier: `list`

Single account's public profile (display name, avatar, BLURT-media
URL, optional Nostr pubkey).  404 if the account has never broadcast
a `morphit_profile_v1` op.  Reads cleanly even from a Morphit-naive
account (returns 404, not an error — the account just doesn't have
a Morphit profile yet).

#### `GET /v1/profiles?accounts=alice,bob,carol`

Tier: `list`

Batch profile lookup.  Up to 100 accounts per request, comma-
separated.  Every requested account the indexer knows — from its
profiles or from its accounts table — comes back; one that has not
set a Morphit profile has `display_name`, `json_metadata`,
`source_block_num` and `updated_at` null and carries its
`posting_pubkey` (null when not indexed).  A name neither table
knows is absent (no 404, since some-found-some-not is the common
case).  Since v1.21.21 an account with a profile but no accounts
row is returned too (it used to be left out).  Use this for orderbook
rows and feedback lists — N+1 single-account lookups are how clients
used to flood the API.

Caching: served under `/v1`, the answer is `Cache-Control: no-store` —
a request that names accounts is never stored (VT3-6, the security
middleware).  The route itself would send
`public, max-age=90, stale-while-revalidate=60` for a batch in which
every requested account has a profile and `no-store` otherwise; that
value applies only where the route is served without the middleware.

#### `GET /v1/instance/payment-methods`

Tier: `list`

This instance's payment-method additions (ADR-0021).  Operators
extend the global picker with region-specific methods (PromptPay,
PIX, etc.) by broadcasting `morphit_payment_method_addition_v1`
ops; this endpoint returns the active set for the instance you
queried.  Different instances will return different sets — that's
the federation working.

```json
{
  "additions": [
    {
      "key": "@instance:promptpay",
      "name": "PromptPay",
      "description": "Thai instant retail payments…",
      "category": "online",
      "url": "https://www.bot.or.th/en/our-roles/payment-systems/PromptPay.html"
    }
  ],
  "generated_at": "2026-04-29T00:00:00.000Z"
}
```

#### `GET /v1/stats`

Tier: `list`

An aggregate-only network summary, for P2P aggregators — nothing per account:

```json
{
  "network": "morphit",
  "generated_at": "2026-10-11T12:00:00.000Z",
  "orders": { "active": 31, "total": 412 },
  "trades": { "completed_total": 188, "completed_30d": 19 },
  "assets": { "supported": ["BLURT", "BTC", "XMR"], "with_active_orders": 7 },
  "fiat_currencies": { "with_active_orders": 9 }
}
```

`orders.active` uses the public orderbook's own rule (live, fee verified, not
expired). A completed trade is one pair of traders per order cited by a review:
a trade reviewed by both sides counts once; the same order traded with another
person counts again. `completed_30d` counts such trades with a review in the last
30 days.

#### `GET /v1/activity/volume`

Tier: `list`

Aggregate trading-activity stats for the Morphit instance.

```json
{
  "window_7d":  [ { "asset": "BTC", "trade_count": 12, "estimated_volume": 0.42 },
                  { "asset": "XMR", "trade_count": 8,  "estimated_volume": 23.0 } ],
  "window_30d": [ { "asset": "BTC", "trade_count": 47, "estimated_volume": 1.9 } ],
  "window_90d": [ { "asset": "BTC", "trade_count": 132, "estimated_volume": 5.6 } ],
  "generated_at": "2026-10-11T12:00:00.000Z"
}
```

Notes: the asset list is dynamic — new tradable assets added to the
canonical registry appear here automatically. USDT, USDC, and DAI are
each reported as a single rollup; per-network breakdown is not
exposed in this endpoint (see `/v1/orderbook?asset=USDT&asset_network=trc20`
or `/v1/orderbook?asset=USDC&asset_network=base` or
`/v1/orderbook?asset=DAI&asset_network=polygon` for per-network
filtering on the live orderbook).

**Trade count semantics:** orders whose poster received a review
citing them. An order counts once however many reviews it got
(both parties, or several counterparties). `/v1/stats` counts
differently: one per pair of traders per order.

**Volume caveat:** the feedback row carries the order_permlink but
not the actual filled amount.  Volume is computed as
`(amount_min + amount_max) / 2` per completed order — clearly
labeled "estimate."  Real volume could be anywhere in the
amount-range or even outside it.  Don't quote these numbers as
"the volume Morphit did" — quote them as "a midpoint estimate."

#### `GET /v1/attestor-eligibility/:account`

Tier: `list`

Per-account: is this account currently eligible to attest a
BTC/XMR fee? Returns `{ account, phase, eligible, reason,
loyalty_blurt, age_days, missing_loyalty_blurt, days_until_eligible }`,
where `reason` is `loyalty`, `age` or `both` when eligible, and
`insufficient_loyalty_and_young_account`, `insufficient_loyalty`,
`young_account` or `account_not_found` when not. `loyalty_blurt`
counts only BLURT that reached the canonical treasury.

Public read so operator-monitoring tools can verify their
attestor pool stays healthy.

#### `GET /v1/stranger-fee-quote`

Tier: `list`

Quote the stranger-message fee a sender would owe to message a
specific recipient (Finding H layer-2 admission gate).  Query
params: `?sender=X&recipient=Y`. Returns the BLURT amount and
the fee-recipient account.

Public read so unauthenticated previews work — a sender about to
write their first message to a stranger needs to know the fee
before any signing happens.

### Trade payments

#### `GET /v1/payment-check`

Tier: `payment-check`

Has a trade's BTC, XMR, HIVE or STEEM payment reached the seller's
address, with how much, and how deep? In a crypto-for-crypto trade the seller shares an
address in the chat and the buyer records the payment there; the
seller's screen polls this while the payment confirms. The browser asks
only its own instance; the instance asks the block explorers it uses
for BTC / XMR listing fees, in the same order and over the same
transport (onion / I2P explorers first over Tor / I2P, clearnet ones
only where clearnet is allowed and only when those cannot answer; a
Tor/I2P-only node never asks a clearnet explorer).

**HIVE and STEEM (v1.24.0).** `asset=hive|steem`, `txid` (40 hex),
`address` (the seller's account name: 3-16 characters, parts of at least 3
between dots; no `tx_key`) and `memo` (the memo of the seller's ask, 6-32 of
a-z0-9; optional, refused for BTC / XMR). The
instance asks that chain's API nodes by transaction id
(`MORPHIT_INDEXER_HIVE_PAYMENT_NODES`: HAfAH's `/transactions/<id>`,
`/headblock` and `/sync-status`; `MORPHIT_INDEXER_STEEM_PAYMENT_NODES`:
JSON-RPC `condenser_api.get_transaction`, `get_dynamic_global_properties`
and `get_block_header`), and two operators must agree on the block and the
amount. `amount` counts the `transfer` operations of that transaction to the
account in the coin itself (never HBD / SBD, a power-up, savings or escrow;
a transfer from the account to itself pays nothing), and with `memo` only
those carrying it: one that reached the account with another memo adds
`memo_mismatch: true` to a `found` answer. `confirmations` is the
depth from the head, and reaches `required_confirmations` only once the
block is irreversible (a few seconds on Hive, about a minute on Steem);
`tx_time` is the block's time. Clearnet only: a Tor/I2P-only node answers
`unavailable`. A confirming answer is reused for 5 s, `not_found` for 6 s.

Query: `asset=btc|xmr`, `txid` (64 hex), `address` (a mainnet address of
that asset, checksum checked), and for XMR only `tx_key` — the
transaction key the wallet shows for the sent transaction, as shown: 64
hex, or, when the transaction has additional keys (a subaddress among
several destinations), the main key followed by one key per output, 64
hex each (at most 17 keys: the main key and one per output, a transaction having at most 16). Required for XMR, refused for BTC;
surrounding whitespace is ignored. The key is checked by this instance
against the raw transaction, which the explorers are asked for by its
txid alone: neither the key nor the address is ever sent anywhere
(v1.21.17; a txprove explorer's tx-key proof would need both). Anything else, a parameter twice, or a malformed
value → `400 bad_request` (the message never repeats the input).

```json
{
  "asset":                  "btc",
  "txid":                   "<the txid, lowercase>",
  "status":                 "found",
  "amount":                 "0.00025",
  "confirmations":          1,
  "tx_time":                "2026-10-26T11:50:00.000Z",
  "required_confirmations": 3,
  "checked_at":             "2026-10-26T12:00:00.000Z",
  "age_seconds":            0
}
```

- `status`: `found` — the explorers agree the transaction exists;
  `not_found` — they positively answered "no such transaction" (for XMR
  this includes an explorer refusing the key); `unavailable` — no agreed
  answer (explorers down, disagreeing, or still being asked). An HTML or
  captcha page is never taken as "not found".
- `amount`: what the transaction pays to `address`, in coin units, as a
  decimal string — `"0"` when nothing in it goes there (another address,
  or an XMR key that proves nothing for it), and `"0"` for a BTC
  transaction that spends from `address`: that is the address owner's
  own spend, and its output back to the address is change, not a
  payment. (XMR has no such case: an input does not show the address it
  spends from, and the buyer cannot hold the key of the seller's own
  transaction.) For XMR it is proven with the tx key, here. `null` unless
  `found`.
- `confirmations`: `0` = in the mempool; a lower bound, never more than
  any agreeing explorer allows — BTC: 0 if any of them still has it in
  the mempool, else from the latest block height they report and the
  lowest tip height among them (1 when any of them gives no tip); XMR: the
  least they report (a source that cannot tell earns no agreement and
  another is asked). `null` unless `found`.
- `tx_time`: the time (ISO) of the block that holds the transaction —
  the earliest the agreeing explorers that have it in a block give (BTC
  `status.block_time`; XMR the block timestamp), even when another still
  has it in its mempool (then `confirmations` is 0) — but only when their
  times agree: within 2 hours of each other, and none older than 2 hours
  while another has it in its mempool. Otherwise `null` and
  `tx_time_disputed: true` (one explorer's made-up time must not date a
  payment; the seller is told it cannot be checked here). `null` too when
  every agreeing explorer has it in the mempool or none gives a block time,
  and unless `found`. The seller's screen refuses a payment mined before
  the address was shared, and does not take a mined payment
  (`confirmations` above 0) whose `tx_time` is `null` as seen. Absent from
  instances before v1.21.17.
- `checked_at`: when the explorers gave this answer. It can be older
  than the request: an answer is reused for 15 s while confirming (10 min
  once 3 deep, 30 s for `not_found`, 15 s for `unavailable`; 30 s while
  confirming before v1.23.4), a stale one is served while it is
  re-checked (since v1.23.4 after waiting up to 3 s for that re-check,
  whose answer then comes back instead), and a re-check that gets no
  answer keeps the last verdict for up to 30 min.
- `age_seconds` (v1.23.2): seconds since `checked_at`, by the instance's
  clock, so a browser whose own clock is off can still tell how old the
  answer is. The web app says "last checked N minutes ago" on a payment
  not confirmed yet whose answer is 2 minutes old or more. Absent from
  older instances (then no age is shown).

Agreement: the instance's BTC / XMR quorum
(`MORPHIT_INDEXER_BTC_MIN_SUCCESSFUL_RESPONSES` /
`MORPHIT_INDEXER_XMR_MIN_SUCCESSFUL_RESPONSES`, default 2), as for a
listing fee, counted in distinct explorer operators: one operator's
onion, I2P and clearnet addresses (runbtc's onion and I2P explorers,
mempool.space's onion and clearnet site) are one answer. A set of
explorers that holds fewer operators than the quorum never agrees —
`unavailable`, never `found` or `not_found`. A rate-limited (429),
failing (5xx), timed-out or unreachable explorer is no answer:
`unavailable` unless enough others agree; `not_found` needs a quorum of
explicit "no such transaction" answers and no explorer finding it. A
request waits at most 5 s for a first answer, then
answers `unavailable` while the explorers are still being asked — poll
again. At most 8 explorer rounds run at once for new questions, plus 4
more kept for questions asked before (a seller's next poll), and
120 start per minute, instance-wide; one client has at most 2 rounds of its
own running (4 for the one key that stands for every Tor/I2P visitor);
every round is stopped after 90 s. Past any of these a new question is
`unavailable`. The answer
is `Cache-Control: no-store`; nothing about a request is logged or
stored in the database.

Display-only: it tells the seller what the explorers see. It is not a
settlement guarantee — the seller decides when to release.

---

### RSS feeds (alternative format)

The 50 most recent live, fee-verified orders, built with the
orderbook's own filter rules, served as RSS 2.0 (`.xml`), Atom 1.0
(`.atom`) or JSON Feed 1.1 (`.json`):

- `GET /rss/orderbook.{xml,atom,json}` — the global feed
- `GET /rss/orderbook/by-asset/<asset>.{xml,atom,json}` — orders that
  sell, pay in or accept that asset (as the orderbook page shows them)
- `GET /rss/orderbook/by-account/<account>.{xml,atom,json}` — one
  account's listings

The global and by-asset feeds take the optional filters `side`,
`fiat_currency`, `location_region` (matched as a substring),
`payment_methods`, `min_trades` (completed trades) and `langs`;
expired orders are dropped. A filtered feed URL encodes the
subscriber's criteria, so the bare URL is the least revealing.

### Streaming endpoints

SSE (Server-Sent Events) streams for real-time data:

- `GET /v1/orderbook/stream` — orderbook deltas
- `GET /v1/instances/stream` — federation directory deltas
- `GET /v1/chat/:a/:b/stream` — chat messages between two accounts
  (only the two accounts can usefully consume this; ciphertext
  delivered as-is)
- `GET /v1/chat-activity/:account/stream` — GLOBAL (all-conversations)
  activity pings for one account, so the inbox list + notification
  badges update sub-second without per-conversation streams. Emits
  `chat_activity` with `{"peer", "order", "inbound", "at"}` ONLY — the
  other account, the order the thread is about (`""` for none, `null` from
  the durable path), whether the message was received, and the message's
  time in milliseconds (its block time, or the sender's signed time): on a
  replay, and since v1.24.1 on a live ping too; `null` on the durable path
  and from an indexer older than v1.24.1). No ciphertext, header,
  or message id (privacy: metadata is on-chain-public; content stays
  end-to-end encrypted and is re-fetched same-origin on the ping). On
  connect, recent messages the account missed are replayed first, then a
  `ready` event signals the stream is live.

The server does not support `Last-Event-ID` resume: on reconnect a
client gets a fresh `snapshot` (orderbook, directory) and should
re-fetch anything it missed. Keep-alive comments arrive every 25 s.

---

### Intentionally undocumented endpoints

Several `/v1/*` routes are deliberately omitted from this
document because they require client-side cryptographic context
to be useful:

- **`/v1/chat-identity`**, **`/v1/conversations`**,
  **`/v1/chat-read-state`**, **`/v1/chat-admission`** — chat
  metadata and ciphertext. You can't decrypt without the
  recipient's chat private key, derived from their posting key.
  Documented internally in `apps/web/src/lib/chat/`.
- **`/v1/blocks`** — chat blocklist mutations. Each
  `morphit_block_v1` op is signed by the blocker; reads are
  per-account-self.
- **`/v1/login-pairing`** — the QR-pair handshake endpoint
  used by ADR-0022's desktop-mediated paired-readonly sessions.
  Pairing is intentionally a closed loop between a desktop
  client and its phone; documenting the protocol publicly would
  invite confusion about whether arbitrary third parties can
  initiate it (they shouldn't).
- **`/v1/pairing`** — `GET /v1/pairing/target?origin=` and `POST /v1/pairing/forward`: the phone's
  same-origin half of cross-instance QR sign-in (ADR-0022, v1.20.0 amendment). The forward carries one
  sealed pairing delivery to `/v1/login-pairing/<pid>/deliver` on a registered directory instance and
  nowhere else; it is not a general relay.
- **`/v1/compare`** — `GET /v1/compare/orderbook?origin=` (v1.20.2): the /compare page's
  same-origin way to see another instance's orderbook. This indexer fetches the first page
  (`/v1/orderbook?limit=100`) of a registered directory instance over its registered addresses and
  returns `{status, origin, items, indexed_block, next_cursor}` (the `/v1/orderbook` shape) rebuilt from validated fields; an
  unregistered origin is refused (`unknown_instance`). Cached 30 s per instance; it is not a
  general relay.
- **`/v1/account`** and **`/v1/chain`** — the web app's chain reads, relayed by this
  indexer so the browser never contacts an RPC node for them: an account's balance, keys and
  history (`GET /v1/account/:account/history?from=&limit=`), whether this instance's low-balance
  top-up would refill it (`GET /v1/account/:account/topup` → `{account, eligible, threshold_blurt,
  amount_blurt, cooldown_until, scan_every_minutes}`, v1.24.10; database only, no RPC read), the block explorer's reads and
  `POST /v1/chain/condenser` / `POST /v1/chain/key-references`, and the release check's
  `POST /v1/chain/agreed` (body `{method, params}`: only `get_account_history` of `morphit` with
  `[morphit, -1, 100 | 10000]`, answered with `[the newest morphit_release_v1 entry]` or `[]`, and
  `get_block` `[n]` for the block an agreed history named in the last ten minutes, answered with
  `{block_id, transactions: [that release's transaction]}`; anything else 400. Answered only when
  two RPC operators of the pool agree on that entry or that transaction, else 502; one read is
  shared by every visitor and kept from when it settles — a minute for history, ten for a block,
  30 s for a failure — so no per-visitor ceiling applies beyond the `/v1/chain` resource tier; a
  visitor waits at most 45 s, then 503 with `Retry-After: 30` while the read goes on). A history page larger than a
  reply of that `limit` may be is refused with 413 `reply_too_large` (ask for fewer entries), and
  a busy indexer answers 503 `history_busy` with `Retry-After` (wait, then ask the same page
  again). Pages over 1,000 entries are not hedged across nodes.

If you have a genuine third-party use case for any of these,
open an issue and we'll consider promoting it to a documented
endpoint.

---

## Self-hosting

If you're building a serious aggregator or block explorer, run your
own indexer.  See `RUN-A-MORPHIT-NODE.md` for the setup walkthrough.

You'll get:
- No rate limits (the public ones are for unknown clients)
- Faster response times (data closer to your application)
- Independence from any single operator's uptime
- Full RSS / SSE access without nginx proxy fiddling

This is genuinely the right answer for high-volume use cases.

## Versioning policy

- **Adding a field** to a response: not breaking.  Aggregators
  should ignore unknown fields.
- **Removing a field**: breaking.  Requires `/v2/...`.
- **Renaming a field**: breaking.
- **Changing a field's type** (string → number, etc.): breaking.
- **Adding a new endpoint**: not breaking.
- **Changing rate-limit defaults**: not breaking, but operators
  may notice.

We'll publish breaking-change notices in `morphit_release_v1` ops
on chain (so any indexer can detect that downstream consumers of
the API need to update).

## Reporting issues

API bugs / inconsistencies / docs errata:
- Open an issue at git.agorise.net/agorise/morphit
- Or ask in the public Matrix room `#agorise:matrix.org`

Security issues affecting the API go ONLY by private Matrix DM to
`@agorise:matrix.org` — see `SECURITY.md`. Never in an issue.
