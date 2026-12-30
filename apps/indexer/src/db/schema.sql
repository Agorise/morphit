-- Morphit indexer — canonical schema
--
-- Migration v1. On a fresh database the runner applies this whole file
-- in one transaction and records versions 2..36 as subsumed (they were
-- collapsed into it before launch). The file ALSO carries a section for
-- every later migration (v37 onward, each headed `-- ─── vNN`), so a
-- fresh install has the current schema after this one file; the runner
-- then applies v37.. as usual, which must therefore be idempotent. An
-- existing database never re-runs this file — it gets each new version
-- from migrations.ts. Keep the two in step (schema-migration-coverage
-- smoke, schemaDrift, and the v66 upgrade test check it).
--
-- The original per-version files are archived under
-- apps/indexer/src/db/historical/ — kept for archaeology, never
-- read by the runtime migration runner.
--
-- If you need to know what each version did, see
-- apps/indexer/src/db/migrations.ts — every Migration entry has a
-- `description` field listing what that version added.
--
-- ────────────────────────────────────────────────────────────────


-- ─── v1 (initial schema) ────────────────────────────────────────────
-- Morphit indexer — schema v1
-- Applied by src/db/migrations.ts on first boot.
-- See docs/adr/0008-phase3b-indexer-architecture.md for the design rationale.

-- ─── Schema version tracking ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS schema_migrations (
    version INT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    description TEXT NOT NULL
);

-- ─── Indexer progress tracking ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS indexer_state (
    id INT PRIMARY KEY CHECK (id = 1),
    last_applied_block BIGINT NOT NULL,
    last_applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    chain_id TEXT NOT NULL,
    -- (v70) The last block whose BLURT transfers were recorded as first-trade
    -- evidence (waiver_trade_transfers): kept in step with last_applied_block
    -- by this version. NULL or behind means blocks were applied without it (an
    -- older version, before an upgrade or after a rollback) — the poller then
    -- refuses to go on if any such block is stamped at or after the activation
    -- time (waiverEvidenceGuard.ts).
    waiver_evidence_through_block BIGINT
);

-- ─── Event log: every morphit op we've seen ─────────────────────────
-- Append-only. Never updated, never deleted. Audit surface + basis
-- for materialized-view rebuilds.
CREATE TABLE IF NOT EXISTS ops (
    block_num BIGINT NOT NULL,
    trx_in_block INT NOT NULL,
    op_in_trx INT NOT NULL,
    block_time TIMESTAMPTZ NOT NULL,
    trx_id TEXT NOT NULL,
    signer TEXT NOT NULL,
    op_id TEXT NOT NULL,
    payload JSONB NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('applied', 'rejected')),
    reject_reason TEXT,
    PRIMARY KEY (block_num, trx_in_block, op_in_trx)
);
CREATE INDEX IF NOT EXISTS ops_signer_idx ON ops (signer, block_num DESC);
CREATE INDEX IF NOT EXISTS ops_op_id_idx ON ops (op_id, block_num DESC);

-- (v70) GET /v1/feedback/status looks up one reviewer's reviews of one
-- subject citing one order. Partial, so chat and every other op of the signer
-- are not in it; the expressions are the ones the query uses, character for
-- character (api/feedbackStatus.ts), or the planner cannot use it. In
-- schema.sql it sits with the ops table, not in the v70 section, which other
-- workspaces' smokes run on their own (without an ops table).
CREATE INDEX IF NOT EXISTS ops_feedback_status_idx
    ON ops (signer, (payload->>'subject'), (COALESCE(payload->>'order_permlink', '')))
    WHERE op_id = 'morphit_feedback_v1';

-- ─── Profiles ──────────────────────────────────────────────────────
-- Latest profile per account. Replaced in place by new profile ops;
-- full history lives in the `ops` table.
CREATE TABLE IF NOT EXISTS profiles (
    account TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    json_metadata JSONB NOT NULL,
    source_block_num BIGINT NOT NULL,
    source_trx_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
);
-- ILIKE-friendly index for display name lookup.
CREATE INDEX IF NOT EXISTS profiles_display_name_idx
    ON profiles (LOWER(display_name));

-- ─── Orders ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS orders (
    account TEXT NOT NULL,
    permlink TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    asset TEXT NOT NULL,
    fiat_currency TEXT NOT NULL,
    amount_min NUMERIC,
    amount_max NUMERIC,
    price_model JSONB NOT NULL,
    location_region TEXT,
    payment_methods TEXT[] NOT NULL,
    terms TEXT,
    -- 'expired' is allowed but never written: expiry is decided at read
    -- time from expires_at (and 'completed' arrives in a later section).
    status TEXT NOT NULL CHECK (status IN ('live', 'cancelled', 'expired')),
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ,
    PRIMARY KEY (account, permlink)
);
-- Partial index tuned for the orderbook read path.
CREATE INDEX IF NOT EXISTS orders_live_idx
    ON orders (status, asset, side, updated_at DESC)
    WHERE status = 'live';
CREATE INDEX IF NOT EXISTS orders_account_idx ON orders (account, updated_at DESC);

-- ─── Feedback ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS feedback (
    id BIGSERIAL PRIMARY KEY,
    reviewer TEXT NOT NULL,
    subject TEXT NOT NULL,
    rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment TEXT,
    order_permlink TEXT,
    created_at TIMESTAMPTZ NOT NULL,
    source_trx_id TEXT NOT NULL UNIQUE,
    -- One review per (reviewer, subject, order). If order_permlink is
    -- NULL we still constrain (reviewer, subject) — Postgres NULL
    -- semantics in UNIQUE require special handling; using a partial
    -- unique index for the NULL case.
    UNIQUE (reviewer, subject, order_permlink)
);
CREATE UNIQUE INDEX IF NOT EXISTS feedback_reviewer_subject_null_order_idx
    ON feedback (reviewer, subject)
    WHERE order_permlink IS NULL;
CREATE INDEX IF NOT EXISTS feedback_subject_idx ON feedback (subject, created_at DESC);
CREATE INDEX IF NOT EXISTS feedback_reviewer_idx ON feedback (reviewer, created_at DESC);

-- ─── Feedback responses ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS feedback_responses (
    id BIGSERIAL PRIMARY KEY,
    feedback_id BIGINT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
    responder TEXT NOT NULL,
    comment TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    source_trx_id TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS feedback_responses_feedback_id_idx
    ON feedback_responses (feedback_id, created_at DESC);

-- ─── Releases ──────────────────────────────────────────────────────
-- Every release-discovery op, whether the signature validates or not.
-- `valid = true` means signed by the pinned MORPHIT_OFFICIAL_POSTING_PUBKEY.
CREATE TABLE IF NOT EXISTS releases (
    id BIGSERIAL PRIMARY KEY,
    version TEXT NOT NULL,
    hash_manifest JSONB NOT NULL,
    endpoints JSONB NOT NULL,
    signature TEXT NOT NULL,
    source_block_num BIGINT NOT NULL,
    source_trx_id TEXT NOT NULL UNIQUE,
    signer TEXT NOT NULL,
    valid BOOLEAN NOT NULL,
    created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS releases_valid_idx
    ON releases (valid, created_at DESC)
    WHERE valid = true;

-- ─── Chat messages (ciphertext only) ──────────────────────────────
-- The indexer stores opaque ciphertext; only the two participants
-- can decrypt it with their memo keys.
CREATE TABLE IF NOT EXISTS chat_messages (
    id BIGSERIAL PRIMARY KEY,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    header JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    source_trx_id TEXT NOT NULL UNIQUE
);
-- Canonical-order index so /v1/chat/a/b and /v1/chat/b/a hit the
-- same index.
CREATE INDEX IF NOT EXISTS chat_pair_idx ON chat_messages (
    LEAST(sender, recipient), GREATEST(sender, recipient), created_at DESC
);

-- ─── Record this migration ────────────────────────────────────────
INSERT INTO schema_migrations (version, description)
VALUES (1, 'initial schema')
ON CONFLICT (version) DO NOTHING;

-- ─── v2 ────────────────────────────────────────────
-- Morphit indexer — migration v2.
--
-- Adds the fee verification + self-trade detection tables per
-- ADR-0009. See docs/adr/0009-phase3c-order-posting.md for the
-- architectural rationale.

-- ─── fee_transfers ────────────────────────────────────────────────
-- Every BLURT transfer op targeting the fee-collection account that
-- we've observed. Rows are append-only; we never rewrite them even
-- if an order they're attached to is later cancelled (the transfer
-- itself was still real).
--
-- memo_permlink is parsed from transfer memos matching
-- `morphit-fee:<permlink>`; NULL when the memo doesn't parse,
-- which means someone sent BLURT to the fee account without
-- specifying an order. We index those too for operational
-- visibility (did someone accidentally send fees? an audit needs
-- the record).
CREATE TABLE fee_transfers (
    id             BIGSERIAL PRIMARY KEY,
    block_num      BIGINT NOT NULL,
    trx_in_block   INTEGER NOT NULL,
    op_in_trx      INTEGER NOT NULL,
    block_time     TIMESTAMPTZ NOT NULL,
    trx_id         TEXT NOT NULL,
    sender         TEXT NOT NULL,
    amount_blurt   NUMERIC(18, 3) NOT NULL,
    memo           TEXT NOT NULL,
    memo_permlink  TEXT, -- parsed from `morphit-fee:<permlink>`, NULL if unparseable
    UNIQUE (block_num, trx_in_block, op_in_trx)
);

-- fee_transfers is an audit record: every fee transfer is written here,
-- and nothing reads it at run time (fees are verified from the block's
-- own operations). The index serves manual audit lookups.
CREATE INDEX fee_transfers_permlink_idx ON fee_transfers (sender, memo_permlink)
    WHERE memo_permlink IS NOT NULL;

-- Listing all fees paid by one account (for Sybil counting).
CREATE INDEX fee_transfers_sender_time_idx ON fee_transfers (sender, block_time DESC);

-- ─── orders.fee_status ────────────────────────────────────────────
-- One of:
--   unverified  — default on insert; the handler hasn't checked yet
--                 (current block doesn't contain a fee transfer we
--                  could match; set when the fee could arrive later
--                  in a subsequent handler run)
--   verified    — a matching transfer with the expected amount was
--                 observed in the same transaction
--   missing     — no matching transfer in the same transaction
--   underpaid   — a matching transfer exists but the amount is
--                 below the tolerance band
--
-- Only 'verified' orders are served by the orderbook endpoint.
ALTER TABLE orders ADD COLUMN fee_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (fee_status IN ('unverified', 'verified', 'missing', 'underpaid'));

-- Partial index for the orderbook's hot query: only verified
-- live orders appear in the public orderbook.
CREATE INDEX orders_verified_live_idx
    ON orders (asset, side, updated_at DESC)
    WHERE status = 'live' AND fee_status = 'verified';

-- ─── related_accounts ─────────────────────────────────────────────
-- Self-trade Signal A — two accounts flagged as likely belonging
-- to the same person based on creation + timing patterns.
-- Bidirectional: (a, b) and (b, a) are stored as a single row with
-- account_a < account_b lexically.
CREATE TABLE related_accounts (
    account_a       TEXT NOT NULL,
    account_b       TEXT NOT NULL,
    detected_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reason          TEXT NOT NULL, -- e.g. 'same_creator_close_timing'
    evidence        JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (account_a, account_b),
    CHECK (account_a < account_b)
);

CREATE INDEX related_accounts_b_idx ON related_accounts (account_b);

-- ─── suspicious_reciprocity ───────────────────────────────────────
-- Self-trade Signal B — two accounts exchanging many mutual
-- high-star reviews in a short window with no other counterparties.
-- Same bidirectional (a, b) canonical-order convention.
CREATE TABLE suspicious_reciprocity (
    account_a       TEXT NOT NULL,
    account_b       TEXT NOT NULL,
    detected_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    mutual_review_count INTEGER NOT NULL,
    avg_rating      NUMERIC(3, 2) NOT NULL,
    PRIMARY KEY (account_a, account_b),
    CHECK (account_a < account_b)
);

CREATE INDEX suspicious_reciprocity_b_idx ON suspicious_reciprocity (account_b);

-- ─── v3 ────────────────────────────────────────────
-- Morphit indexer — migration v3.
--
-- Adds the accounts table per ADR-0009 §5, needed to support
-- Signal A (related-accounts detection). We record one row per
-- Blurt account whose `account_create`-family op we observe while
-- indexing. Accounts that predate our startBlock never get a row,
-- which means they're never candidates for Signal A — acceptable,
-- since the signal is about *new* accounts sharing a creator.
--
-- `first_activity_at` is populated lazily: initially NULL when we
-- record the creation op, then set the first time we see a morphit
-- op (profile, order, feedback, etc.) from this account. This
-- two-phase population lets the detector find pairs whose
-- creation timing AND first-Morphit-activity timing are both
-- close.

CREATE TABLE accounts (
    name                TEXT PRIMARY KEY,
    creator             TEXT NOT NULL,
    -- Block metadata for the account_create op that introduced
    -- this account. Used to find accounts created in close
    -- temporal proximity by the same creator.
    created_block_num   BIGINT NOT NULL,
    created_block_time  TIMESTAMPTZ NOT NULL,
    created_trx_id      TEXT NOT NULL,
    -- First observed morphit-op time for this account. NULL
    -- until we see such an op. Indexed for Signal A's
    -- temporal-proximity query.
    first_activity_at   TIMESTAMPTZ
);

-- Creator-grouped queries are the Signal A hot path.
CREATE INDEX accounts_creator_idx ON accounts (creator, created_block_time);

-- For looking up an account's creator when it posts an order.
-- (The primary-key lookup already covers this, but keeping the
-- pattern explicit.)

-- For Signal A's temporal-proximity predicate on first activity.
CREATE INDEX accounts_first_activity_idx
    ON accounts (first_activity_at)
    WHERE first_activity_at IS NOT NULL;

-- ─── v4 ────────────────────────────────────────────
-- Morphit indexer — migration v4.
--
-- Extends the schema for Phase 4 sub-phase 4a (MVP of ADR-0011
-- dynamic fee model + ADR-0010 key custody implementation).
--
-- Four additions, all additive (no ALTER ... DROP, no data
-- rewrites):
--   1. accounts.first_buy_waived_at — tracks one-time use of
--      the free first-BUY-order waiver per account.
--   2. accounts.first_trade_complete_at — triggers the delayed
--      welcome bonus. Set when the first counterparty feedback
--      submission on an order this account posted lands.
--   3. relay_pending_transfers — queue of BLURT transfers the
--      relay should broadcast on its next active-key session.
--      Populated by the indexer when trigger conditions are met.
--      Drained by the relay.
--   4. witness_fee_history — observed history of the Blurt
--      chain's account_creation_fee. Appended when the witness-
--      fee poller observes a change. Used for auditing the
--      dynamic-fee model's behavior over time.
--
-- The account_loyalty table for cumulative BLURT tracking
-- (ADR-0011 sub-phase 4c) is NOT added here. It arrives in
-- migration v5 when the loyalty rewards actually ship.

-- ─── 1 + 2: accounts columns ───────────────────────────────────
-- first_buy_waived_at: NULL means the account has not yet used
-- its free first BUY order. When the order handler processes an
-- order with fee_method='waived_first_buy' and all preconditions
-- pass, it sets this to the block time. Subsequent attempts see
-- the non-NULL value and reject.
ALTER TABLE accounts
    ADD COLUMN first_buy_waived_at TIMESTAMPTZ;

-- first_trade_complete_at: NULL means no counterparty feedback
-- has yet identified this account as a trade participant. When
-- a morphit_feedback_v1 op from a counterparty (not the account
-- itself) is processed against one of this account's orders,
-- the dispatcher sets this to the block time AND writes a row
-- to relay_pending_transfers so the welcome bonus goes out.
ALTER TABLE accounts
    ADD COLUMN first_trade_complete_at TIMESTAMPTZ;

-- Index for the "is this user a new trader?" query. The sprout
-- icon on orderbook rows filters on this.
CREATE INDEX IF NOT EXISTS accounts_new_trader_idx
    ON accounts (name)
    WHERE first_trade_complete_at IS NULL;

-- ─── Orders.fee_method ────────────────────────────────────────
-- ADR-0011: each order records how its listing fee was paid.
-- Default 'blurt' for back-compat with ADR-0009 rows. BTC/XMR
-- values are reserved for sub-phase 4b but allowed by the CHECK
-- so a single ALTER TABLE doesn't need to be revisited then.
ALTER TABLE orders
    ADD COLUMN fee_method TEXT NOT NULL DEFAULT 'blurt'
    CHECK (fee_method IN ('blurt', 'waived_first_buy', 'btc', 'xmr'));

-- ─── 3: relay_pending_transfers queue ─────────────────────────
-- The relay holds the only active key. The indexer identifies
-- users who should receive bonus transfers (welcome bonus,
-- dust refill, loyalty milestones in the future) and writes
-- rows here. On its next active-key session (typically the
-- same passphrase-at-boot window the operator opens for weekly
-- ACT minting, per ADR-0010), the relay selects unbroadcast
-- rows, signs the transfers, and marks them broadcast.
--
-- kind='liquid' → transfer op (plain BLURT transfer).
-- kind='vesting' → transfer_to_vesting op (power-up BLURT to
-- BP in the recipient's account).
--
-- reason is free-form text but has common values:
--   'welcome_bonus_liquid'       10 BLURT welcome
--   'welcome_bonus_vesting'      10 BP welcome
--   'dust_refill'                1 BLURT low-balance refill
--   'signup_dust'                the starter BLURT at account creation (4 since v1.21.13)
--   'loyalty_milestone_vesting'  BP reward at milestone
-- The relay doesn't interpret reason — it's purely for audit.
CREATE TABLE IF NOT EXISTS relay_pending_transfers (
    id              BIGSERIAL PRIMARY KEY,
    recipient       TEXT NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('liquid', 'vesting')),
    amount_blurt    NUMERIC NOT NULL CHECK (amount_blurt > 0),
    reason          TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL,
    broadcast_at    TIMESTAMPTZ,
    broadcast_trx_id TEXT,
    -- If a broadcast attempt fails, we record the error and
    -- leave the row unbroadcast so the next session retries.
    last_error      TEXT,
    last_error_at   TIMESTAMPTZ,
    error_count     INTEGER NOT NULL DEFAULT 0
);

-- Partial index tuned for the relay's "give me all the
-- pending work" query. Orders by created_at so the oldest
-- queued transfer goes out first (FIFO fairness).
CREATE INDEX IF NOT EXISTS relay_pending_transfers_unbroadcast_idx
    ON relay_pending_transfers (created_at)
    WHERE broadcast_at IS NULL;

-- ─── 4: witness_fee_history ───────────────────────────────────
-- Record the chain's account_creation_fee each time the poller
-- observes a change. First row is written at indexer startup
-- (baseline). Subsequent rows only on value changes. This table
-- is append-only; rows are never updated or deleted.
CREATE TABLE IF NOT EXISTS witness_fee_history (
    observed_at                     TIMESTAMPTZ NOT NULL PRIMARY KEY,
    account_creation_fee_blurt      NUMERIC NOT NULL CHECK (account_creation_fee_blurt >= 0),
    -- Context: why the observation was recorded. 'initial' =
    -- first observation at indexer start; 'change' = value
    -- changed from previous observation. The poller only writes
    -- on 'initial' or 'change' — not on every poll.
    observation_kind TEXT NOT NULL CHECK (observation_kind IN ('initial', 'change'))
);

-- ─── v5 ────────────────────────────────────────────
-- Morphit indexer — migration v5.
--
-- Extends the schema for Phase 4 sub-phase 4b (multi-asset fee
-- verification via morphit_fee_attest_v1 and pending_external
-- fee_status).
--
-- Two changes, both additive:
--   1. orders.fee_status CHECK constraint extended to include
--      'pending_external' and 'verified_by_attestation'.
--   2. New fee_attestations table recording each observation of
--      a morphit_fee_attest_v1 op. Two distinct-account rows on
--      the same order trigger the verified_by_attestation flip
--      (enforced in the handler, not by schema).

-- 1. Extend orders.fee_status. Postgres can't modify a CHECK in
-- place; drop and re-add. The re-add validates existing rows —
-- safe because the new values are strictly additive.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_fee_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_fee_status_check CHECK (
    fee_status IN (
        'unverified',
        'verified',
        'missing',
        'underpaid',
        'pending_external',
        'verified_by_attestation'
    )
);

-- 2. fee_attestations: one row per morphit_fee_attest_v1 op we've
-- applied. Used by the handler to count distinct attestors on
-- an order and decide whether to promote its fee_status.
--
-- Uniqueness: (order_account, order_permlink, attestor) prevents
-- the same account from attesting twice. An attestor CAN be the
-- order poster, but the handler enforces that at least one
-- attestation must come from a DIFFERENT account before the
-- order flips — two rows from the same attestor would never do
-- that anyway, but uniqueness guarantees we don't silently count
-- duplicates.
CREATE TABLE IF NOT EXISTS fee_attestations (
    id BIGSERIAL PRIMARY KEY,
    order_account TEXT NOT NULL,
    order_permlink TEXT NOT NULL,
    attestor TEXT NOT NULL,
    observed_in_block BIGINT NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    trx_id TEXT,
    UNIQUE (order_account, order_permlink, attestor)
);

-- Index for the handler's "count attestations on this order"
-- read. Not strictly needed for correctness (the UNIQUE index
-- already covers the lookup) but makes the EXPLAIN plan
-- obvious.
CREATE INDEX IF NOT EXISTS fee_attestations_order_idx
    ON fee_attestations (order_account, order_permlink);

-- ─── v6 ────────────────────────────────────────────
-- Morphit indexer — migration v6.
--
-- Sub-phase 4c: loyalty BP milestones.
--
-- Three additions, all additive:
--   1. account_loyalty — one row per account, tracks cumulative
--      BLURT fees paid and last milestone reward triggered.
--   2. account_loyalty_milestones — audit row per milestone
--      triggered, with UNIQUE (account, milestone_blurt) so
--      re-processing never double-rewards.
--   3. relay_pending_transfers — extended to support
--      kind='delegation' and a nullable amount_bp column for BP
--      delegations (since BP is denominated differently from
--      liquid/vesting BLURT).

-- 1. account_loyalty — materialized aggregation of verified
-- BLURT fees. Updated by the order handler atomically with
-- each order that lands with fee_status='verified' and
-- fee_method='blurt'. Rows are created lazily on first fee.
CREATE TABLE IF NOT EXISTS account_loyalty (
    account TEXT PRIMARY KEY,
    cumulative_blurt_paid NUMERIC NOT NULL DEFAULT 0
        CHECK (cumulative_blurt_paid >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. account_loyalty_milestones — one row per milestone crossed
-- by each account. UNIQUE constraint guarantees the handler's
-- "try to record, ignore unique violation" idempotency pattern.
-- The milestone_blurt column uses the exact numeric threshold
-- (100, 500, 2000, 10000) — this is the canonical identifier.
CREATE TABLE IF NOT EXISTS account_loyalty_milestones (
    id BIGSERIAL PRIMARY KEY,
    account TEXT NOT NULL,
    milestone_blurt NUMERIC NOT NULL,
    bp_rewarded NUMERIC NOT NULL CHECK (bp_rewarded > 0),
    triggered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    triggered_in_block BIGINT NOT NULL,
    UNIQUE (account, milestone_blurt)
);

-- 3. Extend relay_pending_transfers to support delegations.
-- Postgres can't modify a CHECK in place; drop + re-add.
-- The re-add validates existing rows, which all have
-- kind IN ('liquid', 'vesting') per 4a, so validation passes.
ALTER TABLE relay_pending_transfers
    DROP CONSTRAINT IF EXISTS relay_pending_transfers_kind_check;
ALTER TABLE relay_pending_transfers
    ADD CONSTRAINT relay_pending_transfers_kind_check CHECK (
        kind IN ('liquid', 'vesting', 'delegation')
    );

-- amount_blurt has a CHECK amount_blurt > 0 which we keep; for
-- delegation rows we add amount_bp as the canonical amount field
-- and set amount_blurt = 0 sentinel. Since amount_blurt's CHECK
-- is > 0, we need to relax that too — switch to ≥ 0.
ALTER TABLE relay_pending_transfers
    DROP CONSTRAINT IF EXISTS relay_pending_transfers_amount_blurt_check;
ALTER TABLE relay_pending_transfers
    ADD CONSTRAINT relay_pending_transfers_amount_blurt_check CHECK (
        amount_blurt >= 0
    );

-- Add amount_bp column for delegation rows. NULL for
-- liquid/vesting rows (we could add a CHECK that kind + amount
-- fields are consistent, but the relay's broadcast code is the
-- single source of truth and a malformed row would fail to
-- broadcast rather than corrupt state).
ALTER TABLE relay_pending_transfers
    ADD COLUMN IF NOT EXISTS amount_bp NUMERIC
        CHECK (amount_bp IS NULL OR amount_bp > 0);

-- For delegation rows we need to know an optional "cap" — the
-- BP amount to delegate TO (absolute level), since BP delegations
-- SET the level rather than add. The relay uses this directly.
-- For milestone rewards, the cap equals amount_bp (start from
-- zero); if we later implement re-delegations after an earlier
-- reward, the relay needs to SET the new cumulative cap, not
-- just the increment.
-- Deferred: for 4c we always SET amount_bp directly because
-- previous rewards are recorded in account_loyalty_milestones
-- and we can compute the cumulative cap at queue time. No
-- schema change needed for now.

-- ─── v7 ────────────────────────────────────────────
-- Morphit indexer — migration v7.
--
-- Phase 5b — operator incentives: data-layer scaffolding.
--
-- This migration lands the shape-stable parts of Phase 5b: the
-- tables that will hold operator identities and their earnings
-- tallies. The op handlers that will populate them (registration
-- op, referrer-tracking op, payout op) are gated on ADR-0013
-- resolution and NOT part of this migration.
--
-- Why land the tables now, before ADR-0013 is accepted? Two
-- reasons:
--   1. The column set here covers only policy-independent
--      attributes: who the operator is, what tag they use, when
--      they registered, what they've earned in aggregate. The
--      open questions (fee amount, split percentage, pull vs
--      push) determine *rules that operate on these rows*, not
--      the row shape itself.
--   2. Shipping the tables early lets the /operators directory
--      page be tested end-to-end (with zero rows) without having
--      to land the whole feature at once.
--
-- If ADR-0013 ultimately chooses a drastically different model
-- (e.g., operators as SBTs minted on another chain), these tables
-- become dead code — but the cost is cheap: two empty tables and
-- three indexes. No data migration headache.

-- 1. operators — one row per registered operator. The natural
-- key is the Blurt account that registered; `tag` is a display/
-- attribution label (chosen by the operator, subject to ADR-0013
-- Q5's registry-governance rules once those exist).
--
-- Columns whose presence is shape-stable:
--   account: the Blurt account owning the operator identity.
--   tag: a short unique handle used in referrer tracking. The
--        UNIQUE constraint enforces the collision-free invariant
--        regardless of how disputes are resolved by policy.
--   display_name: human-readable name for the directory page.
--   contact_url: operator's contact URL (their own site, an
--                onion service, an @username on social, etc).
--   registered_in_block: chain block where registration
--                        completed; lets an indexer reconcile
--                        or replay if state is lost.
--   is_active: always TRUE — no op sets it false. Readers filter
--              on it so a future suspension needs no row delete.
--
-- Columns deliberately NOT included (gated on ADR-0013):
--   registration_fee_paid_blurt: depends on Q1
--   referrer_mechanism_version: depends on Q2
--   fee_split_percent_override: depends on Q3
CREATE TABLE IF NOT EXISTS operators (
    account TEXT PRIMARY KEY,
    tag TEXT NOT NULL,
    display_name TEXT NOT NULL,
    contact_url TEXT,
    registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    registered_in_block BIGINT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    -- Unused: nothing writes or reads it (always '{}').
    extras JSONB NOT NULL DEFAULT '{}'::JSONB,
    UNIQUE (tag)
);

-- Index for directory-page sort (recently-registered first) and
-- is_active filtering.
CREATE INDEX IF NOT EXISTS operators_active_registered_idx
    ON operators (is_active, registered_at DESC);

-- 2. operator_earnings — running tally of per-operator revenue.
-- Updated by the indexer as orders land that carry a tag
-- attribution (referrer mechanism from ADR-0013 Q2). Shape is
-- stable because the *fact* of a running tally per operator is
-- independent of how the tally is sourced.
--
-- Rows are created lazily on first attributed order — an operator
-- with zero earnings has no row here, which keeps "total registered"
-- (operators rowcount) distinct from "has earned anything".
CREATE TABLE IF NOT EXISTS operator_earnings (
    account TEXT PRIMARY KEY REFERENCES operators(account) ON DELETE CASCADE,
    cumulative_blurt_earned NUMERIC NOT NULL DEFAULT 0
        CHECK (cumulative_blurt_earned >= 0),
    total_orders_attributed BIGINT NOT NULL DEFAULT 0
        CHECK (total_orders_attributed >= 0),
    last_payout_at TIMESTAMPTZ,
    last_payout_blurt NUMERIC
        CHECK (last_payout_blurt IS NULL OR last_payout_blurt >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. operator_registration_events — audit trail of all
-- registration-adjacent ops. Separate from operators so that
-- reconstitution from the event log (rebuild-materialized mode)
-- is natural. This is the table the indexer handler will INSERT
-- into; operators + operator_earnings are derived from this
-- table per the class-2 materialization pattern.
--
-- kind vocabulary is open-ended for forward-compat with ADR-0013:
--   'register': operator came online
--   'deactivate': operator suspended/offboarded
--   'reactivate': operator returned
--   'tag_changed': operator changed display tag (subject to policy)
-- Additional kinds land without a migration once decided.
CREATE TABLE IF NOT EXISTS operator_registration_events (
    id BIGSERIAL PRIMARY KEY,
    account TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::JSONB,
    observed_in_block BIGINT NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS operator_registration_events_account_idx
    ON operator_registration_events (account, observed_at DESC);

-- ─── v8 ────────────────────────────────────────────
-- Migration v8 — recorded no-op (kept for migration-numbering continuity).
--
-- Originally introduced in Phase 5c to scaffold the chat_messages
-- table with an order_permlink-scoped design.  By the time chat
-- shipped (post-ADR-0014 sub-Q resolutions), the design had pivoted
-- to general-purpose DM and chat_messages was defined in schema.sql
-- (the v1 base) with a different column set and a UNIQUE
-- source_trx_id dedupe constraint.  schema-v25.sql later added back
-- order_permlink as nullable.
--
-- Rather than retroactively delete this file (which would shift
-- every subsequent migration number), v8 stays as a recorded no-op.
-- Pre-launch we have no deployed instances — see the backlog item
-- "collapse migration history" for the v1.0.0 cleanup.
SELECT 1;

-- ─── v9 ────────────────────────────────────────────
-- Morphit indexer — migration v9.
--
-- Phase 5 item 5: featured-slot auction.
--
-- A "featured" slot is an order the user has paid extra BLURT to
-- surface above the normal orderbook results. Mechanics (chosen
-- for MVP simplicity):
--
--   - Continuous auction; at any moment at most 5 concurrent
--     slots are active.
--   - Bidders sign `morphit_feature_bid_v1` ops whose payload
--     names a target order_permlink and an `hours_requested`
--     value. They accompany the op with a transfer of
--     (feature_fee_blurt_per_hour × hours_requested) BLURT to
--     @morphit-fees.
--   - The indexer records every bid. When ranking slots at
--     query time, the top 5 non-expired bids by
--     (blurt_paid / hours_requested) win. Ties break by
--     earliest block_time_at (first-bidder wins ties).
--   - The featured order surfaces on the homepage and at the
--     top of /orderbook with a badge. No other site behavior
--     changes — the same trading rules apply.
--
-- Why this shape over alternatives:
--   - First-price-sealed-bid auctions need a committed
--     tallying window; they're elegant in theory but require
--     users to coordinate around auction boundaries. Rolling
--     continuous is trader-friendly.
--   - Dutch auctions (falling price over time) are engaging
--     but add a "when do I bid?" cognitive tax. MVP prefers
--     transparency — anyone can see the current bottom bid
--     and beat it.
--   - Per-slot fixed prices (tier-A at 100 BLURT/hr, tier-B
--     at 50 BLURT/hr, etc.) create artificial scarcity that
--     auction mechanics handle more honestly.

-- featured_slot_bids — append-only audit log of every bid op.
-- A rejected bid (fee mismatch, expired order, etc.) does NOT
-- land here; rejections go to event_log like every other op.
CREATE TABLE featured_slot_bids (
    bid_id BIGSERIAL PRIMARY KEY,
    bidder TEXT NOT NULL,
    order_permlink TEXT NOT NULL,
    hours_requested INT NOT NULL CHECK (hours_requested >= 1 AND hours_requested <= 168),
    -- Total BLURT paid for this bid. Denormalized from the
    -- associated transfer op (referenced by trx_id) for
    -- constant-time rank sort without a join.
    blurt_paid NUMERIC(20, 3) NOT NULL CHECK (blurt_paid > 0),
    -- Derived at insert time for the rank sort. Denormalized
    -- because "price per hour" is the queried predicate.
    blurt_per_hour NUMERIC(20, 6) NOT NULL,
    -- When the bid takes effect. Always block_time_at of the
    -- op — featured slots start immediately and are not
    -- pre-schedulable.
    effective_at TIMESTAMPTZ NOT NULL,
    -- effective_at + (hours_requested * INTERVAL '1 hour').
    -- Denormalized so "active now" predicate is a single
    -- column comparison instead of arithmetic.
    expires_at TIMESTAMPTZ NOT NULL,
    -- Transaction id of the op; unique index ensures a replayed
    -- op doesn't double-credit a bidder.
    trx_id TEXT NOT NULL UNIQUE,
    block_num BIGINT NOT NULL,
    block_time_at TIMESTAMPTZ NOT NULL,
    -- Cancelled means the bidder rescinded (future feature);
    -- for MVP always FALSE.
    cancelled BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- anti-snipe extension tracking.
    -- When a new bid arrives that would push someone out of the
    -- top-MAX_SLOTS, AND any current top-MAX_SLOTS bid expires
    -- within SNIPE_WINDOW_MINUTES, those expiring bids get their
    -- expires_at extended by SNIPE_EXTENSION_MINUTES.  Cap at
    -- MAX_EXTENSIONS to prevent indefinite auction-drag.
    --
    -- extension_count: how many times this bid's expires_at has
    --   been extended.  When it reaches MAX_EXTENSIONS the bid
    --   stops being extendable.
    -- last_extended_at: audit-trail timestamp of the most recent
    --   extension, useful for operators investigating disputes
    --   ("did my bid really get extended at 3am?").  NULL if
    --   never extended.
    extension_count INT NOT NULL DEFAULT 0
        CHECK (extension_count >= 0 AND extension_count <= 100),
    last_extended_at TIMESTAMPTZ
);

-- Order-permlink foreign key is intentionally NOT declared here —
-- at MVP we want bids against orders that have since been
-- cancelled or expired to remain in the audit table (for
-- refund-tracking and anti-abuse analysis). The query-time
-- predicate "AND order is still live" handles visibility.

-- v33.3a — the extension columns are added here, not in the CREATE
-- above, on fresh installs and upgrades alike (idempotent).
ALTER TABLE featured_slot_bids
    ADD COLUMN IF NOT EXISTS extension_count INT NOT NULL DEFAULT 0;
ALTER TABLE featured_slot_bids
    ADD COLUMN IF NOT EXISTS last_extended_at TIMESTAMPTZ;

CREATE INDEX ix_featured_bids_active
    ON featured_slot_bids (blurt_per_hour DESC, block_time_at ASC)
    WHERE cancelled = FALSE;

CREATE INDEX ix_featured_bids_bidder
    ON featured_slot_bids (bidder, block_time_at DESC);

CREATE INDEX ix_featured_bids_order
    ON featured_slot_bids (order_permlink, expires_at DESC);

-- anti-snipe extension lookup.  The handler
-- needs to find "active bids in the top-MAX_SLOTS whose
-- expires_at is within SNIPE_WINDOW_MINUTES of NOW()".  The
-- existing ix_featured_bids_active partial index covers the
-- rank part; this index supports the expires_at range filter.
CREATE INDEX IF NOT EXISTS ix_featured_bids_expires
    ON featured_slot_bids (expires_at, bid_id)
    WHERE cancelled = FALSE;

-- Query pattern: "what are the top 5 currently featured
-- orders?" — covered by ix_featured_bids_active with an
-- additional WHERE on expires_at > NOW() and a JOIN to
-- orders for liveness. Not materialized in its own table:
-- the predicate "expires_at > NOW()" changes every second,
-- so a materialized cache would thrash.

-- ─── v10 ────────────────────────────────────────────
-- Morphit schema v10
--
-- Adds `invalid_reason` to the releases table. When a release op
-- is recorded with valid=false, we now preserve the specific
-- reason it was rejected. Enables operators investigating a
-- potential key compromise to distinguish:
--
--   - 'signer_not_official_account' (phishing / impersonation; no
--     real key compromise — someone broadcast from an account
--     that claims to be @morphit but isn't)
--
--   - 'signer_no_single_posting_key' (on-chain posting authority
--     has multi-key or account-auth setup — unusual but not
--     necessarily malicious)
--
--   - 'pubkey_mismatch' (signer account matches, but the on-chain
--     posting pubkey doesn't match the pinned value — this is
--     the signal that the pinned key should be rotated
--     immediately, since it means somebody valid-signed a release
--     from the right account with the wrong key)
--
-- Backward-compat: column is nullable. Historical rows from v1-v9
-- keep `invalid_reason IS NULL` and their valid/invalid status is
-- unchanged.
--
-- Ref: Finding J in the project backlog §F.

ALTER TABLE releases
	ADD COLUMN IF NOT EXISTS invalid_reason TEXT;

COMMENT ON COLUMN releases.invalid_reason IS
	'When valid=false: the specific rejection reason '
	'(signer_not_official_account / signer_no_single_posting_key '
	'/ pubkey_mismatch). NULL when valid=true.';

-- ─── v11 ────────────────────────────────────────────
-- Morphit indexer — migration v11.
--
-- Phase 5 — syndication (ADR Q3 ratified: Option A, user-signed).
--
-- Adds two columns to `orders`:
--   syndicate_opt_in: set TRUE at order-creation time when the user
--     checks the "Syndicate my order" box on the post form. The
--     order handler will consume this from the op payload's optional
--     `syndicate` field (order handler modification is a separate
--     migration-adjacent code change shipping after this schema).
--   syndicated_trx_id: the Blurt trx_id of the announcement post
--     once it's published. Null until then. Prevents duplicate
--     announcements if the user opens the "pending announcement"
--     banner twice.
--
-- Both columns are nullable-or-defaulted-safe for existing rows:
--   - syndicate_opt_in defaults to FALSE (existing orders opted
--     out implicitly since the checkbox didn't exist when they
--     were created)
--   - syndicated_trx_id is nullable; null is the correct value
--     for any order that hasn't been announced yet
--
-- IF NOT EXISTS is used for defensive replay — the migration
-- tracker already prevents double-application, but belt-and-
-- suspender in case of manual intervention.
--
-- Why these belong on `orders` rather than a separate table:
--   - The 1:1 relationship with orders (each order is syndicated
--     once or not at all) makes a separate table pure overhead.
--   - Queries filtering for "orders awaiting syndication" are
--     simple WHERE clauses, no JOIN needed.
--   - Schema stability: these are the only two syndication-related
--     columns the order row needs. No further growth expected.

ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS syndicate_opt_in BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS syndicated_trx_id VARCHAR(64);

-- No index needed. The only predicate-level read pattern is
-- "find orders where I opted in but haven't published yet" and
-- that's scoped to a specific account via existing orders_account
-- index, not a global scan.

-- ─── v12 ────────────────────────────────────────────
-- Morphit indexer — migration v12.
--
-- Phase 5d cleanup — drop dead syndication columns from `orders`.
--
-- v11 added these columns for a syndication design that was later
-- revised before shipping. The current implementation uses a
-- different mechanism (see ADR-0012 and the Post A/B
-- patterns in the frontend) that does not consult either column.
-- Neither column is read or written anywhere in the current code:
--
--   - `syndicate_opt_in`: was intended as a boolean flag set when
--     the user opted into order-level syndication. The opt-in is now
--     a client-side boolean stored in a localStorage flag and a
--     per-order comment post, not an order-row column.
--
--   - `syndicated_trx_id`: was intended to memoize the trx_id of an
--     announcement post to prevent double-broadcast. The current
--     design uses a deterministic account-keyed permlink so duplicate
--     broadcasts are chain-idempotent (they become edits, not new
--     posts), making the memoization unnecessary.
--
-- IF EXISTS is defensive. The migration tracker prevents double-
-- application, but this guard makes the migration safe to replay
-- manually against a partially-reverted database.
--
-- Reversibility: trivial. If someone ever wants these columns back,
-- they can be re-added by re-applying v11's DDL. The columns held
-- no data worth preserving (values were the defaults everywhere).

ALTER TABLE orders DROP COLUMN IF EXISTS syndicate_opt_in;
ALTER TABLE orders DROP COLUMN IF EXISTS syndicated_trx_id;

-- ─── v13 ────────────────────────────────────────────
-- Morphit indexer — migration v13.
--
-- chat_identities table for morphit_chat_v1 ECIES crypto per
-- ADR-0015. Each account publishes its 32-byte X25519 public
-- chat key via morphit_chat_identity_v1; this table records
-- the latest publication per account.
--
-- Retention: latest-only. Key rotation overwrites the row in
-- place. The full event log retains history if ever needed.
--
-- Access pattern: single-row lookup by account, used when a
-- sender's client needs to encrypt a new message. Web clients
-- will typically hit this endpoint once per conversation (the
-- key doesn't change mid-conversation barring explicit rotation)
-- so lookup volume is low.
--
-- Storage: BYTEA for chat_pub — 32 raw bytes rather than base64'd
-- text. The endpoint converts to base64 for the JSON response.
-- This saves ~50% disk for the bulk of the table and avoids
-- round-tripping on every read.
--
-- Size bound: one row per active chatting account. 100k accounts
-- × ~80 bytes/row ≈ 8 MB. Trivial.

CREATE TABLE IF NOT EXISTS chat_identities (
    account TEXT PRIMARY KEY,
    chat_pub BYTEA NOT NULL CHECK (octet_length(chat_pub) = 32),
    source_block_num BIGINT NOT NULL,
    source_trx_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
);

COMMENT ON TABLE chat_identities IS
    'Published X25519 chat public key per account (ADR-0015).';
COMMENT ON COLUMN chat_identities.chat_pub IS
    '32-byte X25519 public key. Raw bytes, not base64.';

-- ─── v14 ────────────────────────────────────────────
-- Morphit indexer — migration v14.
--
-- chat_read_state table for on-chain chat read receipts (Phase B
-- of the inbox design; what the public read-receipt op reveals is
-- listed in docs/METADATA-LEAK-CATALOG.md).
--
-- Each row records that `reader_account` has acknowledged reading
-- their conversation with `peer_account` up through `last_read_at`.
-- Any message in the chat_messages table with created_at <=
-- last_read_at is "read" from reader_account's perspective.
--
-- Acks arrive via the morphit_chat_read_v1 custom_json op (new
-- handler). The handler writes or updates the row for the
-- (reader, peer) pair, with a monotonic guard: a later ack with
-- an earlier timestamp than the current last_read_at is rejected
-- (out-of-order / replay defense). This keeps read state strictly
-- advancing.
--
-- Retention: latest-only per (reader, peer). Full history is
-- recoverable from on-chain ops if ever needed; this table is
-- a derived read-state cache for fast API queries.
--
-- Access patterns:
--   1. "Give me all my read state" — bulk fetch by reader_account.
--      Used by the /chat inbox to compute unread counts per peer.
--      Index: chat_read_state(reader_account) implicit in PK.
--   2. Point lookup for (reader, peer) — used by the /chat/[peer]
--      view to confirm whether a specific conversation is fully
--      read. PK lookup.
--
-- Size: one row per (reader, peer) pair ever ack'd. For 100k
-- accounts × ~50 chat partners each × 100 bytes/row ≈ 500 MB.
-- Reasonable. Can be pruned later if needed (remove rows where
-- peer hasn't sent a message in > N days).

CREATE TABLE IF NOT EXISTS chat_read_state (
    reader_account TEXT NOT NULL,
    peer_account TEXT NOT NULL,
    last_read_at TIMESTAMPTZ NOT NULL,
    source_block_num BIGINT NOT NULL,
    source_trx_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (reader_account, peer_account),
    CHECK (reader_account <> peer_account)
);

COMMENT ON TABLE chat_read_state IS
    'Per-(reader, peer) chat read-ack state (Phase B inbox read receipts). See v39: re-keyed per discussion.';
COMMENT ON COLUMN chat_read_state.last_read_at IS
    'Timestamp through which reader has acknowledged reading peer''s messages. Strictly advances — later acks with earlier timestamps are rejected at handler intake.';
COMMENT ON COLUMN chat_read_state.source_trx_id IS
    'trx_id of the morphit_chat_read_v1 op that wrote this row. For forensic trace.';

-- No secondary index needed — PK covers both bulk-fetch by reader
-- (prefix of composite PK) and point lookup by (reader, peer).

-- ─── v15 ────────────────────────────────────────────
-- Morphit indexer — migration v15.
--
-- Adds the `blocks` table for per-recipient block lists. Chat
-- handler consults this table on every incoming message; if a
-- row exists with state='blocked' where recipient is `blocker`
-- and sender is `blocked`, the message is rejected with
-- `recipient_blocked_sender` without storing the ciphertext.
--
-- Part of ADR-0014 chat-scoping decisions (Finding H — chat
-- anti-spam triad, belt-and-suspenders (b) + (c)). This
-- migration covers the "block list" layer; the stranger-fee
-- and rate-limit layers arrive in later migrations.
--
-- Schema rationale:
--   * Composite PK (blocker, blocked) — at most one active
--     relationship per pair. Unblock doesn't delete the row;
--     it flips `state`, preserving a minimal audit trail in
--     `updated_at` / `last_action_block_num` so operators can
--     see "this user blocked and unblocked the same account
--     three times in a week" if that ever matters.
--   * (since_block_num, since_trx_id) anchor the ORIGINAL
--     block decision to the Blurt chain. On unblock + re-block,
--     `since_*` rewinds to the new block op.
--   * `state` as a TEXT CHECK constraint rather than an enum
--     so future states (e.g. "muted" for soft suppression) can
--     be added with a plain ALTER.
--
-- Frontend behavior the handler assumes:
--   * A user can block anyone (no counterparty precheck).
--   * A user can unblock anyone they previously blocked.
--   * Blocking does NOT notify the blocked account (the op
--     is public on-chain, so anyone scraping can learn it,
--     but Morphit's UI deliberately doesn't surface
--     "you've been blocked by @x" — that's an anti-harassment
--     call, not a privacy one).

CREATE TABLE IF NOT EXISTS blocks (
    -- The account doing the blocking. Stored as Blurt account
    -- name (3..16 chars, lowercase, hyphens + dots + digits).
    blocker                  VARCHAR(16) NOT NULL,

    -- The account being blocked. Same constraints.
    blocked                  VARCHAR(16) NOT NULL,

    -- 'blocked' — active relationship; chat handler rejects.
    -- 'unblocked' — relationship was once blocked but the
    --   blocker has since reversed. Row is kept for audit.
    state                    TEXT        NOT NULL
        CHECK (state IN ('blocked', 'unblocked')),

    -- Block number on the Blurt chain where the ORIGINAL
    -- block decision landed. Does not move when the state
    -- flips — this anchors "when did this relationship start?"
    since_block_num          BIGINT      NOT NULL,

    -- Transaction id of the original block decision. Useful
    -- for audit / dispute ("can you prove I blocked them on
    -- 2025-11-14?") — the user can present this trx_id on
    -- blocks.blurtwallet.com and see the raw op.
    since_trx_id             VARCHAR(40) NOT NULL,

    -- Block number where the MOST RECENT action landed
    -- (including re-blocks and unblocks). Moves with every
    -- op that touches this row.
    last_action_block_num    BIGINT      NOT NULL,

    -- Blurt block time of the FIRST block decision. Fixed.
    created_at               TIMESTAMPTZ NOT NULL,

    -- Blurt block time of the LATEST state change. Moves.
    updated_at               TIMESTAMPTZ NOT NULL,

    PRIMARY KEY (blocker, blocked),

    -- Self-block is nonsense; the handler rejects it too, but
    -- a CHECK here is a cheap second line of defense.
    CHECK (blocker <> blocked)
);

-- Fast lookup for the chat handler's hot path: "does `sender`
-- appear in any recipient's block list?" The handler queries
-- `WHERE blocker = $recipient AND blocked = $sender AND
-- state = 'blocked'`, which is already covered by the PK. But
-- the Settings "Blocked accounts" page lists all accounts a
-- user has blocked, which wants `WHERE blocker = $me AND
-- state = 'blocked'`. The PK prefix covers that too.
--
-- A separate index on `blocked` would help "who has blocked
-- me?" — but surfacing that answer contradicts the explicit
-- UX decision not to tell blocked users they're blocked. We
-- deliberately don't add that index to avoid normalizing a
-- query pattern that shouldn't exist.

-- ─── v16 ────────────────────────────────────────────
-- Morphit indexer — migration v16.
--
-- Adds the `stranger_fees` table for Finding H layer 2 — the
-- stranger-fee gate on first-contact chat messages. Once a
-- sender has paid the fee for a given recipient (via a
-- morphit_stranger_fee_v1 op accompanied by a Blurt transfer
-- to @morphit-fees), the pair is fee-free forever.
--
-- Schema rationale:
--   * Composite PK (sender, recipient) — one row per pair.
--     Re-submitted fee ops against the same pair collide on
--     the PK; the handler translates the collision into an
--     idempotent success (no double-billing, no double-
--     admission).
--   * paid_block_num + paid_trx_id anchor the payment to the
--     Blurt chain for dispute resolution.
--   * amount_blurt is the raw BLURT amount the user actually
--     transferred; amount_usd_equivalent is what the client
--     quoted at send-time using the live price feed. Both are
--     recorded for transparency — the user can always answer
--     "what did I pay and what was it worth?" without trusting
--     the current price.
--
-- Layer 2 is deliberately additive to layers 1 (block list)
-- and 3 (rate limits). A blocked sender's stranger-fee is
-- accepted by this handler (the handler doesn't re-check
-- blocks — that's the chat handler's job), but their chat
-- messages still won't reach the blocked recipient. This
-- separation is intentional: fees are pair-level bookkeeping,
-- not admission.

CREATE TABLE IF NOT EXISTS stranger_fees (
    -- Account that paid the fee. Blurt account name.
    sender                    VARCHAR(16) NOT NULL,

    -- Account the sender paid to contact.
    recipient                 VARCHAR(16) NOT NULL,

    -- Block number where the morphit_stranger_fee_v1 op landed.
    paid_block_num            BIGINT      NOT NULL,

    -- Trx id of the op (which carried the sibling transfer).
    -- Usable as `blocks.blurtwallet.com/tx/<trx_id>` for audit.
    paid_trx_id               VARCHAR(40) NOT NULL,

    -- Blurt block time of payment.
    paid_at                   TIMESTAMPTZ NOT NULL,

    -- Exact BLURT amount the sender transferred to
    -- @morphit-fees. Stored for dispute / audit. NUMERIC with
    -- enough precision for Blurt's 3-decimal-place amounts.
    amount_blurt              NUMERIC(20,3) NOT NULL,

    -- NOTE: the legacy `amount_usd_equivalent` column
    -- (a USD echo from the pre-BLURT-denomination fee model) is
    -- intentionally absent. It was created-then-dropped via a v20
    -- ALTER in earlier revisions of this collapsed baseline; since
    -- this is the pre-launch baseline (never deployed), the column is
    -- simply not declared. The handler's INSERT does not provide it.
    -- amount_blurt is the authoritative recorded value.

    PRIMARY KEY (sender, recipient),

    -- Self-payment is nonsense and the handler rejects it, but
    -- a CHECK here is a cheap second line of defense.
    CHECK (sender <> recipient),

    -- Paid amounts should be positive. Bounds are generous —
    -- we don't want to reject a user who over-paid the fee
    -- (their choice); we just want to reject pathological
    -- values (zero, negative, overflow).
    CHECK (amount_blurt > 0)
);

-- Reverse-index for "what pairs has this sender paid for?"
-- Supports a future UX where a user can see a list of accounts
-- they've paid to message. PK prefix gives us free lookup on
-- `WHERE sender = $X AND recipient = $Y`; this index adds
-- fast `WHERE sender = $X` scans.
CREATE INDEX IF NOT EXISTS stranger_fees_sender_idx
    ON stranger_fees (sender, paid_at DESC);

-- ─── v17 ────────────────────────────────────────────
-- Morphit indexer — migration v17.
--
-- Widens the orderbook's hot-path partial index to include
-- orders whose fee_status is 'verified_by_attestation' (the
-- Finding I completion path — community-attested BTC/XMR fee
-- payments). Previously the index only matched 'verified'
-- (native BLURT transfer to @morphit-fees), which meant that
-- attestation-verified orders would appear in the orderbook
-- endpoint via a full sequential scan rather than the indexed
-- hot path.
--
-- Postgres partial indexes' predicates are immutable, so we
-- DROP + recreate rather than ALTER. The migration system
-- wraps each migration in a transaction for atomicity, which
-- means we can't use CREATE INDEX CONCURRENTLY here — but the
-- orders table is small enough (indexer-scale, not
-- exchange-scale) that the blocking recreate runs in a few
-- seconds at most.
--
-- Rename the index (orders_verified_live_idx →
-- orders_live_established_idx) so its name matches the new
-- predicate. Anyone inspecting the schema will see the scope
-- correctly — the old name lies about what the index covers.

DROP INDEX IF EXISTS orders_verified_live_idx;

CREATE INDEX orders_live_established_idx
    ON orders (asset, side, updated_at DESC)
    WHERE status = 'live'
      AND fee_status IN ('verified', 'verified_by_attestation');

-- ─── v18 ────────────────────────────────────────────
-- Morphit indexer — migration v18.
--
-- Finding O19 (order-placement audit): record external_tx_id on
-- BTC/XMR orders + enforce uniqueness so a single off-chain
-- payment cannot be reused across multiple listings.
--
-- Threat: attacker pays one BTC fee, then broadcasts N
-- morphit_order_v1 ops each claiming the same external_tx_id.
-- Each verification runs independently against the explorer,
-- sees the legitimate payment, and marks each order verified.
-- One fee paid, N listings free.
--
-- Defense: write external_tx_id alongside the row.  A unique
-- partial index on (fee_method, external_tx_id) WHERE
-- external_tx_id IS NOT NULL prevents subsequent claims.  The
-- handler also pre-checks for reuse before invoking the verifier
-- (saves an explorer round-trip when reuse is detected) and
-- inserts the rejected order with fee_status='reused' so the
-- payer can see why their listing didn't go live.
--
-- Composite key on (fee_method, external_tx_id):
--   - BTC and XMR txid namespaces are formally distinct
--     (different lengths, different formats), so collisions
--     are implausible — but pinning by fee_method makes the
--     intent explicit and defends against future fee_methods.
--   - 'blurt' / 'waived_first_buy' rows have external_tx_id
--     NULL and are excluded by the WHERE filter.
--
-- Backwards-compatibility: existing rows have external_tx_id
-- NULL.  All current ADR-0009 BLURT-path orders are unaffected.
-- Sub-phase 4b BTC/XMR orders that were already in the DB at
-- migration time would also be NULL — those orders won't have
-- their reuse-detection retrofitted, but going forward all new
-- btc/xmr orders are protected.

ALTER TABLE orders
    ADD COLUMN external_tx_id TEXT;

COMMENT ON COLUMN orders.external_tx_id IS
'For btc/xmr fee_method orders, the off-chain transaction id that paid the fee. NULL for blurt/waived. Indexed UNIQUE per fee_method to prevent reuse across orders (Finding O19).';

-- Unique partial index. PG enforces uniqueness only over the
-- subset matching the WHERE clause, so the abundance of NULL-
-- valued blurt rows costs us nothing.
CREATE UNIQUE INDEX IF NOT EXISTS orders_external_tx_id_uniq
    ON orders (fee_method, external_tx_id)
    WHERE external_tx_id IS NOT NULL;

-- Extend fee_status CHECK to include 'reused' — set when the
-- handler's pre-check detects a prior order claiming the same
-- (fee_method, external_tx_id).  Same DROP-and-readd pattern
-- v5 used to add 'pending_external' and 'verified_by_attestation'.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_fee_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_fee_status_check CHECK (
    fee_status IN (
        'unverified',
        'verified',
        'missing',
        'underpaid',
        'pending_external',
        'verified_by_attestation',
        'reused'
    )
);

-- ─── v19 ────────────────────────────────────────────
-- Morphit indexer — migration v19.
--
-- Finding N23 follow-up (signup/welcome-bonus audit): defend
-- against the rare double-broadcast window in the relay
-- queue drainer.
--
-- Scenario: drainer broadcasts a transfer to chain
-- (succeeds), then the post-success "UPDATE broadcast_at"
-- query fails for some transient PG reason — the savepoint
-- around the row rolls back, and the next drain cycle picks
-- up the same row and broadcasts again.  Result: bonus
-- recipient gets paid twice; relay's BLURT balance drains
-- twice.
--
-- Defense: a `broadcast_attempt_at` timestamp written BEFORE
-- the chain broadcast.  If the row has broadcast_attempt_at
-- set but broadcast_at NULL, that's evidence we already
-- attempted; the next drain cycle skips it for a 10-minute
-- cool-off so transient failures clear, with longer-stuck
-- rows surfacing in operator dashboards for manual review.
--
-- Backwards-compatibility: nullable column.  Existing rows
-- have NULL, which the drainer's selectPending query treats
-- as "never attempted, eligible for first try."

ALTER TABLE relay_pending_transfers
    ADD COLUMN broadcast_attempt_at TIMESTAMPTZ;

COMMENT ON COLUMN relay_pending_transfers.broadcast_attempt_at IS
'Set by the relay drainer immediately before issuing the chain broadcast for this row. If non-NULL but broadcast_at is NULL, the row is in a "we tried, outcome unknown" state — the drainer holds off auto-retry for 10 minutes so transient failures recover and stuck rows surface for operator review. Closes a residual double-broadcast window from Finding N23.';

-- ─── v20 ────────────────────────────────────────────
-- Morphit indexer — migration v20.
--
-- BLURT-native fee refactor: the `amount_usd_equivalent` column on
-- `stranger_fees` (a USD echo from the pre-BLURT-denomination fee
-- model) is no longer used.
--
-- Background: when stranger-fees were USD-denominated (anchor
-- $0.01 doubling per first-contact within 5 min, capped at
-- $1.28), the column recorded what the client quoted at send-
-- time using the live price feed.  After the refactor, fees
-- are denominated directly in BLURT (5 BLURT base, doubling
-- to a 640 BLURT cap).  The amount_blurt column already
-- records what was actually transferred; the USD echo was
-- never authoritative and is now redundant.
--
-- in this collapsed pre-launch baseline the column is
-- simply never declared (see the stranger_fees CREATE TABLE above),
-- so the historical DROP is a harmless no-op kept only for
-- version-tracking parity with the archived per-version migrations.
-- `IF EXISTS` makes it safe on the fresh baseline where the column
-- was never created.

ALTER TABLE stranger_fees
    DROP COLUMN IF EXISTS amount_usd_equivalent;

-- ─── v21 ────────────────────────────────────────────
-- Phase D.5 — Federation auto-discovery.
--
-- Two changes here:
--
-- 1. Add `origin` column to `operators`.  v2 of the operator-register
--    op (see operatorRegister.ts handler) accepts an optional origin
--    URL.  When the origin is set we persist it here, treating it as
--    canonical: "the on-chain record claims this operator's instance
--    is reachable at this origin."
--
-- 2. New `known_instances` table.  Operational state for the
--    federation directory: one row per origin we've heard about,
--    with cached probe status from the indexer's liveness scanner.
--    Driven entirely by chain replay (registrations populate it)
--    and the probe scheduler (probes update status), so no manual
--    curation.
--
-- Backwards-compatible: old register ops without origin still
-- work (origin column is nullable; v2 schema is a strict
-- superset of v1 in payload validation).

ALTER TABLE operators
	ADD COLUMN IF NOT EXISTS origin TEXT;

CREATE TABLE IF NOT EXISTS known_instances (
	-- Canonical key: the origin URL exactly as registered on-chain.
	-- Stored normalized (no trailing slash, lowercase scheme/host).
	origin                TEXT PRIMARY KEY,

	-- The on-chain account that claimed this origin via a register
	-- op.  Single source of truth for "@alice claims X" — the probe
	-- layer cross-checks by hitting X/v1/instance and verifying the
	-- relay_account field matches.  Mismatch → 'mismatch' status.
	operator_account      TEXT NOT NULL,

	-- Block + time at which the registration op landed.  Used for
	-- the new-instance grace period (newer than 7 days → exempt
	-- from "no orders" probe failure).
	registered_at_block   BIGINT NOT NULL,
	registered_at_time    TIMESTAMPTZ NOT NULL,

	-- Last time the probe scheduler reached out to this origin.
	-- NULL → never probed (just-discovered, queued for first probe).
	last_probed_at        TIMESTAMPTZ,

	-- Status of the most recent probe.  Values:
	--   'never'        — table entry exists but probe hasn't run yet
	--   'good'         — all checks passed (see api/instances.ts)
	--   'quiet'        — alive but no orderbook activity in last 7d
	--                    AND >7d old (newer instances graceful)
	--   'stale'        — /v1/health returned 'degraded', or chain lag
	--                    > 30 blocks at last probe
	--   'unreachable'  — HTTP fetch failed (timeout, refused, DNS, TLS)
	--   'mismatch'     — origin reachable but /v1/instance.relay_account
	--                    doesn't match the operator_account from chain
	last_probe_status     TEXT,

	-- Operator-readable error string from the last unsuccessful probe.
	-- Examples: "HTTP 503", "connect ETIMEDOUT", "TLS expired",
	-- "operator_account mismatch: chain says @alice, instance says @bob"
	last_probe_error      TEXT,

	-- Cached snapshot of the last successful /v1/instance + /v1/health
	-- response.  Lets /v1/instances serve from DB without fan-out
	-- fetches per request.  Updated only on a successful probe; stale
	-- data is fine (probe runs every 10min for healthy instances).
	cached_name           TEXT,
	cached_tagline        TEXT,
	cached_contact_url    TEXT,
	cached_alt_networks   JSONB,
	cached_indexed_block  BIGINT,
	cached_chain_lag_sec  INT,
	cached_clearnet_eliminated BOOLEAN NOT NULL DEFAULT FALSE,

	-- Counter for the back-off + drop logic.  Resets to 0 on any
	-- successful probe.  Once it hits the 7-day-failure ceiling
	-- (≈168 hourly probes), the row is deleted and would only
	-- re-appear if a fresh registration op lands.
	consecutive_failures  INT NOT NULL DEFAULT 0
);

-- Index for the common "give me everything still good" query
-- served by /v1/instances?status=good.
CREATE INDEX IF NOT EXISTS idx_known_instances_status
	ON known_instances (last_probe_status)
	WHERE last_probe_status IN ('good', 'quiet');

-- Index for the probe scheduler picking what's next to probe.
-- Probes are due when last_probed_at < now() - interval, where
-- interval is status-dependent (10min for good, 1hr for stale).
-- The scheduler scans this table by last_probed_at ASC NULLS FIRST,
-- so the index supports the bulk probe-due lookup.
CREATE INDEX IF NOT EXISTS idx_known_instances_probe_due
	ON known_instances (last_probed_at NULLS FIRST);

-- ─── v22 ────────────────────────────────────────────
-- View counter on trade offers.
--
-- Single counter per order.  When a visitor opens an order detail page
-- the frontend POSTs to /v1/orders/:account/:permlink/view and count is
-- incremented; GET …/views returns it.  Both are PUBLIC and
-- unauthenticated: the web app shows the number only to the order's
-- author, but anyone can read it.  So the row keeps nothing but the
-- aggregate:
--
--   - No IP and no per-viewer row: nobody, the owner included, learns
--     who viewed.
--   - No time of any view: updated_at is never written since v66 (see
--     the v66 section at the end).  A last-view time would let anyone
--     correlate views with outside events.
--   - Non-unique counts (a reload bumps the counter), so the number is a
--     rough signal of interest, not a precise metric.
--   - Abuse is bounded by the API's per-client rate limit, which keeps no
--     record of who called.

CREATE TABLE order_views (
    permlink   text     PRIMARY KEY,
    count      bigint   NOT NULL DEFAULT 0,
    -- Never written since v66, which makes it nullable with no default
    -- and clears it. Kept so an older build that still writes it works.
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- The increment (`INSERT … ON CONFLICT DO UPDATE SET count = count + 1`)
-- is the hot path.  Primary-key lookup by permlink already
-- gives us O(log n) — no additional index needed.

-- ─── v23 ────────────────────────────────────────────
-- Migration 23 — operator_blocks
--
-- Item 3: operator-instance blocks.  Mirrors the user-level `blocks`
-- table but keyed on (operator, blocked) and carries an operator-
-- supplied reason string.  Only the configured operator account
-- can write to this table (handler gates on
-- ctx.signer === ctx.config.officialAccountName).
--
-- The `state` enum mirrors `blocks` so the read pattern is uniform.
-- A row with state='unblocked' is preserved (not deleted) so the
-- audit trail of "operator blocked alice on day X, unblocked on
-- day Y" stays visible.

-- v51 / v1.8.12 — moderation_flag_clearances.signal covers ALL FOUR
-- suppression signals, not two.  The reputation summary excludes feedback
-- matched by suspicious_reciprocity (B), related_accounts (A),
-- one_way_pile_on (C) and review_concentration (D) — but the CHECK below
-- originally permitted only the first two, so C and D were unclearable at the
-- DATABASE level: an operator could delete the flag row and the detector
-- re-created it on the next pass, suppressing a reputation permanently with no
-- recourse.  The maintainer hit exactly that on his own test accounts (two
-- review_concentration rows, invisible to `morphit-ops moderation`, deleted by
-- hand, restored, and suppressed again on the next detector run).
-- MIGRATIONS[51] widens this for EXISTING installs; the CHECK below is what
-- gives a FRESH install the same constraint — without it every new node would
-- ship with C and D unclearable.

-- v50 / v1.8.9 — moderation_flag_clearances: a self-trade flag is a signal,
-- not a verdict, and must be reversible.  Deleting a flag row alone does not
-- hold (the detector re-inserts on its next pass), so a clearance records the
-- operator's decision and the DETECTOR checks it before inserting.  The
-- reputation and review read paths are untouched: they still read the flag
-- tables, and a cleared pair simply is not in them any more.
CREATE TABLE IF NOT EXISTS moderation_flag_clearances (
    -- Which detector's flag this clears.  Scoped per signal so clearing a
    -- reciprocity flag does not silently also clear a related-accounts one.
    -- v51: all FOUR suppression signals — see the v51 banner above.
    signal      varchar(16)  NOT NULL CHECK (signal IN ('reciprocity', 'related', 'pile_on', 'concentration')),
    -- Canonically ordered (account_a < account_b), matching how both detectors
    -- store their pairs, so a clearance matches regardless of which way round
    -- the operator typed the two names.
    account_a   varchar(16)  NOT NULL,
    account_b   varchar(16)  NOT NULL,
    -- Signal B ONLY: the mutual-review count at the moment of clearing.
    -- Signal B is BEHAVIOURAL, so a clearance forgives what has happened
    -- without blinding the detector to what happens next: it re-fires once the
    -- pair accumulates another full signal's worth of mutual reviews beyond
    -- this mark.  Signal A leaves it NULL and the clearance is permanent --
    -- that signal keys on account-CREATION facts (same creator, first activity
    -- minutes apart) which are immutable, so a re-arming clearance would
    -- re-flag the same pair forever on evidence that can never change.
    watermark   integer      NULL CHECK (watermark IS NULL OR watermark >= 0),
    note        text         NOT NULL DEFAULT '',
    cleared_at  timestamptz  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (signal, account_a, account_b),
    CHECK (account_a < account_b),
    CHECK (length(note) <= 500)
);

-- v49 / v1.8.9 — operator_blocks.origin REPAIR.  The `origin` column below
-- was added to this CREATE TABLE with no matching entry in MIGRATIONS[], so
-- fresh installs had it and every database created before that change did
-- not.  `morphit-ops` Moderation selects it, so on a long-lived instance the
-- whole moderation screen crashed with `column "origin" does not exist` --
-- the one screen an operator needs in order to undo a bad flag.  MIGRATIONS[49]
-- adds it idempotently; a fresh DB gets it here and the migration no-ops.
CREATE TABLE operator_blocks (
    operator               varchar(16)  NOT NULL,
    blocked                varchar(16)  NOT NULL,
    state                  varchar(10)  NOT NULL CHECK (state IN ('blocked', 'unblocked')),
    reason                 text         NOT NULL DEFAULT '',
    -- since_* points at the chain op that established the CURRENT
    -- relationship.  block-after-unblock moves these to the new op;
    -- unblock-after-block keeps them pointing at the original block
    -- (audit trail of when the relationship started).
    since_block_num        bigint       NOT NULL,
    since_trx_id           varchar(64)  NOT NULL,
    -- last_action_block_num always points at the most recent op
    -- against this pair, even idempotent reasons-amend re-blocks.
    last_action_block_num  bigint       NOT NULL,
    -- created_at + updated_at are chain block times (NOT op
    -- self-reported ts, which a malicious operator could backdate).
    created_at             timestamptz  NOT NULL,
    updated_at             timestamptz  NOT NULL,
    -- origin distinguishes a federated, on-chain block (the
    -- morphit_operator_block_v1 op — the default for handler writes)
    -- from an INSTANCE-LOCAL block written directly by `morphit-ops
    -- block` (no posting key, never broadcast, affects only THIS
    -- instance's view, and not clobbered by chain replay).  For a
    -- local block since_trx_id is the sentinel 'local' and
    -- since_block_num is the indexer's last-applied block at write time.
    origin                 varchar(8)   NOT NULL DEFAULT 'chain'
                                        CHECK (origin IN ('chain', 'local')),
    PRIMARY KEY (operator, blocked),
    CHECK (operator <> blocked),
    CHECK (length(reason) <= 500)
);

-- Lookup index: "is account X blocked on this instance?"  Hot path
-- for orderbook view filtering and for the blocked-user banner
-- check on every page mount.  We scope by operator first because
-- the indexer typically serves a single operator's instance, so
-- (operator='morphit', blocked=$1) is the lookup pattern.
CREATE INDEX operator_blocks_blocked_state_idx
    ON operator_blocks (operator, blocked, state);

-- Audit-trail index: "list every account this operator has ever
-- acted on."  Used by the public-audit page (future) and by ops-cli
-- status reports.
CREATE INDEX operator_blocks_operator_state_idx
    ON operator_blocks (operator, state, updated_at DESC);

-- ─── v24 ────────────────────────────────────────────
-- Migration 24 — instance_payment_methods
--
-- Batch L (ADR-0021): operator-instance payment-method additions.
-- Operators broadcast `morphit_payment_method_addition_v1` ops to
-- extend the canonical registry with region-specific methods (e.g.
-- a Thailand operator adds "PromptPay").  Additions render in the
-- picker alongside canonical entries with a "(this instance only)"
-- badge.  Operators can NOT remove canonical entries — federation
-- safety requires the canonical list to be globally consistent.
--
-- Only the configured operator account can write to this table.
-- The frontend reads from `/v1/instance/payment-methods` (a
-- dedicated public endpoint) on app boot to populate the picker.
--
-- Keys:
--   - `key`: the operator-supplied identifier ([a-z0-9_]+, 3-24
--     chars).  Stored on chain in orders' `payment_methods` array
--     prefixed `@instance:<key>`.  The handler validates that the
--     key does NOT collide with any canonical key from
--     apps/web/src/lib/payments/registry.ts (the indexer keeps a
--     hardcoded list of reserved keys; see handler).
--   - `name`: display name (≤64 chars, NFC-normalized).
--   - `description`: ≤300 chars, sanitized for bidi/zero-width.
--   - `category`: one of 'crypto', 'in_person', 'online'.
--   - `state`: 'active' or 'removed'.  Removed entries stay in
--     the table for audit trail but the API filters them out.

CREATE TABLE instance_payment_methods (
    operator               varchar(16)  NOT NULL,
    key                    varchar(24)  NOT NULL,
    name                   varchar(64)  NOT NULL,
    description            text         NOT NULL DEFAULT '',
    category               varchar(16)  NOT NULL CHECK (category IN ('crypto', 'in_person', 'online')),
    url                    text,
    state                  varchar(10)  NOT NULL CHECK (state IN ('active', 'removed')),
    -- since_* anchors the current state's establishing op.
    since_block_num        bigint       NOT NULL,
    since_trx_id           varchar(64)  NOT NULL,
    last_action_block_num  bigint       NOT NULL,
    created_at             timestamptz  NOT NULL,
    updated_at             timestamptz  NOT NULL,
    PRIMARY KEY (operator, key),
    CHECK (length(description) <= 300),
    CHECK (key ~ '^[a-z][a-z0-9_]+$')
);

-- Hot path: "list this instance's active additions for the picker."
CREATE INDEX instance_payment_methods_active_idx
    ON instance_payment_methods (operator, state, category, name)
    WHERE state = 'active';

-- ─── v25 ────────────────────────────────────────────
-- Migration 25 — chat_messages.order_permlink
--
-- Adds an optional plaintext `order_permlink` column to
-- chat_messages so that engagement counts per order can be
-- computed without a full ciphertext scan.  The on-wire
-- field was added in Q11 (apps/indexer/src/indexer/handlers/
-- chat.ts) for the stranger-fee bypass; this migration just
-- makes that field durable in the DB so the orderbook can
-- show "N people are messaging this seller about this order"
-- without re-scanning chain history every time.
--
-- Privacy note: the field is plaintext on chain (Q11 design)
-- so persisting it does NOT expose data the chain doesn't
-- already expose.  Anyone scraping Blurt can already derive
-- "user A messaged user B about order X" by parsing the
-- chat ops.  The indexer is one of many such observers.
--
-- Nullable on purpose: pre-Q11 messages and ANY first-DM
-- (non-order chat) messages legitimately have no order
-- attribution.  Storing NULL is correct and not a "missing
-- data" concern.
--
-- Index strategy: hot path is "count distinct senders for
-- this order in last 24h" (orderbook engagement signal).
-- A partial index `WHERE order_permlink IS NOT NULL` keeps
-- the index small (only the subset of messages that name
-- an order) while serving the count query.  Lookup uses
-- (order_permlink, created_at) so a 24h-windowed
-- COUNT(DISTINCT sender) is fast.
--
-- Backfill: not done.  The field is forward-only; pre-v25
-- messages stay NULL and are excluded from engagement
-- counts.  This is fine because engagement is a "right
-- now" signal — anything more than 24h old wouldn't be
-- counted regardless.

ALTER TABLE chat_messages
    ADD COLUMN IF NOT EXISTS order_permlink TEXT;

CREATE INDEX IF NOT EXISTS chat_messages_order_engagement_idx
    ON chat_messages (order_permlink, created_at DESC, sender)
    WHERE order_permlink IS NOT NULL;

COMMENT ON COLUMN chat_messages.order_permlink IS
    'Optional plaintext order permlink the message was sent in response to (Q11 stranger-fee bypass + orderbook engagement counter). NULL for non-order DMs and pre-Q11 messages.';

-- ─── v26 ────────────────────────────────────────────
-- Migration 26 — feedback.has_verified_chat
--
-- ADR-0014 verified-chat badge.  At feedback intake, the
-- handler runs a conformance query against chat_messages +
-- suspicious_reciprocity to decide whether the
-- reviewer↔subject pair had a "verified chat" — meaning a
-- bidirectional conversation that looks like genuine trade
-- coordination, not a sock-puppet flood.  The result is
-- stored in this column at intake time so subsequent reads
-- of the feedback row are O(1) and don't have to re-evaluate
-- the conformance against potentially-stale chat history.
--
-- Criteria for has_verified_chat = TRUE (must hold at the
-- time the feedback was signed; see the backlog §G ratings-
-- tying-to-chat-sessions for the full rationale):
--   1. ≥2 chat_messages from reviewer to subject before
--      feedback.created_at
--   2. ≥2 chat_messages from subject to reviewer before
--      feedback.created_at
--   3. ≥15 minutes elapsed between the pair's earliest and
--      latest chat_message before feedback.created_at
--   4. NO suspicious_reciprocity row for the pair (LEAST/
--      GREATEST canonicalized account pair)
--
-- What the badge claims: "these accounts had a conversation
-- that looks like real trade coordination."  What it does
-- NOT claim: "these are two distinct people."  A patient
-- attacker with two coordinated accounts can satisfy the
-- criteria; the badge is a correlation signal, not an
-- identity proof.
--
-- Backfill posture: NOT done.  The conformance query at
-- intake uses ctx.blockTime as the cutoff (not NOW()), so
-- pre-v26 feedback rows would need a per-row replay against
-- chat history at their original block time.  This is
-- expensive and has limited value (old feedback's badge
-- status won't influence current decisions much).  All
-- pre-v26 rows stay at the DEFAULT FALSE; new rows compute
-- and store the boolean at intake.  An offline backfill
-- job is documented in OPERATIONS.md if an operator wants
-- to retroactively populate.
--
-- Index strategy: no new index.  Reads of feedback rows
-- already filter by (subject) or (reviewer) which the
-- existing feedback_subject_idx + feedback_reviewer_idx
-- support.  has_verified_chat is a flag column, not a
-- query predicate, so a dedicated index would just bloat
-- write paths.

ALTER TABLE feedback
    ADD COLUMN IF NOT EXISTS has_verified_chat BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN feedback.has_verified_chat IS
    'ADR-0014 verified-chat badge: true iff the reviewer↔subject pair satisfied the bidirectional-chat conformance criteria at the time the feedback was signed. Computed once at intake; never recomputed on read.';

-- ─── v27 ────────────────────────────────────────────
-- Morphit indexer — migration v27.
--
-- Operator-earnings pipeline (backlog item 5).
--
-- Background. The fee-attribution & payout pipeline was
-- scaffolded in schema-v7.sql (operators + operator_earnings)
-- but never wired up.  schema-v7's operator_earnings schema
-- defined `last_payout_at` and `last_payout_blurt`, anticipating
-- a periodic-batch payout model, but no code wrote to it and
-- no automation existed.
--
-- Model decision (2026-05-02): immediate per-attribution
-- payout, NOT periodic batching.  Blurt has 3-second blocks
-- and effectively no per-transfer fee (mana-based; relay
-- already handles welcome-bonus transfers without strain).
-- Periodic batching offered no real cost savings and delayed
-- operator gratification by up to a week.  Immediate model:
-- the moment an order op is indexed and attribution fires,
-- the relay transfer is queued in the same transaction.
-- The relay drainer broadcasts it on its next cycle
-- (~seconds), so an operator sees BLURT land in their wallet
-- typically within 10-15 seconds of the user's order being
-- indexed.
--
-- Practical consequence for the schema: operator_earnings's
-- `last_payout_at` and `last_payout_blurt` columns are no
-- longer meaningful as "batch boundaries", because every
-- attribution is immediately "paid" via queue insert.  We
-- KEEP those columns (don't drop — minimizes migration
-- surface) but redefine their semantic: they now mean
-- "most recent attribution event" for UI display ("earned
-- 5 BLURT 3 seconds ago").
--
-- A new lifetime_paid_blurt column tracks lifetime BLURT
-- actually queued for transfer (separate from
-- cumulative_blurt_earned to allow future model divergence).
--
-- the operator's 90% is now paid DIRECTLY at payment
-- time (the fee split's owner leg), so there is no separate
-- relay-payout enqueue. One append-only audit table remains:
-- every attribution lands a row in operator_attribution_events.
-- (The former operator_payouts table is retired — see below.)

-- ─── 1. operator_attribution_events ────────────────────────────
-- Append-only: one row per attributed listing fee.
--
-- We record both the GROSS fee paid (audit truth — what the
-- chain transferred) and the COMPUTED operator share (90% of
-- the BLURT-fee gross at attribution time).  Storing both
-- decouples the historical record from any future split-
-- percentage policy change: if Q3 ever shifts from 90/10 to
-- some other ratio, NEW events use the new ratio while the
-- audit log of OLD events stays intact.
--
-- order_permlink + order_account uniquely identify the source
-- order across accounts (different accounts can share permlinks
-- per Finding O27).  trx_id is the order op's transaction ID;
-- UNIQUE on it prevents replay double-credit.
CREATE TABLE IF NOT EXISTS operator_attribution_events (
    id                       BIGSERIAL PRIMARY KEY,
    operator_account         TEXT NOT NULL
        REFERENCES operators(account) ON DELETE CASCADE,
    operator_tag             TEXT NOT NULL,
    order_account            TEXT NOT NULL,
    order_permlink           TEXT NOT NULL,
    fee_blurt                NUMERIC NOT NULL CHECK (fee_blurt > 0),
    operator_share_blurt     NUMERIC NOT NULL CHECK (operator_share_blurt >= 0),
    treasury_share_blurt     NUMERIC NOT NULL CHECK (treasury_share_blurt >= 0),
    split_percent_at_event   NUMERIC NOT NULL
        CHECK (split_percent_at_event >= 0 AND split_percent_at_event <= 100),
    trx_id                   TEXT NOT NULL,
    block_num                BIGINT NOT NULL,
    block_time_at            TIMESTAMPTZ NOT NULL,
    observed_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (trx_id),
    UNIQUE (order_account, order_permlink)
);

CREATE INDEX IF NOT EXISTS operator_attribution_events_operator_idx
    ON operator_attribution_events (operator_account, observed_at DESC);

-- ─── 2. operator_payouts: RETIRED ─────────────────────
-- This table recorded one row per relay-transfer enqueue in the
-- old "fee lands in a treasury, relay forwards the operator's
-- 90%" model. That model is retired: the operator's 90% is now
-- paid directly at payment time by the fee split, so no relay
-- payout is enqueued and nothing writes this table. It is removed
-- (pre-launch, no migration surface). Per-order earnings history
-- lives in operator_attribution_events; the running tally lives
-- in operator_earnings.

-- ─── 3. operator_earnings: add lifetime_paid_blurt ──────────────
-- the operator is paid directly at payment time (the fee
-- split), so cumulative_blurt_earned (from v7) and
-- lifetime_paid_blurt are equal: what the operator earned is what
-- they were paid. The column is kept (separate from
-- cumulative_blurt_earned) to allow future model divergence.
ALTER TABLE operator_earnings
    ADD COLUMN IF NOT EXISTS lifetime_paid_blurt NUMERIC NOT NULL DEFAULT 0
        CHECK (lifetime_paid_blurt >= 0);

-- ─── 4. Sanity check: operator_earnings columns exist ──────────
-- v7 created the table with `last_payout_at` and `last_payout_blurt`
-- already.  Verify they're present so this migration's later
-- updates don't fail on a partial schema.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'operator_earnings'
          AND column_name = 'last_payout_at'
    ) THEN
        RAISE EXCEPTION 'operator_earnings.last_payout_at column missing — schema-v7.sql not applied?';
    END IF;
END $$;

-- ─── v28 ────────────────────────────────────────────
-- Morphit indexer — migration v28.
--
-- Treasury chain-pin (privacy correction).
-- Adds a `treasury` JSONB column to the releases table.  When
-- non-null, the column carries the canonical Morphit treasury
-- BTC + XMR addresses and amounts, authoritatively pinned by
-- the @morphit posting key via the same trust anchor that
-- already authenticates the release version + hash_manifest +
-- endpoints.
--
-- Why it exists.  Pre-Part-106, every operator's indexer
-- trusted its own MORPHIT_INDEXER_BTC_FEE_ADDRESS /
-- _XMR_FEE_ADDRESS env vars as gospel — meaning a hostile
-- fork could change those env vars to a hostile address and
-- silently divert all BTC/XMR fees from users on that
-- instance.  ADR-0011's 2026-05-09 amendment says BTC/XMR
-- fees go 100% to the @morphit-fees treasury, but there was
-- no on-chain enforcement of the addresses themselves.
-- Treasury chain-pin closes that gap: the canonical addresses
-- live in a signed release op, every federated indexer reads
-- from the same source, and the env vars become a bootstrap-
-- only fallback for fresh indexers that haven't seen a
-- release op yet.
--
-- Schema shape (viewkey REMOVED).  When set,
-- treasury is a JSON object with the shape:
--   {
--     "btc": { "address": "bc1q...", "satoshis": 416 } | null,
--     "xmr": { "address": "4..." | "8...",
--              "piconero": "781250000" } | null
--   }
-- Either chain may be null in the JSON object to indicate
-- "this release does not pin a treasury for this chain"
-- (operators ramp up to chain-pin one chain at a time).
-- The whole `treasury` column may also be NULL to indicate
-- "this release op pre-dates and does not pin
-- any treasury at all" — backward-compat for old releases.
--
-- Privacy invariant.
-- The Monero PRIVATE view key is NEVER part of this column.
-- The handler's validateTreasury() silently strips any
-- `viewkey` field that a release op tries to include — the
-- field never reaches the DB.
--
-- later+ replaced view-key-based decryption with per-
-- payment proof verification.  A later change removed the
-- `MORPHIT_INDEXER_XMR_FEE_VIEWKEY` env var entirely and
-- removed the `viewkey` field from the in-memory XmrTreasury
-- interface.  No Morphit indexer holds a view key anywhere,
-- ever.  See docs/adr/0011-dynamic-fee-model.md amendments.
--
-- Backward-compat: column is nullable.  Historical rows from
-- v1-v27 stay with treasury IS NULL and the indexer's
-- TreasurySource falls back to env-var values for them.
ALTER TABLE releases
    ADD COLUMN IF NOT EXISTS treasury JSONB;

COMMENT ON COLUMN releases.treasury IS
    'When non-null: canonical Morphit treasury address + amount '
    'pin (BTC and/or XMR), authoritative for every federated '
    'indexer.  Part 107: NEVER contains the XMR view key — the '
    'handler strips that field at write time.  See '
    'docs/OPERATIONS.md §40.  When null: this release op '
    'pre-dates Part 106 OR deliberately omits the treasury '
    'pin (env-var fallback applies).';


-- ─── Migration v29 — XMR per-payment tx_proof (later+) ────────
--
-- Adds an optional `tx_proof` TEXT column to the `orders` table.
-- Used only when fee_method='xmr'; null for all other methods.
--
-- Why this column exists.  Pre-Part-108++, XMR payment
-- verification required the indexer to hold the treasury wallet's
-- private view key and decode every incoming transaction with it.
-- already corrected the design error of broadcasting that
-- key on chain, but it left the operator-private viewkey-on-the-
-- box requirement in place — meaning canonical morphit.io was the
-- only instance that could verify XMR payments, and community
-- operators had to either run their own treasury wallet or
-- disable XMR entirely.
--
-- later+ replaces that with Monero's standard `tx_proof`
-- mechanism: the user generates a per-payment proof from their
-- wallet (e.g. monero-wallet-cli `get_tx_proof`, GUI "Prove
-- transaction" dialog, Cake/Feather equivalents) and submits the
-- proof string with the order.  The indexer verifies the proof
-- against the txid + treasury address using a public explorer
-- endpoint or a local monerod RPC — NO view key required.
--
-- Privacy properties of tx_proof:
--   - Reveals only "this txid sent this amount to this address"
--     — the same information needed for verification, no more.
--   - Does NOT reveal: other payments to the address, other
--     transactions in the user's wallet, the user's other
--     addresses, or wallet metadata.
--   - One-time, per-payment.  Possessing one proof tells you
--     nothing about other payments or future inflows.
--   - User holds the proof generation key in their own wallet;
--     no privileged party (not even canonical morphit.io) ever
--     needs the treasury's view key.
--
-- Decentralization properties:
--   - EVERY indexer can verify EVERY payment independently using
--     the same public information.  No central instance required.
--   - Canonical morphit.io is one indexer among many; nothing
--     special about its verification verdict.
--   - Federation tolerates any single instance being down;
--     verification never depends on canonical's availability.
--
-- The column is nullable so existing rows from before this
-- migration (later+) keep `tx_proof IS NULL`.  New XMR orders
-- after this migration MUST include a tx_proof; the order
-- handler's structural validator enforces presence + format.
ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS tx_proof TEXT;

COMMENT ON COLUMN orders.tx_proof IS
    'XMR per-payment proof string (Monero `get_tx_proof` output).  '
    'Required when fee_method=xmr (Part 108++); null for blurt/btc/'
    'waived_first_buy.  Verified against (txid, treasury_address) '
    'via Monero explorer or local monerod RPC — no view key needed.';

-- ─── Migration v30 — Operator-scoped payout queue ─────────────
--
-- Adds `operator_tag` column to `orders` and indexes it for the
-- low-balance scanner's candidate query.  Closes a federation-
-- cost gap: older, every operator's relay queued payouts
-- (welcome bonus, low-balance refill, operator-payout 90%
-- share, loyalty milestone BP) on EVERY morphit op it saw on
-- chain, not just ops served by their own instance.  Result:
-- N operators in the federation → N× treasury spend on every
-- payout-triggering op.
--
-- The design uses the EXISTING `operator_tag` field on the
-- order op payload (set by the frontend from each instance's
-- runtime config).  Each operator's indexer compares the op's
-- `operator_tag` against `MORPHIT_INSTANCE_OPERATOR_TAG`; only
-- the operator whose tag matches queues the payout.  Other
-- operators record the op for orderbook + audit purposes but
-- skip the queue insert.  No new on-chain field; no new
-- privacy leak; uses already-published data.
--
-- For feedback ops (welcome bonus), the gate is the CITED
-- order's `operator_tag` — looked up from the orders table.
-- A feedback op citing an order from another operator's
-- instance will not trigger this operator's welcome bonus.
--
-- For low-balance refills, the scanner's candidate selection
-- joins on `orders.operator_tag = MY tag` so an operator
-- refills only users whose orders attribute to their
-- instance.  Users active across multiple instances may be
-- refilled by each instance independently (per-instance
-- cooldown applies); this is acceptable — they ARE active
-- users of each.
--
-- Backward-compat: column is NULLABLE.  Pre-Part-111 orders
-- (none in production — zero live instances) stay NULL.  The
-- gate treats NULL as "no operator attributed" → no queue
-- insert anywhere.  Pre-launch reality means this compat is
-- for replay tests only.

ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS operator_tag TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_operator_tag_account_created
    ON orders (operator_tag, account, created_at);

COMMENT ON COLUMN orders.operator_tag IS
    'Operator-attribution: the tag set by the instance the user '
    'submitted the order through (e.g. "morphit", "example-'
    'community").  Same value as on operator_attribution_events. '
    'Used to gate per-operator payout queue inserts (welcome '
    'bonus, low-balance refill, operator-payout, loyalty BP) — '
    'only the operator whose MORPHIT_INSTANCE_OPERATOR_TAG '
    'matches this column queues the payout.  Migration v30 '
    '(Part 111).';

-- ─── Migration v31 — Signal C: one-way pile-on detection ───────
--
-- Adds the `one_way_pile_on` table for Signal C — the third self-
-- trade / reputation-attack heuristic.  Complements Signals A and B
-- (defined in ADR-0009 §5), which catch self-trade clusters
-- attempting to INFLATE reputation:
--
--   - Signal A flags accounts created by the same creator with
--     close-timed first activity → `related_accounts`.
--   - Signal B flags pairs exchanging ≥3 mutual 5-star reviews
--     within 7 days, with no third-party feedback from either
--     side → `suspicious_reciprocity`.
--
-- Signal C is the DEFLATION mirror: a pile-on of low-rating
-- feedback from multiple reviewers concentrated on a single
-- target.  Real users may give a 1-star to a real bad actor; the
-- signal needs to distinguish from coordinated reviewer-array
-- attacks where newly-created accounts coordinate to crater a
-- competitor's reputation.
--
-- Criteria (all must hold):
--   1. ≥3 distinct reviewers targeting the same subject
--   2. Each reviewer's rating(s) to that subject avg ≤2 (low)
--   3. All reviews posted within a 7-day window
--   4. All reviewer first_activity_at falls within a 14-day
--      window (newly-active cluster, vs varied real-user histories)
--   5. Each reviewer's distinct_subjects in their last 30 days of
--      activity is ≤2 (focused on this target, not diversified
--      across the marketplace)
--
-- Criterion 5 is the key false-positive guard.  A real user who
-- reviewed 5 different traders in the last month and gave one a
-- 1-star isn't a sock — distinct_subjects=5.  A sock whose only
-- Morphit feedback activity is leaving 1-star reviews on the
-- target has distinct_subjects=1.
--
-- Storage: one row per (subject, detected_at_window_id) pair,
-- with the list of attacking reviewers embedded as JSONB.  Unlike
-- Signal A/B which are pairwise, Signal C is N-to-1, so the
-- canonical-pair (a, b) shape doesn't apply — the subject is the
-- victim and there are 3+ attackers.
--
-- Effect on summary aggregates: the feedback API's summary CTE
-- (apps/indexer/src/api/feedback.ts) excludes rows where the
-- (reviewer, subject) pair appears in this table.  The list page
-- still returns these rows (so the subject can see what's being
-- alleged about them), just like Signal A/B treatment.

CREATE TABLE IF NOT EXISTS one_way_pile_on (
    id              BIGSERIAL PRIMARY KEY,
    subject         TEXT NOT NULL,
    detected_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Window the pile-on was detected in: ISO date of the day
    -- the detector ran, so re-runs the same day don't insert
    -- duplicates for the same (subject, day).
    detection_date  DATE NOT NULL DEFAULT CURRENT_DATE,
    attacking_reviewers JSONB NOT NULL,
    avg_rating      NUMERIC(3, 2) NOT NULL,
    review_count    INTEGER NOT NULL,
    review_window_days INTEGER NOT NULL,
    activity_cluster_days INTEGER NOT NULL,
    -- Idempotency: the same subject can only be flagged once per
    -- detection day.  If the attackers grow over time, a new row
    -- appears the next day with the expanded set.
    UNIQUE (subject, detection_date)
);

CREATE INDEX IF NOT EXISTS one_way_pile_on_subject_idx
    ON one_way_pile_on (subject, detection_date DESC);

COMMENT ON TABLE one_way_pile_on IS
    'Signal C (Part 113): coordinated low-rating pile-on detection. '
    'Flags subjects who receive 3+ low-star reviews from reviewers '
    'with clustered first-activity timestamps and narrow review '
    'diversity.  Excluded from feedback summary aggregates the '
    'same way Signals A and B are.  Advisory not dispositive — '
    'flagged feedback still appears on the subject''s public '
    'profile list page (with the suppression chip surfaced via '
    'the API''s per-row `suppressed: true` flag, added Part 118), '
    'just doesn''t drive the numeric rating.';

-- ─────────────────────────────────────────────────────────────────
-- v32 — multi-network asset support (USDT)
-- ─────────────────────────────────────────────────────────────────
--
-- Adds `asset_network` column to `orders` for multi-network
-- tradable assets.  Originally USDT-only launch
-- (ERC-20/TRC-20/SPL/BEP-20); a later change added USDC as a
-- second multi-network asset (ERC-20/SPL/Base/Polygon); Part
-- 122 a later change added DAI as a third (ERC-20/Polygon/Base/Arbitrum).
-- Single-network assets (BTC, XMR, BLURT, BCH, LTC, DASH, DOGE, ZEC, ARRR, DCR, SOL, ETH, XRP,
-- ECX, HIVE, STEEM, BTS) write NULL.
--
-- Pre-Part-121 rows stay NULL on this column.  Validate-time
-- gates in the order handler:
--   - asset='USDT' MUST have asset_network non-null and in
--     ('erc20', 'trc20', 'spl', 'bep20')
--   - asset='USDC' MUST have asset_network non-null and in
--     ('erc20', 'spl', 'base', 'polygon')   -- a later change added
--   - asset='DAI' MUST have asset_network non-null and in
--     ('erc20', 'polygon', 'base', 'arbitrum')   -- a later change added
--   - any other asset MUST have asset_network NULL
--
-- The combined constraint mirrors the registry rule:
-- `supportedNetworks` is a singleton for every coin but the three
-- stablecoins; a 4-element list for USDT (erc20/trc20/spl/bep20); a
-- 4-element list for USDC (erc20/spl/base/polygon); a 4-element
-- list for DAI (erc20/polygon/base/arbitrum).  The wire-format-
-- frozen `fee_method` enum stays at exactly
-- `'blurt'|'waived_first_buy'|'btc'|'xmr'` (the trade-only rule) —
-- `asset_network` is a SEPARATE column from fee_method and never
-- conflates with it.
--
-- Index: per-network filtering on the orderbook query path
-- (`asset = 'USDT' AND asset_network = 'trc20'`, `asset =
-- 'USDC' AND asset_network = 'base'`, and `asset = 'DAI' AND
-- asset_network = 'arbitrum'` are all expected hot queries).
-- No standalone idx on asset_network because asset is always
-- specified before network in any query the frontend issues.

ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS asset_network TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_asset_asset_network
    ON orders (asset, asset_network)
    WHERE asset_network IS NOT NULL;

COMMENT ON COLUMN orders.asset_network IS
    'Part 121 / cp30 / cp31: sub-network identifier for multi-network '
    'assets (USDT, USDC, and DAI today).  For USDT: one of '
    '''erc20''/''trc20''/''spl''/''bep20''.  For USDC: one of '
    '''erc20''/''spl''/''base''/''polygon''.  For DAI: one of '
    '''erc20''/''polygon''/''base''/''arbitrum''.  NULL for every '
    'other asset.  Pinned at post time so cross-network sends '
    'are impossible — buyer sees the network on the order row '
    'before agreeing to trade.  Note that USDC ERC-20, Base, and '
    'Polygon addresses all share the EVM 0x[40-hex] format, and '
    'ALL FOUR DAI networks share that same format; this column '
    'is the only thing telling the sender which chain.';

-- ─────────────────────────────────────────────────────────────────
-- v33 — Web Push subscription storage + delivery queue
-- ─────────────────────────────────────────────────────────────────
--
-- Honors the FAQ entry `push_notifications_privacy` (user
-- chooses self-hosted / standard / off; payload E2E encrypted
-- per RFC 8291 by the web-push library; operator sees only
-- the subscription endpoint, never the message content).
--
-- Two tables:
--
--   push_subscriptions — one row per (account, endpoint) pair.
--     Endpoint is the URL the browser's push service issued to
--     the client when pushManager.subscribe() ran; the relay
--     POSTs encrypted payloads here to deliver pushes.  p256dh
--     and auth are the client's ephemeral keypair components
--     used by the web-push library to encrypt payloads (RFC 8291).
--
--     Privacy:
--       - Subscription endpoints expose which push service
--         (FCM = Google, autopush = Mozilla, web.push.apple.com
--         = Apple) the browser uses.  This is normal for Web
--         Push; the alternative is no push at all.
--       - No IP address is ever stored.
--       - Rows are deleted automatically when the push service
--         returns 410 Gone (subscription expired) or 404 Not
--         Found (subscription explicitly cancelled).
--       - User can unsubscribe explicitly via the UI, which
--         calls /v1/push/unsubscribe and removes the row.
--
--   push_pending — durable delivery queue.  When the indexer
--     detects a notify-worthy event (order filled, payment
--     marked, feedback arrived, chat message received) for an
--     account that has a live subscription, it INSERTs a row
--     here with the payload metadata.  The relay's push-sender
--     worker drains the queue, attempts delivery, and either
--     deletes (on success) or schedules a retry / deletes the
--     subscription (on terminal failure).
--
-- Naming follows the existing relay_pending_transfers pattern
-- (ADR-0011) since the relay owns the worker that drains both
-- queues from the indexer's database.

-- ─── v33.1: push_subscriptions ─────────────────────────────────
CREATE TABLE IF NOT EXISTS push_subscriptions (
    -- Account the subscription belongs to.  References the chain
    -- posting-account name (e.g. 'alice') that proved ownership
    -- by signing the subscribe request with their posting key.
    account             TEXT        NOT NULL,

    -- Push service endpoint URL the browser issued at subscribe
    -- time.  Globally unique per browser/device/origin.  Used
    -- as the PRIMARY KEY's second column because one account
    -- may have multiple devices subscribed.
    endpoint            TEXT        NOT NULL,

    -- Browser-generated ephemeral P-256 public key for payload
    -- encryption (RFC 8291).  Base64url-encoded.
    p256dh              TEXT        NOT NULL,

    -- Browser-generated 16-byte client-shared secret used as the
    -- HKDF salt for payload encryption.  Base64url-encoded.
    auth                TEXT        NOT NULL,

    -- No longer stored (v66): always NULL. It once held the
    -- subscriber's User-Agent string; v66 cleared existing values.
    user_agent          TEXT,

    -- Always 'standard' (the browser's push service: FCM/autopush/
    -- APNS). 'self_hosted' is allowed by the check but nothing
    -- writes it.
    privacy_mode        TEXT        NOT NULL
        CHECK (privacy_mode IN ('standard', 'self_hosted')),

    -- When the subscription was created.  Used for the UI's
    -- "subscribed since" display and operator-side metrics
    -- ("how many subscriptions are over 90 days old / likely
    -- stale").  No IP, no fingerprinting data.
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Updated on every push delivery attempt (success or failure)
    -- so operators can spot stale subscriptions before the push
    -- service returns 410.  NULL until first delivery attempt.
    last_delivery_at    TIMESTAMPTZ,

    -- Count of consecutive delivery failures.  Reset to 0 on any
    -- 2xx response from the push service.  When this exceeds
    -- MAX_CONSECUTIVE_FAILURES (default 5), the row is deleted
    -- on the next failure — the subscription is presumed dead
    -- even if the push service hasn't returned a 410 yet.
    consecutive_failures INTEGER    NOT NULL DEFAULT 0,

    -- Locale tag the user subscribed with (e.g. 'en', 'zh-CN').
    -- Used by the indexer to localize push payload title/body
    -- strings at enqueue time.  Defaults to 'en' for any
    -- subscription that didn't include a locale..
    locale              TEXT        NOT NULL DEFAULT 'en',

    -- Categories this device has OPTED OUT of (blocklist).  Empty
    -- '{}' means nothing muted = every category on, which is the
    -- older behaviour, so existing rows keep receiving all
    -- pushes until their client next re-syncs.  The push-sender
    -- skips a device whose array contains the pending row's
    -- category, so the per-category Settings toggle now governs
    -- Web Push (tab-closed) just as it already governed the
    -- in-page (tab-open) path.  (v40).
    muted_categories    TEXT[]      NOT NULL DEFAULT '{}',

    PRIMARY KEY (account, endpoint)
);

CREATE INDEX IF NOT EXISTS push_subscriptions_account_idx
    ON push_subscriptions (account);

-- the feedback + chat handlers do
-- `WHERE account = $1 ORDER BY created_at DESC LIMIT 1` on every
-- enqueue.  The single-column account index makes WHERE fast but
-- forces a heap sort over matched rows.  A composite index with
-- DESC ordering serves the query plan in O(log n) end-to-end.
CREATE INDEX IF NOT EXISTS push_subscriptions_account_created_idx
    ON push_subscriptions (account, created_at DESC);

-- v33.1a — locale column added so the indexer
-- can localize push payload strings at enqueue time.  Idempotent
-- with the inline column in the CREATE TABLE above; ALTER stays
-- as a no-op on fresh later installs and runs on
-- upgrades.
ALTER TABLE push_subscriptions
    ADD COLUMN IF NOT EXISTS locale TEXT NOT NULL DEFAULT 'en';

COMMENT ON TABLE push_subscriptions IS
    'Part 122 cp13: Web Push subscription store.  Each row '
    'is one (account, browser device) pairing.  Operator can '
    'see WHICH push services accounts are subscribed via, but '
    'NEVER sees payload content (E2E encrypted by web-push '
    'library per RFC 8291) and NEVER stores subscriber IPs. '
    'Part 122 cp14 — `locale` column added so push titles/bodies '
    'are localized at enqueue time per the user''s most-recent '
    'subscribe locale.';

-- ─── v33.2: push_pending — delivery queue ──────────────────────
CREATE TABLE IF NOT EXISTS push_pending (
    -- Surrogate key so the worker can claim rows atomically with
    -- SELECT ... FOR UPDATE SKIP LOCKED.
    id                  BIGSERIAL   PRIMARY KEY,

    -- Account the push targets.  Worker joins to
    -- push_subscriptions on account to find all the user's
    -- devices.
    account             TEXT        NOT NULL,

    -- Notification category — order / chat / feedback.  Matches
    -- the per-category preferences toggle in the UI; the worker
    -- skips devices whose user opted-out of this category at
    -- subscribe time (the client filters before subscribing, but
    -- we re-check here for defence-in-depth).
    category            TEXT        NOT NULL
        CHECK (category IN ('order', 'chat', 'feedback')),

    -- The notification title shown to the user (the bold line
    -- of the OS notification).  Already localized at insert
    -- time by the indexer; the worker emits it as-is.
    title               TEXT        NOT NULL,

    -- The notification body (the second line of the OS
    -- notification).  May be the empty string for title-only
    -- pushes.  Already localized.
    body                TEXT        NOT NULL,

    -- An opaque URL the click handler should open when the user
    -- taps the notification.  Always relative to the instance
    -- origin (e.g. '/order/alice/buy-btc-eur-1234'); the SW
    -- prepends location.origin.
    click_path          TEXT,

    -- When the source event occurred (NOT when this row was
    -- created).  Used by the worker to drop pushes for events
    -- older than MAX_PUSH_AGE (default: 1 hour) — pushing a
    -- "your order filled" message 6 hours after the fact is
    -- worse than not pushing at all.
    event_at            TIMESTAMPTZ NOT NULL,

    -- When this row was inserted by the indexer.  Used for
    -- ordering by FIFO + age-based draining.
    enqueued_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Optional shared dedup tag matching the client's in-page
    -- notificationTag (e.g. 'morphit-trade-<permlink>').  When set,
    -- the sender emits it as the push payload's eventId, so the
    -- service worker's tag `morphit-<category>-<eventId>` is
    -- byte-identical to the in-page notification's tag and the
    -- browser collapses the two into one.  NULL for pushes with no
    -- in-page counterpart (plain chat / feedback / featured-bid) —
    -- the sender then tags on the queue-row id..
    notification_id     TEXT
);

CREATE INDEX IF NOT EXISTS push_pending_enqueued_at_idx
    ON push_pending (enqueued_at);

CREATE INDEX IF NOT EXISTS push_pending_account_idx
    ON push_pending (account);

COMMENT ON TABLE push_pending IS
    'Part 122 cp13: durable Web Push delivery queue.  Mirrors '
    'the relay_pending_transfers pattern (ADR-0011) — indexer '
    'enqueues, relay worker drains.  Drops events older than '
    'MAX_PUSH_AGE (~1h) instead of pushing stale notifications. '
    'cp15: per-row retry was originally planned via an `attempts` '
    'column but removed — the worker deletes pending rows after '
    'fan-out (no per-event retry) and instead handles transient '
    'failures at the SUBSCRIPTION level via '
    'push_subscriptions.consecutive_failures.';

-- v33.2a — drop the dead `attempts` column.  Idempotent
-- so later fresh installs (where the column was never created)
-- and upgrades (where it WAS) both succeed.
ALTER TABLE push_pending DROP COLUMN IF EXISTS attempts;

-- ─── v34: review_concentration (Signal D) ───────────
-- Closes "Signal B evasion via diversification".
-- Signal B requires distinct_subjects=1 (only reviewed the target).
-- A smart attacker reviews 2-3 throwaway third parties to evade.
-- Signal D catches the diversifying attacker:
--
--   (reviewer, dominant_subject) is flagged when ≥80% of the
--   reviewer's recent feedback rows go to the same subject AND
--   the reviewer has posted ≥5 reviews in the window AND the
--   subject is also a high-star recipient from this reviewer
--   AND the pair is mutually reviewing (subject reviews reviewer
--   back with similar high concentration).
--
-- The (reviewer, dominant_subject) pair is the unit of flagging.
-- The aggregate-exclusion logic in feedback.ts/orderbook.ts/
-- orderbookStream.ts joins on this to drop those rows from the
-- weighted_rating computation.
--
-- ON CONFLICT DO NOTHING semantics — once flagged, the pair stays
-- flagged.  False-positive recovery is operator-side (DELETE row).
CREATE TABLE IF NOT EXISTS review_concentration (
    reviewer         TEXT NOT NULL,
    dominant_subject TEXT NOT NULL,
    detected_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    concentration_pct NUMERIC(5, 2) NOT NULL CHECK (concentration_pct >= 0 AND concentration_pct <= 100),
    review_count     INTEGER NOT NULL CHECK (review_count >= 0),
    window_days      INTEGER NOT NULL,
    PRIMARY KEY (reviewer, dominant_subject)
);
CREATE INDEX IF NOT EXISTS review_concentration_subject_idx
    ON review_concentration (dominant_subject);

-- ─── v35: price_drift_baseline (defense B) ──────────────
-- Persisted 7-day moving baseline per (asset, denominationFiat)
-- pair.  Used by the drift monitor (apps/indexer/src/indexer/price/
-- driftMonitor.ts) to detect slow-drift attacks where each refresh-
-- cycle move is within the per-cycle smoothing cap but the
-- cumulative drift is large.
--
-- The baseline is updated on every successful price commit via an
-- exponential time-decay average (24h half-life by default).
-- `above_threshold_since` tracks when the current price first
-- entered the "diverged" band; sustained divergence beyond
-- DRIFT_ALERT_SUSTAINED_HOURS (24h) fires an alert.
--
-- Defense #7 (restart-bypass): persistence here means an indexer
-- restart doesn't reset the baseline, so an attacker can't time
-- manipulation to restarts.
--
-- B does NOT auto-correct the price — auto-correction is itself an
-- attack vector (an attacker games the baseline to force a
-- "correction" toward their target); B only makes the drift loudly
-- visible (logs + /v1/health) for operator response.  Wired.
--
-- One row per pair; the table never grows large (~10s of rows at
-- most, one per asset Morphit tracks).
CREATE TABLE IF NOT EXISTS price_drift_baseline (
    asset                  TEXT NOT NULL,
    denomination_fiat      TEXT NOT NULL,
    baseline_price         NUMERIC(38, 18) NOT NULL CHECK (baseline_price > 0),
    baseline_updated_at    TIMESTAMPTZ NOT NULL,
    above_threshold_since  TIMESTAMPTZ,
    PRIMARY KEY (asset, denomination_fiat)
);

-- ───────────────────────────────────────────────────────────────────
-- Defense F: cross-instance peer price observations
-- ───────────────────────────────────────────────────────────────────
--
-- ADR-0041 cross-instance peer disagreement detector.
--
-- Periodically (default every 30 minutes), the indexer queries
-- each federation peer's `/v1/price/morphit-native/receipt`
-- endpoint and records what they reported.  Then it computes the
-- median across all peers in the recent window and compares
-- with its own derived price.  Sustained disagreement >25% for
-- >4 hours fires an alert in the indexer logs and surfaces on
-- /v1/health.
--
-- Why this defense matters: designed the morphit_native
-- fetcher with several manipulation defenses (sybil filtering,
-- per-trader caps, tier hierarchy).  Defense F (the deferred
-- item) catches the case where an operator's *own* indexer is
-- compromised or geographically isolated and is reporting a
-- different price than the rest of the federation.  Peers in
-- aggregate provide a sanity check that no single indexer can
-- fake.
--
-- Sybil resistance for PEERS (not traders):
--   - Only `known_instances` with last_probe_status = 'good' OR
--     'quiet' are queried (the federation prober already vetted
--     them).
--   - Require ≥3 peers to fire an alert (configurable).
--   - Use MEDIAN, not mean — one outlier can't shift the result.
--
-- Different-denomination peers are excluded from the comparison
-- (we can't compare EUR-denominated peer's BLURT price to our
-- USD-denominated BLURT price without a USD/EUR oracle, which
-- would defeat the self-sovereign premise).
--
-- TTL: observations older than 7 days are cleaned up periodically.
-- Keeps the table bounded (~ peers × 1 row per 30 min × 7 days
-- ≈ a few thousand rows in steady state).
CREATE TABLE IF NOT EXISTS price_peer_observations (
    peer_origin            TEXT NOT NULL,
    asset                  TEXT NOT NULL,
    denomination_fiat      TEXT NOT NULL,
    observed_price         NUMERIC(38, 18) NOT NULL CHECK (observed_price > 0),
    observed_at            TIMESTAMPTZ NOT NULL,
    -- 'morphit_native' if peer's receipt said the price came
    -- from their morphit_native fetcher, or 'unknown' if their
    -- receipt didn't include a source tag (older peers, etc.).
    -- We only use 'morphit_native' observations for the peer
    -- median; that's the cleanest cross-instance comparison
    -- (apples to apples — both sides derived from on-platform
    -- trade data, not from external sources both of us pulled
    -- from anyway).
    source_native          TEXT NOT NULL DEFAULT 'unknown'
);

-- Median queries scan recent observations for a given (asset,
-- denomination_fiat) pair within a time window — this index
-- makes that fast.
CREATE INDEX IF NOT EXISTS price_peer_observations_by_pair_recent
ON price_peer_observations (asset, denomination_fiat, observed_at DESC);

-- Cleanup: a periodic job DELETEs WHERE observed_at < now() - 7 days.
-- Index supports the bounded scan.

-- ─── v36: accounts.posting_pubkey ─────────────────────
-- Morphit indexer — migration v36.
--
-- Stores each account's PRIMARY posting public key (base58 "BLT…"
-- string) so order cards can show the truncated "(BLT5vw…7Bjw)"
-- identity anchor WITHOUT the frontend resolving it per-card from
-- the chain (which for a whole orderbook list would be N lookups —
-- against the tiny-footprint priority). NOT display-only any more
-- (v1.18.0): the federated fast path verifies pushed chat against this
-- column, so a stale or planted key here is a security fault. See
-- posting_key_reconciled (v61, v62) for when it is trusted as it stands.
--
-- Population is two-pronged (see dispatcher.ts + the startup
-- backfill in main.ts / postingKeyBackfill.ts):
--   1. On account_create ingest, the primary posting key is read
--      straight from the op's posting authority (unconfirmed since
--      v62 — the reconcile loop confirms it against the chain).
--   2. A bounded startup backfill fetches the key from the chain
--      (condenser_api.get_accounts) for any account still NULL —
--      covering accounts created before this migration. Keys that
--      rotate later are recorded by the dispatcher from account_update
--      ops (unconfirmed) and confirmed by the reconcile loop
--      (postingKeyBackfill.ts). NULL simply means "not captured yet";
--      the card omits the posting-key line for that trader until it fills.
ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS posting_pubkey TEXT;
-- ─── v37: orders.accepted_assets (barter accepted-crypto set) ───
-- A BARTER (goods/services) listing settles in one of a SET of cryptos
-- the seller accepts.  This column pins that set on the order row so
-- the orderbook can (a) show buyers which cryptos they can pay in and
-- (b) refuse a buyer's chosen crypto that isn't on the list.  NULL for
-- every crypto asset (they settle in themselves); non-empty for BARTER.
ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS accepted_assets TEXT[];

-- GIN index for "barter orders that accept <crypto>" containment
-- queries (accepted_assets @> ARRAY['XMR']).  Partial: only barter
-- rows have a non-null set, so the index stays tiny.
CREATE INDEX IF NOT EXISTS idx_orders_accepted_assets
    ON orders USING GIN (accepted_assets)
    WHERE accepted_assets IS NOT NULL;

COMMENT ON COLUMN orders.accepted_assets IS
    'cp425: for a BARTER (goods/services) order, the non-empty set of '
    'crypto tickers the seller accepts as settlement (e.g. '
    '{XMR,BTC,DOGE}).  Each is a real crypto ticker in ASSET_TICKERS '
    '(never BARTER itself, never a goods asset).  A buyer may only '
    'settle in a crypto on this list.  NULL for every crypto asset — '
    'those settle in themselves and have no accepted-set.';
-- ─── v38: index accounts.posting_pubkey (key-references reverse lookup) ───
-- v36 added the column but no index — it was only ever SELECTed by account
-- name (the PK).  the /v1/chain/key-references union does a REVERSE lookup
-- (SELECT name WHERE posting_pubkey = ANY(...)) on every posting-key login to
-- auto-resolve pre-fork accounts the chain's account_by_key plugin misses.
-- Without this index that seq-scans the accounts table.  Partial (NOT NULL):
-- un-backfilled rows are never a lookup target, and the backfill's own
-- `WHERE posting_pubkey IS NULL` scan wants them excluded here anyway.
CREATE INDEX IF NOT EXISTS idx_accounts_posting_pubkey
    ON accounts (posting_pubkey)
    WHERE posting_pubkey IS NOT NULL;

-- ─── v39: chat read-state is per DISCUSSION, not per peer ───
-- Requirement: reading one thread with a user must not mark that user's other threads as read,
-- like email.
--
-- The key column is never NULL: it is part of the primary key, and Postgres
-- treats NULLs as DISTINCT in a unique index, so two NULL rows for the same
-- (reader, peer) would both insert and the ON CONFLICT upsert would never fire.
--
--   '*'  legacy PEER-WIDE ack — what every older client sent, and what an
--        old client still sends. Existing rows are peer-wide by definition, so
--        the DEFAULT backfills them correctly and nothing looks unread on
--        upgrade day.
--   ''   the thread that cites no order — a real discussion of its own.
--   else the permlink of the order the discussion is about.
--
-- Neither '*' nor '' is a legal Blurt permlink, so no thread collides with a
-- sentinel. Unread is evaluated against MAX(thread ack, peer-wide ack).
--
-- DOWNGRADE HAZARD: an indexer older than an earlier fix upserts with
-- `ON CONFLICT (reader_account, peer_account)`, and that constraint no longer
-- exists. Rolling the indexer back after this migration breaks chat read acks
-- until it is rolled forward again. Nothing else is affected.
ALTER TABLE chat_read_state
    ADD COLUMN IF NOT EXISTS order_permlink TEXT NOT NULL DEFAULT '*';

ALTER TABLE chat_read_state
    DROP CONSTRAINT IF EXISTS chat_read_state_pkey;

ALTER TABLE chat_read_state
    ADD PRIMARY KEY (reader_account, peer_account, order_permlink);

COMMENT ON COLUMN chat_read_state.order_permlink IS
    'The discussion this ack is for: a permlink, or '''' for the order-less thread, or ''*'' for a legacy peer-wide ack.';

-- ─── v40: push_subscriptions.muted_categories ───
-- The per-category Settings toggle governed the in-page (tab-open)
-- notification path but was silently ignored by Web Push (tab-closed):
-- the push-sender fanned every chat / order / feedback push out to
-- every subscribed device regardless of the account's toggles. This
-- gives each device the state the sender was missing.
--
-- BLOCKLIST, not allowlist: the array names the categories the user
-- turned OFF. Empty '{}' = nothing muted = all on = the older
-- behaviour, so every existing subscription keeps receiving everything
-- until its client next re-syncs (no surprise silence on upgrade). It
-- is also future-proof — a new category is on by default until muted,
-- with no further migration. The push-sender skips a device whose
-- muted_categories contains the pending row's category.
--
-- Idempotent with the inline column in the push_subscriptions CREATE
-- TABLE above and with the v40 migration in migrations.ts.
ALTER TABLE push_subscriptions
    ADD COLUMN IF NOT EXISTS muted_categories TEXT[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN push_subscriptions.muted_categories IS
    'Categories this device has OPTED OUT of (blocklist). Empty = all on. The push-sender skips a device whose array contains the notification''s category.';

-- ─── v41: push_pending.notification_id (dedup tag) ───
-- An order-signal chat message fired TWO notifications for the
-- recipient with an open-but-unfocused tab: the in-page trade listener
-- and the category='order' Web Push each showed one, with different
-- tags, so the browser didn't collapse them. This column carries the
-- SAME tag id the in-page path uses ('morphit-trade-<permlink>'); the
-- sender emits it as the push eventId, making the SW tag
-- `morphit-order-morphit-trade-<permlink>` identical to the in-page
-- one → the browser shows a single notification. NULL for pushes with
-- no in-page counterpart (the sender falls back to the queue-row id).
-- Idempotent with the inline column in the push_pending CREATE TABLE
-- above and with the v41 migration in migrations.ts.
ALTER TABLE push_pending
    ADD COLUMN IF NOT EXISTS notification_id TEXT;

COMMENT ON COLUMN push_pending.notification_id IS
    'Optional shared dedup tag matching the in-page notificationTag (e.g. ''morphit-trade-<permlink>''). NULL → the sender tags on the queue-row id.';

-- ─── v42: chat_folders (encrypted chat folder organization) ───
-- Per-account ENCRYPTED chat folder state: which threads
-- the user keeps in Inbox / Starred (everything else is Archived by default),
-- synced across devices. The client encrypts the thread lists with a
-- posting-key-derived key, so the indexer stores + serves OPAQUE ciphertext and
-- never learns a user's chat organization. Written ONLY by the
-- morphit_chat_folders_v1 handler; latest broadcast (by block) wins.
-- Idempotent with the v42 migration in migrations.ts.
CREATE TABLE IF NOT EXISTS chat_folders (
    account TEXT PRIMARY KEY,
    enc TEXT NOT NULL,
    source_block_num BIGINT NOT NULL,
    source_trx_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE chat_folders IS
    'Per-account ENCRYPTED chat folder organization (which threads are kept in Inbox/Starred; all others Archived). Opaque ciphertext — encrypted client-side with a posting-key-derived key, so the indexer never learns a user''s chat organization. Written only by morphit_chat_folders_v1; latest by block wins.';

-- ─── v43: push_pending.source_trx_id (fast-notification dedup) ───
-- Fast notifications. The head-block tailer (chatHeadTailer.ts) now enqueues the
-- chat Web Push ~5s after send, alongside the durable handler (~irreversible).
-- Both set source_trx_id = the on-chain trx id; the partial UNIQUE index makes
-- the later INSERT a no-op, so the recipient gets exactly ONE notification —
-- fast when the tailer wins. featureBid/feedback leave source_trx_id NULL
-- (single-path, no dedup); the partial index ignores NULLs.
-- (True at v43 only — feedback became two-path and keyed in v1.5.5, namespaced
-- in v1.18.0. The v60 section at the end of this file restates the comment.)
-- Idempotent with the v43 migration in migrations.ts.
ALTER TABLE push_pending
    ADD COLUMN IF NOT EXISTS source_trx_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS push_pending_account_source_trx_uidx
    ON push_pending (account, source_trx_id)
    WHERE source_trx_id IS NOT NULL;

COMMENT ON COLUMN push_pending.source_trx_id IS
    'cp471 fast-notifications dedup key: the on-chain trx id of the source message. The fast head-block enqueue and the durable enqueue of the same message share it; the partial UNIQUE (account, source_trx_id) makes the later INSERT a no-op so exactly one push is delivered. NULL for single-path pushes (featureBid/feedback); the partial index ignores NULLs.';

-- ─── v44: orders.status += 'completed' (v1.5.0 order-complete op) ───
-- New morphit_order_complete_v1 op: the order OWNER marks a finished
-- trade done, flipping the order from 'live' to 'completed' so it
-- leaves the public orderbook (second removal path parallel to
-- morphit_order_cancel_v1). Postgres can't modify a CHECK in place;
-- drop and re-add. 'completed' is strictly additive, so the re-add
-- validates existing rows safely. Idempotent with the v44 migration
-- in migrations.ts.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (
    status IN ('live', 'cancelled', 'expired', 'completed')
);

-- ─── v45: user_settings (v1.5.0 settings-to-chain mirroring) ───
-- One ENCRYPTED blob per account mirroring device-local settings
-- (notification prefs + quiet hours, privacy toggles, syndication
-- targets, hidden accounts, UI preferences) so they follow the user
-- to a fresh device. Encrypted client-side with a posting-key-derived
-- key (settingsCrypto) — the indexer only ever stores opaque
-- ciphertext, never learning a user's preferences or which accounts
-- they've hidden. Written ONLY by morphit_settings_v1; full-replace,
-- latest broadcast (by block) wins. Same shape as chat_folders.
-- Idempotent with the v45 migration in migrations.ts.
CREATE TABLE IF NOT EXISTS user_settings (
    account TEXT PRIMARY KEY,
    enc TEXT NOT NULL,
    source_block_num BIGINT NOT NULL,
    source_trx_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE user_settings IS
    'Per-account ENCRYPTED device-local settings mirror (notifications/quiet-hours, privacy, syndication, hidden accounts, preferences) so settings follow the user to a fresh device. Opaque ciphertext — encrypted client-side with a posting-key-derived key, so the indexer never learns a user''s preferences or hidden accounts. Written only by morphit_settings_v1; latest by block wins.';

-- ─── v46: orders.completed_counterparty (v1.5.5 both-sides trade credit) ───
-- The OTHER party of a completed trade, named by the order owner in the
-- morphit_order_complete_v1 payload. Without it, only the order OWNER could
-- ever be credited a completed trade — the counterparty owns no order of their
-- own, so they'd read "0 trades" forever no matter how many trades they
-- completed. Optional: NULL when the completing client didn't name one, and for
-- every pre-v1.5.5 completion.
-- Idempotent with the v46 migration in migrations.ts.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS completed_counterparty TEXT;

COMMENT ON COLUMN orders.completed_counterparty IS
    'v1.5.5: the account the owner traded WITH on this completed order, as named in the morphit_order_complete_v1 payload. Lets the counterparty (who owns no order of their own) be credited the completed trade. NULL when the completing client did not name one, or for pre-v1.5.5 completions.';

-- Trade credit is looked up BY counterparty ("how many completed trades does
-- account X have?"), which no existing index serves: the orders PK leads with
-- `account` (the owner), so a counterparty lookup would seq-scan the whole
-- table on every profile/order card render.
CREATE INDEX IF NOT EXISTS orders_completed_counterparty_idx
    ON orders (completed_counterparty)
    WHERE status = 'completed' AND completed_counterparty IS NOT NULL;

-- (v70) When a completed order was completed: the block time of the op that
-- completed it. updated_at is not that time — an attestation or the partner
-- named later moves it to that op's block time, and a fee re-check to the
-- node's own clock — so "Last trade", the trade history's order and Signal E
-- (from the consensus activation time) read this instead. NULL on every order
-- not completed. Filled for older completions by the v70 migration. In
-- schema.sql it sits with the orders table, not in the v70 section, which other
-- workspaces' smokes run on their own (without an orders table).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

COMMENT ON COLUMN orders.completed_at IS
    'v70: block time of the morphit_order_complete_v1 op that completed this order. NULL unless completed.';

-- ─── v47: push_pending.sent_at (v1.5.5 duplicate-notification fix) ───
-- The fast/durable dedup was structurally broken: the relay drained a row and
-- DELETED it (~5s after send), so when the durable handler enqueued the SAME
-- trx ~60s later, ON CONFLICT (account, source_trx_id) had nothing left to
-- conflict with and inserted a SECOND push. The row must OUTLIVE delivery for
-- the dedup key to mean anything, so the sender stamps sent_at instead of
-- deleting and a pruner reclaims it later.
-- Idempotent with the v47 migration in migrations.ts.
ALTER TABLE push_pending ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;

COMMENT ON COLUMN push_pending.sent_at IS
    'v1.5.5: when this row was delivered (or dropped as undeliverable/expired). NULL = still queued. The sender claims rows WHERE sent_at IS NULL and stamps this instead of deleting, so the row survives as the dedup tombstone for (account, source_trx_id) until a pruner reclaims it. Deleting on send is what caused duplicate notifications.';

CREATE INDEX IF NOT EXISTS push_pending_unsent_idx
    ON push_pending (enqueued_at)
    WHERE sent_at IS NULL;

CREATE INDEX IF NOT EXISTS push_pending_sent_at_idx
    ON push_pending (sent_at)
    WHERE sent_at IS NOT NULL;

-- ─── v48: trade_concentration (v1.5.5, Signal E) ──────────────────
-- The trade analogue of Signal D (review_concentration).
--
-- v1.5.5 grounds the trade count in COMPLETED ORDERS and credits the
-- counterparty the owner NAMES, which opens a farming shape none of the review
-- signals watch: once a pair has ONE verified conversation (the provable-
-- counterparty bar is per-pair, not per-trade), the owner can keep completing
-- orders naming the same confederate — one listing fee per minted trade
-- credit, forever. suspicious_reciprocity only fires on mutual REVIEWS, so it
-- never sees this.
--
-- Signal E flags an account whose completed-trade credits are >=80%
-- concentrated on a single peer over the window (>=5 trades). Same shape,
-- thresholds and rationale as Signal D — concentration PERCENTAGE rather than
-- an absolute count, so an attacker who diversifies with a couple of throwaway
-- trades still gets caught while staying focused on the target.
-- Idempotent with the v48 migration in migrations.ts.
CREATE TABLE IF NOT EXISTS trade_concentration (
    account          TEXT NOT NULL,
    dominant_peer    TEXT NOT NULL,
    detected_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    concentration_pct NUMERIC(5, 2) NOT NULL CHECK (concentration_pct >= 0 AND concentration_pct <= 100),
    trade_count      INTEGER NOT NULL CHECK (trade_count >= 0),
    window_days      INTEGER NOT NULL,
    PRIMARY KEY (account, dominant_peer)
);

CREATE INDEX IF NOT EXISTS trade_concentration_peer_idx
    ON trade_concentration (dominant_peer);

COMMENT ON TABLE trade_concentration IS
    'v1.5.5 Signal E: accounts whose COMPLETED-TRADE credits are concentrated (>=80%) on a single peer over the detection window. The trade analogue of review_concentration — v1.5.5 credits the counterparty an order owner names, so without this a pair with one verified conversation could mint unlimited trade credit at a listing fee each. Excluded from the trade count by TRADE_COUNT_SQL.';

-- ─── v52: orders.specific_barter_title (v1.9.0 inline barter label) ───
-- A BARTER (goods/services) listing lets the seller type WHAT they're
-- offering (e.g. "banana trees") inline where the summary would otherwise
-- read the generic "goods/services".  That short label — letters + single
-- internal spaces, <=24 code points (relaxed from the original
-- letters-only rule to allow multi-word wares) — is pinned here so the
-- orderbook, the order detail page, and the on-chain Blurt announcement can
-- render "…of banana trees" instead of the generic phrase.  NULL for every
-- crypto order (they have no goods to name) and for a blank barter title.
-- No index — it's a display label, never a filter/containment key.
ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS specific_barter_title TEXT;

COMMENT ON COLUMN orders.specific_barter_title IS
    'v1.9.0: for a BARTER order, the seller''s short label (letters + single internal spaces, <=24 code points) for what is on offer (e.g. banana trees), shown inline in place of the generic goods/services text and folded into the order title + on-chain announcement. NULL for crypto orders.';

-- ─── v53: releases.distribution (v1.9.x decentralized-distribution anchor) ───
-- The optional distribution anchor from morphit_release_v1 (source_sha256,
-- gpg_fingerprint, ipfs_cid, ipns_name, mirrors) was validated on ingest
-- since an earlier release but not stored.  It is now persisted so /v1/release can
-- surface ipfs_cid/ipns_name AND every instance's built-in IPFS
-- release-pinning service can read the current release's ipfs_cid from its
-- OWN indexer and `ipfs pin add` it — decentralizing release availability
-- off any single pinning provider.  NULL when the release op carried no
-- distribution block.  No index — read one-row-latest via releases_valid_idx.
ALTER TABLE releases
    ADD COLUMN IF NOT EXISTS distribution JSONB;

COMMENT ON COLUMN releases.distribution IS
    'v1.9.x: optional decentralized-distribution anchor from morphit_release_v1 (source_sha256, gpg_fingerprint, ipfs_cid, ipns_name, mirrors). Surfaced via /v1/release; read by each instance''s IPFS release-pinning service to pin ipfs_cid. NULL when the release op carried no distribution block.';

-- ─── v54: rpc_directory (v1.12.0 on-chain RPC-node directory persistence) ───
-- @morphit publishes the canonical list of public hidden-service RPC nodes as
-- morphit_rpc_v1.  The handler merges those nodes into the live pool, but a
-- restart re-indexes FORWARD past an older op, so directory-only nodes would be
-- lost until re-broadcast.  This single-row table (id=1, latest-wins by
-- block_num) persists the latest TRUSTED directory so the indexer re-merges it
-- at startup.  The baked DEFAULT_HIDDEN_BLURT_RPC_ENDPOINTS still cover Star/Jade
-- regardless; this closes the gap for any node added ONLY via the directory.
CREATE TABLE IF NOT EXISTS rpc_directory (
    id            SMALLINT     PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    endpoints     TEXT[]       NOT NULL,
    node_count    INT          NOT NULL,
    published_ts  TIMESTAMPTZ  NOT NULL,
    block_num     BIGINT       NOT NULL,
    node_names    JSONB        NOT NULL DEFAULT '{}'::jsonb,
    updated_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);

COMMENT ON TABLE rpc_directory IS
    'v1.12.0: the latest TRUSTED on-chain RPC-node directory (morphit_rpc_v1 from @morphit). Single row (id=1), latest-wins by block_num. endpoints = the flattened .onion/.b32.i2p URLs; the indexer merges them into its hidden RPC pool at startup so directory-only nodes survive a restart.';

-- ─── v55: rpc_directory.node_names (optional per-node operator handles) ───
-- Adds a sparse url→name JSONB map so a misbehaving hidden node can be
-- identified on /v1/rpc-endpoints and its operator pinged. Opt-in + cosmetic +
-- untrusted (never used to route/dedupe/trust); {} when no node set a name.
-- The column is declared inline on the CREATE TABLE above (fully-migrated head
-- schema); migration v55 adds it to already-provisioned databases.

-- ─── v56: orders.lang (orderbook language filter) ───
-- The language an order is written in — one of the 10 supported locale codes
-- (en/es/de/pl/fr/it/ru/fa/zh-CN/zh-HK). Optional/additive: NULL on every order
-- created before this feature, and untagged orders are ALWAYS shown (the filter
-- only ever hides orders that declared a DIFFERENT language).
ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS lang TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_lang
    ON orders (lang)
    WHERE lang IS NOT NULL;

COMMENT ON COLUMN orders.lang IS
    'Language the order text is written in (a SUPPORTED_LOCALES code). NULL = '
    'untagged (pre-feature or unspecified); untagged orders are never hidden by '
    'the orderbook language filter.';

-- ─── v57: operators.reg_alt_networks (on-chain hidden-service addresses) ───
-- Tor/I2P/Lokinet/ENS addresses an operator publishes on-chain via
-- morphit_operator_register_v1, so the federation can reach a clearnet-censored
-- node over Tor without a (blocked) clearnet probe. NULL when none published.
ALTER TABLE operators
    ADD COLUMN IF NOT EXISTS reg_alt_networks JSONB;

COMMENT ON COLUMN operators.reg_alt_networks IS
    'On-chain-published hidden-service addresses {tor,i2p_b32,i2p_name,lokinet,ens} '
    '(host strings, no scheme). NULL when the operator published none.';

-- ─── v58: operators.last_action_block_num (federation-probe aliveness) ───
-- Block of the most recent morphit op this operator account signed. The
-- clearnet_blocked "Fix B" probe SELECTs it to tell a censored-but-alive node
-- from a dead one. v1.15.3 read this column before it existed, crashing every
-- probe scan; added here additive/nullable and backfilled to registered_in_block.
ALTER TABLE operators
    ADD COLUMN IF NOT EXISTS last_action_block_num BIGINT;

UPDATE operators
    SET last_action_block_num = registered_in_block
    WHERE last_action_block_num IS NULL;

COMMENT ON COLUMN operators.last_action_block_num IS
    'Block of the most recent morphit op this operator account signed (advanced '
    'on every register; seeded to registered_in_block). The federation probe '
    'compares it to chain head to classify clearnet_blocked (alive) vs unreachable.';

-- ─── v59: known_instances.cached_clearnet_eliminated (zero-clearnet directory label) ───
-- The peer's clearnet_eliminated gate, captured by the federation probe from its
-- /v1/instance, so the directory card can show the strong "Zero use of clearnet
-- internet" claim (v1.16.1). Additive with a false default; the probe overwrites
-- it every cycle, older peers that don't report it stay false.
ALTER TABLE known_instances
    ADD COLUMN IF NOT EXISTS cached_clearnet_eliminated BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN known_instances.cached_clearnet_eliminated IS
    'The peer''s clearnet_eliminated gate (from its /v1/instance), cached by the '
    'federation probe. TRUE only when the peer proved every private-transport leg. '
    'Drives the strong "Zero use of clearnet internet" directory label. v1.16.1.';

-- ─── v60: push_pending.source_trx_id comment (F17b namespaced feedback key) ───
-- Comment only. v43 called the column "the on-chain trx id" and said feedback
-- left it NULL; feedback has been two-path and keyed since v1.5.5, and since
-- v1.18.0 its key is 'feedback:' || trx id so a review and a chat message in one
-- transaction no longer collide and silently drop a notification.
COMMENT ON COLUMN push_pending.source_trx_id IS
    'Dedup key shared by the fast (head-block) and durable enqueues of ONE source '
    'operation; the partial UNIQUE (account, source_trx_id) makes the later INSERT '
    'a no-op, so exactly one push is delivered. Chat: the on-chain trx id. Feedback: '
    '''feedback:'' || trx id — namespaced because one transaction can carry a chat '
    'op and a review for the same account (F17b, v1.18.0). NULL for single-path '
    'pushes (featureBid outbid); the partial index ignores NULLs. A dedup key only: '
    'nothing reads it back as a trx id.';

-- ─── v61: accounts.posting_key_reconciled (pre-upgrade key rotations) ───
-- Rows written before v1.18.0 recorded the posting key at first observation and
-- never again, so an account that rotated away from a leaked key before the
-- upgrade still holds the leaked key, and the fast path verifies against it.
-- FALSE until the key is confirmed against the chain. v1.18.0 had the dispatcher
-- write TRUE with a key from an account create; since v62 every key it reads
-- from a block (create or rotation) is FALSE — see v62. The reconcile confirms
-- them, and the fast path re-reads the chain before trusting a FALSE row.
ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS posting_key_reconciled BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN accounts.posting_key_reconciled IS
    'TRUE once posting_pubkey is known to match the chain: written by the '
    'dispatcher from an account create or account_update op, or by the boot '
    'backfill from a chain read. FALSE rows date from before v1.18.0, when the '
    'key was recorded once and never updated, and may hold a key the owner has '
    'since rotated away from; the fast path re-reads the chain before trusting one.';

-- ─── v62: accounts unconfirmed-posting-key index (E1: block keys are one endpoint's word) ───
-- Every posting key the dispatcher records — from an account create or an
-- account_update — is now UNCONFIRMED (a block is one RPC endpoint's word;
-- v1.20.0, E1), and the reconcile runs every minute
-- for the life of the process to confirm them against two agreeing operators.
-- This partial index keeps that idle pass one cheap lookup instead of a scan of
-- every account.
CREATE INDEX IF NOT EXISTS idx_accounts_posting_key_unreconciled
    ON accounts (name)
    WHERE posting_key_reconciled = FALSE;

COMMENT ON COLUMN accounts.posting_key_reconciled IS
    'TRUE once posting_pubkey is known to match the chain as confirmed by two '
    'agreeing RPC operators (the reconcile loop, or the boot fill of a NULL key). '
    'A key read from a block (an account create or an account_update) is written '
    'FALSE: blocks come from ONE endpoint, so it is that endpoint''s word until the '
    'reconcile confirms it (v1.20.0). The fast path re-reads the chain, through its '
    'quorum refresher, before trusting a FALSE row.';

COMMENT ON COLUMN operators.last_action_block_num IS
    'Block of the most recent applied Morphit op this operator account signed '
    '(any op — the dispatcher advances it; the register op too). The federation '
    'probe compares it to chain head to tell a clearnet-censored-but-alive node '
    '(clearnet_blocked) from a dead one (unreachable). Until v1.20.0 only the '
    'register op moved it, so it measured time since the last registration.';

-- ─── v63: orders.fee_rechecked_at (G3: fair, persistent BTC/XMR fee re-check) ───
-- The BTC/XMR fee re-check (apps/indexer/src/indexer/fee/externalFeeRecheck.ts)
-- records WHEN it last asked the explorers about an order, in the row, so it
-- can visit candidates least-recently-checked first IN SQL and survive a
-- restart. Before (v1.20.0, G3) the schedule lived in process memory and took
-- the oldest / never-checked rows first, so a steady or bursty flood of fake
-- orders starved a real payer's order forever. NULL = never re-checked.
-- Deliberately separate from updated_at, which the orderbook stream polls:
-- a re-check that changes nothing must not look like an order change.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS fee_rechecked_at TIMESTAMPTZ;

COMMENT ON COLUMN orders.fee_rechecked_at IS
    'When the BTC/XMR external-fee re-check last queried the explorers for this '
    'order (NULL = never). Drives least-recently-checked scheduling and the '
    'per-order spacing; never touches updated_at (v1.20.0, G3).';

-- Candidate lookup for the re-check: live BTC/XMR rows with a txid, in the
-- states the re-check visits, ordered by last check.
CREATE INDEX IF NOT EXISTS idx_orders_fee_recheck
    ON orders (fee_rechecked_at NULLS FIRST, created_at)
    WHERE status = 'live'
      AND fee_method IN ('btc', 'xmr')
      AND external_tx_id IS NOT NULL
      AND fee_status IN ('pending_external', 'verified_by_attestation', 'missing');

-- ─── v64: operator_fee_recipients + fee_reverify_done (G1: cross-instance BLURT fees) ───
-- v1.20.0 (G1) — cross-instance BLURT fees. The account each operator's
-- instance pays the 90 % owner leg of BLURT fees to, as registered on chain in
-- morphit_operator_register_v1's optional fee_recipient. APPEND-ONLY history:
-- one row per accepted register op carrying the field, at that op's block, so
-- a fee op is judged against the value in force AS OF its block and a later
-- change never flips an older verdict (replay-deterministic). Rows written live
-- by the register handler and rows back-filled at boot from ops (register
-- ops an older build applied without reading the field) are identical.
CREATE TABLE IF NOT EXISTS operator_fee_recipients (
    account TEXT NOT NULL,
    fee_recipient TEXT NOT NULL,
    effective_block BIGINT NOT NULL,
    effective_trx TEXT NOT NULL,
    -- Position inside the block, so "the latest row before block N" is
    -- chain order even with two registrations by one account in one block.
    trx_in_block INT NOT NULL DEFAULT 0,
    op_in_trx INT NOT NULL DEFAULT 0,
    PRIMARY KEY (account, effective_block, effective_trx)
);
CREATE INDEX IF NOT EXISTS operator_fee_recipients_latest_idx
    ON operator_fee_recipients (account, effective_block DESC, trx_in_block DESC, op_in_trx DESC);

COMMENT ON TABLE operator_fee_recipients IS
    'On-chain fee_recipient history per operator account (morphit_operator_register_v1, '
    'v1.20.0 G1). The owner leg of a BLURT fee op at block N may go to the tagged '
    'operator''s latest row with effective_block < N. Append-only.';

-- The one-shot G1 re-verification (apps/indexer/src/indexer/blurtFeeReverify.ts)
-- re-judges, with the original transaction fetched again from the chain, BLURT
-- fee ops this node judged BEFORE it knew the tagged operator's fee account
-- (orders stored underpaid, stranger fees rejected fee_underpaid). This
-- records which op it already re-judged, so each is fetched once. Local
-- bookkeeping: never exported in a snapshot.
CREATE TABLE IF NOT EXISTS fee_reverify_done (
    block_num BIGINT NOT NULL,
    trx_in_block INT NOT NULL,
    op_in_trx INT NOT NULL,
    op_id TEXT NOT NULL,
    outcome TEXT NOT NULL,
    checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (block_num, trx_in_block, op_in_trx)
);

-- Candidate lookup for the order re-verification: live BLURT-fee orders this
-- node stored as underpaid.
CREATE INDEX IF NOT EXISTS idx_orders_blurt_underpaid
    ON orders (created_at DESC)
    WHERE status = 'live' AND fee_method = 'blurt' AND fee_status = 'underpaid';

-- ─── v65: per-order BTC fee addresses (MK-H2) ───
-- v1.20.0 (MK-H2) — per-order BTC fee addresses. Once a release op pins the
-- treasury's BIP84 account xpub (treasury.btc.xpub), each BTC-fee order op
-- without a txid gets its own receive address n of that xpub, n numbered in
-- chain order from the event log (apps/indexer/src/indexer/fee/
-- btcFeeAddressIndex.ts). A payment to address n only ever verifies the order
-- that owns n, so a watcher can no longer claim someone else's payment.

-- The numbering, one row per participating order op (allocated or refused).
-- A CACHE of a pure function of `ops` + `releases`: safe to truncate, it is
-- rebuilt in chain order on the next BTC-fee order.
CREATE TABLE IF NOT EXISTS btc_fee_address_log (
    block_num BIGINT NOT NULL,
    trx_in_block INT NOT NULL,
    op_in_trx INT NOT NULL,
    block_time TIMESTAMPTZ NOT NULL,
    account TEXT NOT NULL,
    permlink TEXT NOT NULL,
    -- The treasury xpub in force for this op (canonical xpub… spelling).
    xpub TEXT NOT NULL,
    -- Receive index allocated, or NULL when refused.
    idx INT,
    -- Why no index: btc_fee_permlink_reused | btc_fee_daily_limit.
    refused TEXT,
    PRIMARY KEY (block_num, trx_in_block, op_in_trx),
    CHECK ((idx IS NULL) <> (refused IS NULL))
);
-- One owner per address, ever.
CREATE UNIQUE INDEX IF NOT EXISTS btc_fee_address_log_idx_uniq
    ON btc_fee_address_log (xpub, idx) WHERE idx IS NOT NULL;
CREATE INDEX IF NOT EXISTS btc_fee_address_log_account_time_idx
    ON btc_fee_address_log (account, block_time);
CREATE INDEX IF NOT EXISTS btc_fee_address_log_account_permlink_idx
    ON btc_fee_address_log (account, permlink);

COMMENT ON TABLE btc_fee_address_log IS
    'MK-H2 (v1.20.0): chain-order numbering of BTC-fee order ops that pay to a '
    'per-order address of the pinned treasury xpub. Derived from ops + releases '
    'only (never from instance settings), so every indexer numbers alike; a cache '
    'that is rebuilt from the event log when truncated.';

-- The order's own copy of its address and what has been seen paid to it.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS btc_fee_xpub TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS btc_fee_index INT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS btc_fee_address TEXT;
-- Amount asked for when the order was posted (the pin in force at its block).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS btc_fee_sats BIGINT;
-- Last explorer answer: confirmed total received, and still-unconfirmed total.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS btc_fee_received_sats BIGINT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS btc_fee_unconfirmed_sats BIGINT;

COMMENT ON COLUMN orders.btc_fee_address IS
    'MK-H2: this order''s own BTC fee address (receive index btc_fee_index of '
    'btc_fee_xpub). NULL for every other fee path, incl. txid-mode BTC orders.';

-- An address belongs to exactly one order.
CREATE UNIQUE INDEX IF NOT EXISTS orders_btc_fee_address_uniq
    ON orders (btc_fee_address) WHERE btc_fee_address IS NOT NULL;

-- New fee_status values: 'awaiting_payment' (M-X1 adds 'proof_unsupported',
-- below). 'awaiting_payment': the order is posted and waiting for its BTC payment. Not
-- 'pending_external' on purpose — that state can be promoted by attestation,
-- and a per-order address needs no attestation: the explorers answer.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_fee_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_fee_status_check CHECK (
    fee_status IN (
        'unverified',
        'verified',
        'missing',
        'underpaid',
        'pending_external',
        'verified_by_attestation',
        'reused',
        'awaiting_payment',
        'proof_unsupported'
    )
);

-- Candidate lookup for the re-check of per-order addresses.
CREATE INDEX IF NOT EXISTS idx_orders_btc_fee_awaiting
    ON orders (fee_rechecked_at NULLS FIRST, created_at)
    WHERE status = 'live'
      AND fee_method = 'btc'
      AND btc_fee_address IS NOT NULL
      AND fee_status = 'awaiting_payment';

-- (v1.20.0, M-X1) XMR fees are proven with the payer's transaction PRIVATE
-- key: the upstream explorer's txprove mode parses exactly a 64-hex key, so
-- the OutProof strings orders carried until now could never verify.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS xmr_tx_key TEXT;
-- (MK-H2) Bound XMR fees: the payment ID the payment must carry (16 hex) and
-- the pinned primary address it was proven at. NULL for unbound orders.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS xmr_payment_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS xmr_fee_address TEXT;

COMMENT ON COLUMN orders.xmr_payment_id IS
    'MK-H2: for an XMR fee paid after the treasury primary address was pinned, '
    'the order''s payment ID (keccak256("morphit-fee-v1|account/permlink")[0..8], hex). '
    'The payment only verifies if its encrypted payment ID decrypts to this.';

-- A bound payment can only ever verify for the order whose payment ID it
-- carries, so it needs no first-claim-wins rule — and must not have one: a
-- front-runner copying the txid would otherwise make the real payer's row
-- collide. The one-claim-per-txid index now covers unbound rows only.
DROP INDEX IF EXISTS orders_external_tx_id_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS orders_external_tx_id_uniq
    ON orders (fee_method, external_tx_id)
    WHERE external_tx_id IS NOT NULL AND xmr_payment_id IS NULL;
-- ...and among bound rows, one (txid, payment ID) pair pays one order: two
-- permlinks of one account can be made to share an 8-byte payment ID by a
-- birthday search, and one payment would otherwise pay for both. The order
-- handler stores the later claim as 'reused' (txid NULL) before this fires.
CREATE UNIQUE INDEX IF NOT EXISTS orders_xmr_bound_payment_uniq
    ON orders (external_tx_id, xmr_payment_id)
    WHERE external_tx_id IS NOT NULL AND xmr_payment_id IS NOT NULL;

-- Stored XMR orders that carry only an OutProof can never verify (see above):
-- say so with their own status instead of the misleading 'missing' /
-- 'pending_external', and take them out of the re-check rotation. A pure
-- function of each row, so every node lands on the same status; a node that
-- replays the op stores the same row at intake. The txid is released (NULL,
-- like a 'reused' row) so the payer can re-post the same payment with its tx
-- key; the proof string stays for the record.
UPDATE orders
   SET fee_status = 'proof_unsupported', external_tx_id = NULL, updated_at = NOW()
 WHERE fee_method = 'xmr'
   AND xmr_tx_key IS NULL
   AND tx_proof LIKE 'OutProof%'
   AND fee_status IN ('unverified', 'missing', 'pending_external', 'verified_by_attestation');

-- ─── v66: chat/account/avatar indexes, one queued dust refill, push and view-count data minimised, attestor loyalty measure ───
-- (Migration 66 also re-marks every confirmed posting key unconfirmed, a data
-- repair with nothing to do on a fresh database; see MIGRATIONS[66].dataSteps.)
-- Chat lookups by sender and by recipient. The stranger gate, the fan-in and
-- per-pair limits and the verified-chat gate run inside the block transaction
-- for every incoming chat message, and the inbox query filters on
-- `sender = $1 OR recipient = $1`; chat_pair_idx (LEAST/GREATEST) serves none
-- of those predicates, so each was a full scan of chat_messages.
CREATE INDEX IF NOT EXISTS chat_messages_sender_idx
    ON chat_messages (sender, recipient, created_at);
CREATE INDEX IF NOT EXISTS chat_messages_recipient_idx
    ON chat_messages (recipient, created_at);

-- Signal A groups accounts by creator and compares first-activity times.
CREATE INDEX IF NOT EXISTS accounts_creator_first_activity_idx
    ON accounts (creator, first_activity_at)
    WHERE first_activity_at IS NOT NULL;

-- At most one queued (not yet broadcast) low-balance refill per recipient.
-- The scanner's INSERT ... WHERE NOT EXISTS is not atomic under READ
-- COMMITTED, so two scanners could both queue one. Existing duplicates are
-- removed first (the oldest queued row is kept) so the index can be built.
DELETE FROM relay_pending_transfers d
 USING relay_pending_transfers k
 WHERE d.reason = 'dust_refill' AND d.broadcast_at IS NULL
   AND k.reason = 'dust_refill' AND k.broadcast_at IS NULL
   AND k.recipient = d.recipient
   AND k.id < d.id;
CREATE UNIQUE INDEX IF NOT EXISTS relay_pending_transfers_dust_refill_queued_uidx
    ON relay_pending_transfers (recipient)
    WHERE reason = 'dust_refill' AND broadcast_at IS NULL;

-- Avatar uniqueness: the profile handler looks for another account holding
-- the same image on every profile op. Hash indexes, because an avatar value
-- can be several KB, more than a B-tree entry may hold.
CREATE INDEX IF NOT EXISTS profiles_avatar_svg_hash_idx
    ON profiles USING hash ((json_metadata->>'avatar_svg'))
    WHERE json_metadata->>'avatar_svg' IS NOT NULL;
CREATE INDEX IF NOT EXISTS profiles_avatar_data_uri_hash_idx
    ON profiles USING hash ((json_metadata->>'avatar_data_uri'))
    WHERE json_metadata->>'avatar_data_uri' IS NOT NULL;

-- Push subscriptions no longer keep the browser's User-Agent (nothing reads
-- it), and keep the language only as one of the 10 supported locale codes,
-- mapped the way the push localizer maps it (pushLocalize.normalizeLocale).
UPDATE push_subscriptions SET user_agent = NULL WHERE user_agent IS NOT NULL;
UPDATE push_subscriptions
   SET locale = CASE
           WHEN split_part(locale, '-', 1) IN ('en', 'es', 'fr', 'de', 'it', 'pl', 'ru', 'fa')
               THEN split_part(locale, '-', 1)
           WHEN split_part(locale, '-', 1) = 'zh'
               THEN CASE WHEN locale ~ '(Hant|TW|HK)' THEN 'zh-HK' ELSE 'zh-CN' END
           ELSE 'en'
       END
 WHERE locale NOT IN ('en', 'es', 'fr', 'de', 'it', 'pl', 'ru', 'fa', 'zh-CN', 'zh-HK');
COMMENT ON COLUMN push_subscriptions.user_agent IS
    'Not stored: always NULL. Kept only so an older relay that still writes '
    'the column does not fail.';
COMMENT ON COLUMN push_subscriptions.locale IS
    'One of the 10 supported locale codes, used to localize push text.';

-- Order view counter: no time of any view is kept or served, only the count.
ALTER TABLE order_views ALTER COLUMN updated_at DROP NOT NULL;
ALTER TABLE order_views ALTER COLUMN updated_at DROP DEFAULT;
UPDATE order_views SET updated_at = NULL WHERE updated_at IS NOT NULL;
COMMENT ON COLUMN order_views.updated_at IS
    'Not stored: always NULL. A last-view time would let anyone correlate '
    'views with outside events.';

-- One transaction may carry two fee-paid orders, each with its own operator
-- attribution; a UNIQUE trx_id made the second one's earnings row collide and
-- go missing. (order_account, order_permlink) stays unique, which is what
-- keeps a replayed block from crediting an order twice.
ALTER TABLE operator_attribution_events
    DROP CONSTRAINT IF EXISTS operator_attribution_events_trx_id_key;

-- The directory's zero-clearnet badge is the peer's own claim. An instance
-- registered at a clearnet origin serves clearnet, so its claim is never kept
-- (federationProbe.clearnetEliminatedClaimAccepted); clear any stored before.
UPDATE known_instances SET cached_clearnet_eliminated = FALSE
 WHERE cached_clearnet_eliminated
   AND lower(coalesce(substring(origin from '^[A-Za-z][A-Za-z0-9+.-]*://([^/:?#]+)'), ''))
       !~ '(^[a-z2-7]{56}\.onion|\.i2p|\.loki)$';
COMMENT ON COLUMN known_instances.cached_clearnet_eliminated IS
    'The peer''s own clearnet_eliminated claim from its /v1/instance, kept TRUE '
    'only for an instance whose registered origin is an onion, I2P or Lokinet '
    'address: one registered at a clearnet origin serves clearnet.';

-- The attestor loyalty gate's measure: BLURT this account paid to the
-- canonical treasury in listing fees from CONSENSUS_V2_ACTIVATION_TIME on. No
-- backfill: the legs of older fees are not stored anywhere chain-derived, so an
-- upgraded node and a fresh replay hold the same value.
ALTER TABLE account_loyalty
    ADD COLUMN IF NOT EXISTS canonical_blurt_paid NUMERIC NOT NULL DEFAULT 0
    CHECK (canonical_blurt_paid >= 0);
COMMENT ON COLUMN account_loyalty.canonical_blurt_paid IS
    'BLURT this account paid to the canonical treasury in listing fees from '
    'CONSENSUS_V2_ACTIVATION_TIME on; the attestor loyalty gate reads this, not '
    'cumulative_blurt_paid (an owner leg can go to an account the payer controls).';

-- ─── v67: orders.lang comment (language filter lists only tagged orders) ───
-- Since v1.21.1 a language filter lists only orders tagged with one of its
-- languages; untagged orders (posted before v1.15.0) show only with no
-- language chosen. The v56 section above keeps its original wording.
COMMENT ON COLUMN orders.lang IS
    'Language the order text is written in (a SUPPORTED_LOCALES code: en/es/de/'
    'pl/fr/it/ru/fa/zh-CN/zh-HK). NULL = untagged (created before the feature, '
    'or unspecified). A language filter lists only orders tagged with one of its '
    'languages (v1.21.1); with no language chosen, untagged orders show too.';

-- ─── v68: fee_payments + fee_payment_legs (what each operator has earned) ───
-- v1.21.8 — what each operator's site has earned, since inception, for the
-- Operators page. Every Morphit fee op (listing, first-contact, featured-slot
-- bid) is recorded here with the BLURT transfers that paid it: the transfers in
-- the same transaction, from the op's signer, carrying the op's memo. Recorded
-- for every such op whatever its verdict (the BLURT moved either way), live by
-- the dispatcher and, for ops indexed before this version, by a back-fill that
-- fetches the original transaction again (indexer/feeLegsBackfill.ts). Which
-- operator a transfer credits is decided when the figures are counted
-- (indexer/operatorStats.ts, into operator_stats), from the on-chain
-- fees-account history (operator_fee_recipients), so a later registration
-- applies to older payments the same way on every node.
CREATE TABLE IF NOT EXISTS fee_payments (
    block_num BIGINT NOT NULL,
    trx_in_block INT NOT NULL,
    op_in_trx INT NOT NULL,
    -- listing (morphit_order_v1), stranger (morphit_stranger_fee_v1),
    -- feature (morphit_feature_bid_v1).
    kind TEXT NOT NULL CHECK (kind IN ('listing', 'stranger', 'feature')),
    payer TEXT NOT NULL,
    -- The op's operator_tag when well-formed (feature bids carry none).
    operator_tag TEXT,
    -- What the memo names: the order permlink (listing, feature) or the
    -- message recipient (stranger). NULL when the payload names none.
    ref TEXT,
    trx_id TEXT NOT NULL,
    block_time TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (block_num, trx_in_block, op_in_trx)
);

CREATE TABLE IF NOT EXISTS fee_payment_legs (
    block_num BIGINT NOT NULL,
    trx_in_block INT NOT NULL,
    -- The transfer's own position in the transaction: one transfer is one
    -- leg, even if two fee ops in the transaction name the same memo.
    leg_op_in_trx INT NOT NULL,
    -- The fee op it paid (fee_payments.op_in_trx in the same transaction).
    op_in_trx INT NOT NULL,
    recipient TEXT NOT NULL,
    amount_milli BIGINT NOT NULL CHECK (amount_milli > 0),
    PRIMARY KEY (block_num, trx_in_block, leg_op_in_trx)
);
CREATE INDEX IF NOT EXISTS fee_payment_legs_recipient_idx
    ON fee_payment_legs (recipient, block_num);

COMMENT ON TABLE fee_payments IS
    'Every Morphit fee op (listing, stranger, feature), whatever its verdict, '
    'with its BLURT legs in fee_payment_legs (v1.21.8). The Operators page '
    'credits each leg to the operator whose registered fees account received it.';
COMMENT ON TABLE fee_payment_legs IS
    'The BLURT transfers that paid a fee op: same transaction, from its signer, '
    'with its memo. Amounts in milliBLURT.';

-- Every operator's figures for /v1/operators, recomputed in the background by
-- the indexer (indexer/operatorStats.ts) from fee_payments, operator_fee_recipients
-- and orders. A local cache: never exported in a snapshot, recomputed after one.
CREATE TABLE IF NOT EXISTS operator_stats (
    account TEXT PRIMARY KEY,
    orders BIGINT NOT NULL,
    earned_milli NUMERIC NOT NULL,
    computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── v69: offline notices (Settings → Offline Notifications) ───
-- Settings → Offline Notifications. A user may give THIS instance
-- one or more of her own addresses (email, Matrix, XMPP, Session, or a
-- Telegram chat through the instance's bot); when a chat message reaches her
-- while she is away, the instance sends a short notice there: "Someone just
-- sent you a chat message on <site>", with a link. Never the sender, never the
-- message. Local to this instance: none of these tables is ever published in a
-- snapshot, and the backup leaves their rows out.
--
-- Every address is stored ENCRYPTED by the relay (AES-256-GCM) under a key
-- that lives in the relay's own state directory, not in this database
-- (apps/relay/src/notify/vault.ts). A copy of the database is ciphertext, and
-- nothing here can tell that two accounts gave the same address.
CREATE TABLE IF NOT EXISTS offline_notify_channels (
    account TEXT NOT NULL,
    channel TEXT NOT NULL CHECK (channel IN ('email', 'matrix', 'xmpp', 'telegram', 'session')),
    -- The address (Telegram: the chat id), sealed and padded to a fixed size.
    -- NULL while a Telegram link waits for the user to send her code to the bot.
    address_sealed BYTEA,
    -- Matrix only: the direct-message room, sealed (it names her homeserver).
    route_sealed BYTEA,
    -- Set once she typed the code we sent (or, for Telegram, sent it to us).
    verified_at TIMESTAMPTZ,
    -- The pending code, as a keyed hash; expiry; wrong guesses so far.
    code_mac BYTEA,
    code_expires_at TIMESTAMPTZ,
    code_attempts INT NOT NULL DEFAULT 0,
    -- The language her notices are written in (a supported UI code).
    locale TEXT NOT NULL DEFAULT 'en',
    -- Which of the site's addresses the links in her notices open: the network
    -- she used the site on when she set this up (a Tor user gets the .onion).
    link_net TEXT NOT NULL DEFAULT 'clearnet' CHECK (link_net IN ('clearnet', 'tor', 'i2p', 'loki')),
    -- While she changes a confirmed address (or re-links Telegram): the one
    -- she had, exactly as it was (still sealed). It keeps her notes possible
    -- if the change is cancelled, its code cannot be sent, expires, or is
    -- guessed wrong five times — it is put back instead of leaving her with
    -- nothing. Cleared once the new one is confirmed.
    prev_address_sealed BYTEA,
    prev_route_sealed BYTEA,
    prev_verified_at TIMESTAMPTZ,
    prev_link_net TEXT CHECK (prev_link_net IN ('clearnet', 'tor', 'i2p', 'loki')),
    -- Notices sent today (a daily cap), and the day they were counted on.
    sent_day DATE,
    sent_count INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (account, channel)
);
CREATE INDEX IF NOT EXISTS offline_notify_channels_code_idx
    ON offline_notify_channels (code_mac) WHERE code_mac IS NOT NULL;

-- Codes sent by an account, for its daily limit. The day only, no time and no
-- address. (Someone reading the LIVE database could still pair the latest of
-- these rows with the per-address row written in the same transaction; that
-- pairs an account with a keyed hash, never with an address, and both tables
-- are kept out of backups and snapshots and emptied the next day.)
CREATE TABLE IF NOT EXISTS offline_notify_code_log (
    account TEXT NOT NULL,
    sent_on DATE NOT NULL
);
CREATE INDEX IF NOT EXISTS offline_notify_code_log_idx
    ON offline_notify_code_log (account, sent_on);

-- Codes sent to an address (a keyed hash of it, relay key), for its daily
-- limit across accounts; and, under a keyed hash of the account and the
-- address together, for one account's limit per address. No account column:
-- which account asked is not kept.
CREATE TABLE IF NOT EXISTS offline_notify_address_log (
    address_mac BYTEA NOT NULL,
    sent_on DATE NOT NULL,
    sent INT NOT NULL DEFAULT 0,
    PRIMARY KEY (address_mac, sent_on)
);

-- Chat messages waiting their delay. One row per conversation thread: more
-- messages in the same thread before it is due add nothing. Removed when
-- handled. sender and order_permlink are on-chain-public chat metadata.
CREATE TABLE IF NOT EXISTS offline_notify_pending (
    account TEXT NOT NULL,
    sender TEXT NOT NULL,
    order_permlink TEXT NOT NULL DEFAULT '',
    event_at TIMESTAMPTZ NOT NULL,
    due_at TIMESTAMPTZ NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    PRIMARY KEY (account, sender, order_permlink)
);
CREATE INDEX IF NOT EXISTS offline_notify_pending_due_idx
    ON offline_notify_pending (due_at);

-- The links in sent notices: a random token (only its hash is kept) that opens
-- the conversation for the account it was sent to, once she is signed in. The
-- link itself names nobody, so the mail, Matrix, XMPP, Telegram or Session
-- servers that carry it learn nothing about who wrote. Expire after 7 days.
CREATE TABLE IF NOT EXISTS offline_notify_links (
    token_hash BYTEA PRIMARY KEY,
    account TEXT NOT NULL,
    peer TEXT NOT NULL,
    order_permlink TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS offline_notify_links_expires_idx
    ON offline_notify_links (expires_at);
-- One notice per thread until she reads it; strangers one a day.
CREATE INDEX IF NOT EXISTS offline_notify_links_peer_idx
    ON offline_notify_links (account, peer, created_at);

-- Which key sealed the addresses (a keyed hash of a fixed string). A relay
-- whose key file is missing or different refuses to start offline notices
-- rather than drop every address it cannot open.
CREATE TABLE IF NOT EXISTS offline_notify_key (
    id INT PRIMARY KEY CHECK (id = 1),
    key_check BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Matrix rooms the bot must still leave and forget. Whenever a room is held
-- by no column of its row any more — her address removed, changed, or never
-- confirmed (code expired, too many wrong codes), or the operator turned
-- Matrix off — the relay puts the room here in the same transaction
-- (apps/relay/src/notify/store.ts, guardRooms) and then leaves and forgets
-- it, retrying until the homeserver answers. Otherwise the bot's own account
-- would keep a list of every Matrix user it ever invited. Sealed like the row
-- it came from (same key and account), so the room id is as unreadable here
-- as it was there. (No trigger: a snapshot carries data only, never database
-- code — snapshotDumpSanitize refuses any function.)
CREATE TABLE IF NOT EXISTS offline_notify_leave (
    route_sealed BYTEA PRIMARY KEY,
    account TEXT NOT NULL,
    tries INT NOT NULL DEFAULT 0,
    -- Due at once (whatever the relay's clock says); later only after a failure.
    next_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity'
);
COMMENT ON TABLE offline_notify_channels IS
    'Offline notices: the addresses a user gave this instance, sealed by the relay '
    '(the key is not in this database). Local only: never in a snapshot or a backup.';
COMMENT ON TABLE offline_notify_pending IS
    'Offline notices waiting their delay (one per thread). Local only.';
COMMENT ON TABLE offline_notify_links IS
    'Offline-notice links: hash of a random token -> the conversation it opens for its account. Local only.';
COMMENT ON TABLE offline_notify_code_log IS
    'Offline-notice codes an account asked for, by day, for its limit. Local only.';
COMMENT ON TABLE offline_notify_address_log IS
    'Offline-notice codes sent to an address (keyed hash, no account), by day, for its limit. Local only.';
COMMENT ON TABLE offline_notify_key IS
    'Offline notices: which relay key sealed the addresses. Local only.';
COMMENT ON TABLE offline_notify_leave IS
    'Offline notices: Matrix rooms (sealed) the bot still has to leave and forget. Local only.';

-- ─── v70: waiver_trade_transfers (proven first-buy waiver trades) ───
-- First-buy waiver trades that can earn reviews. A newcomer's first order is a
-- fee-waived BLURT buy (orders.fee_method = 'waived_first_buy'); from the
-- consensus activation time a review may cite one when its trade is proven on
-- chain: the order was completed naming the other party, and that party sent
-- the owner at least 50.000 BLURT in one transfer, in a block stamped at or
-- after the activation time and no earlier than the order's block. One row per
-- (owner, sender): the EARLIEST such transfer — the only one that can matter
-- (a review earlier than it cannot be helped by a later one) — so whatever
-- order a node sees blocks in, it holds the same row. Recorded live by the
-- dispatcher, only for blocks stamped at or after the activation time, so a
-- node that replays the chain from genesis and one that upgraded before the
-- activation time hold exactly the same rows; nothing older is ever read back.
-- Chain-derived: travels in snapshots, spot-checked against the chain after a
-- restore.
CREATE TABLE IF NOT EXISTS waiver_trade_transfers (
    recipient TEXT NOT NULL,
    sender TEXT NOT NULL,
    block_num BIGINT NOT NULL,
    trx_in_block INT NOT NULL,
    op_in_trx INT NOT NULL,
    block_time TIMESTAMPTZ NOT NULL,
    trx_id TEXT NOT NULL,
    amount_blurt NUMERIC(18, 3) NOT NULL CHECK (amount_blurt > 0),
    PRIMARY KEY (recipient, sender),
    CHECK (recipient <> sender)
);

COMMENT ON TABLE waiver_trade_transfers IS
    'Per (first-buy waiver owner, sender): the earliest transfer of at least 50.000 BLURT '
    'from the order''s block on, stamped at or after the consensus activation time — '
    'the on-chain proof a review citing a waiver order needs (v70).';

-- ─── v71: offline_notify_matrix_rooms (one Matrix room per address) ───
-- Offline notices on Matrix: the relay's bot keeps ONE direct room per Matrix
-- address, whichever account gave it, for the operator's test note, the codes
-- and every notice. This table maps the address to that room: the address as
-- a keyed hash (relay key, never the address itself), the room sealed like the
-- rooms on the rows were. No account column: nothing here ties an account to
-- an address, or two accounts to each other. The relay claims a new room only
-- if the mapping still holds what it read (compare-and-set), so two senders at
-- once end up in one room. When no row of any account holds the address any
-- more (offline_notify_channels, its address or the one kept aside during a
-- change), released_at is set and the room is queued to leave
-- (offline_notify_leave, address_mac set) in the same transaction; a row that
-- takes the address again before the bot has left clears it, and the room
-- stays. The rooms older versions kept on each row (route_sealed) are moved
-- here by the relay — it holds the key — the first time it opens the store
-- after the upgrade. Local only: never in a snapshot or a backup.
CREATE TABLE IF NOT EXISTS offline_notify_matrix_rooms (
    address_mac BYTEA PRIMARY KEY,
    room_sealed BYTEA NOT NULL,
    -- The room was opened so that only the bot can invite anyone into it
    -- (rooms older versions opened let her invite others: checked each time).
    bot_only_invites BOOLEAN NOT NULL DEFAULT FALSE,
    released_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- A queued room that is an address's room (above): which address, so the
-- leave round can tell whether a row took it again meanwhile.
ALTER TABLE offline_notify_leave ADD COLUMN IF NOT EXISTS address_mac BYTEA;
COMMENT ON TABLE offline_notify_matrix_rooms IS
    'Offline notices: each Matrix address (keyed hash) and its one room with the bot (sealed). Local only.';

-- ─── v72: witness_missed_samples (the /witnesses "missed in 24 h" flag) ───
-- The chain keeps only each witness's running total of missed blocks. Every
-- ten minutes the indexer writes down the total of every producing witness
-- here and deletes rows over 26 hours old; the page's flag is the current
-- total minus the one a day ago (indexer/witnessService.ts). Local only: this
-- instance's own observations, never in a snapshot.
CREATE TABLE IF NOT EXISTS witness_missed_samples (
    owner        TEXT        NOT NULL,
    sampled_at   TIMESTAMPTZ NOT NULL,
    total_missed BIGINT      NOT NULL CHECK (total_missed >= 0),
    PRIMARY KEY (owner, sampled_at)
);
CREATE INDEX IF NOT EXISTS witness_missed_samples_sampled_at
    ON witness_missed_samples (sampled_at);
COMMENT ON TABLE witness_missed_samples IS
    'Each producing witness''s total missed blocks every 10 minutes, kept 26 hours: the /witnesses page''s missed-in-24h flag. Local only.';

-- ─── v73: repeat trades between the same two people count toward ratings ───
-- (v1.23.5, indexer/reputation/repeatTrades.ts.) Until now only a reviewer's
-- latest review of a trader counted. An earlier review now counts at half
-- weight when the trade it reviews is PROVEN — both reviewed each other citing
-- that order, on the strength of the same order, which its owner completed
-- naming the other, both reviews within 7 days of the completion (worked out
-- from feedback and orders when needed, never stored) — and it is at least 72
-- hours from the reviewer's other counted reviews of that trader.
--
-- order_account: the owner of the order that admitted the review (the
-- citation rule's first choice, reviewCitation.ts), recorded when the review
-- is applied. A proven trade's two reviews name the same order. Reviews
-- indexed before v73 get it when the indexer starts, by the same rule
-- (healOrderAccounts).
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS order_account TEXT;
-- review_weight: what the review weighs toward its subject's rating — 1 for
-- the reviewer's latest order-bound review of the subject, 0.5 for an earlier
-- one of a proven, spaced repeat trade, else 0. Worked out from the pair's
-- reviews and orders whenever one of them changes, and for every pair when the
-- indexer starts (reputation/repeatTrades.ts). NULL until then. Display only.
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS review_weight REAL;
-- The reviews whose weight is not worked out yet: empty once the start-up
-- walk has run, so the rating aggregates' second branch costs nothing
-- (api/reputationJoin.ts countedFeedbackFrom).
CREATE INDEX IF NOT EXISTS feedback_weight_unworked_idx ON feedback (reviewer, subject)
    WHERE review_weight IS NULL AND order_permlink IS NOT NULL;
-- When the order's completed_counterparty was recorded: the completion's
-- block time, or the later op that named the partner (G7). Filled in when the
-- indexer starts, for every order with a partner and none yet (healNamingTimes:
-- from the applied completion ops this node holds, else the completion time).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS counterparty_named_at TIMESTAMPTZ;
-- The last block applied by a version that knows the v1.23.5 rule; in step
-- with last_applied_block while it is (repeatTradesGuard.ts). NULL on a node
-- that has not started this version yet.
ALTER TABLE indexer_state ADD COLUMN IF NOT EXISTS repeat_trades_through_block BIGINT;
-- Signals B and D are to be looked at again under the v1.23.5 rule at the
-- next start (reviewSignalsRedo.ts): at the first start of this version, and
-- whenever an older one has applied blocks since (repeatTradesGuard.ts).
ALTER TABLE indexer_state ADD COLUMN IF NOT EXISTS review_signals_redo_due BOOLEAN NOT NULL DEFAULT TRUE;


COMMENT ON COLUMN feedback.order_account IS
    'The owner of the order that admitted this review (v73, the citation rule''s first choice).';
COMMENT ON COLUMN feedback.review_weight IS
    'What the review weighs toward its subject''s rating: 1 latest, 0.5 proven spaced repeat trade, else 0 (v73); NULL until worked out. Display only.';
COMMENT ON COLUMN orders.counterparty_named_at IS
    'When completed_counterparty was recorded (v73): the block time of the op that named the partner.';
COMMENT ON COLUMN indexer_state.repeat_trades_through_block IS
    'Last block applied by a version that knows the v1.23.5 repeat-trade rule (v73).';
COMMENT ON COLUMN indexer_state.review_signals_redo_due IS
    'Signals B and D to be looked at again under the v1.23.5 rule at the next start (v73).';

-- ─── v74: chat_messages.sent_at (the sender's signed time) ───
-- (v1.24.1.) A message relayed by an instance before its block (the fast
-- path: this instance's broadcast relay, or a peer instance's push) is shown
-- dated by the sender's signed time, read off the transaction's expiration
-- (sentAtFromExpiry, indexer/chatSentAt.ts); its row here, written when its block
-- is applied, is dated by the block. A device that read the fast copy acks
-- its signed time, earlier than the block time, so every other device of the
-- reader showed the thread unread once the row landed. sent_at is that signed
-- time, by the same rule (capped at the block time), so the read-state answer
-- can recognise such an ack and give the block time instead
-- (api/chatReadState.ts). NULL for a message applied without its transaction
-- (a replay from the event log) and for rows indexed before v74.
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;
COMMENT ON COLUMN chat_messages.sent_at IS
    'The sender''s signed time (transaction expiration minus the client''s 60 s lead, capped at the block time), v74; NULL when not known.';

-- ─── v75: relay_pending_transfers claim token + lease ───
-- (v1.24.6, relay/queue/drainer.ts.) A payment-queue claim used its retry stamp
-- (broadcast_attempt_at) as both the claim's identity and its lease: another
-- drainer could take the row once the stamp was older than the retry backoff
-- (1 minute at first), while the first could still be reading the chain head
-- before signing. A claim now writes a random claim_token and a lease
-- (claim_lease_until); no other drainer takes the row while the lease runs,
-- and every write after the claim is tied to the token. NULL on rows no
-- drainer has claimed since v75; a NULL lease has ended.
ALTER TABLE relay_pending_transfers ADD COLUMN IF NOT EXISTS claim_token TEXT;
ALTER TABLE relay_pending_transfers ADD COLUMN IF NOT EXISTS claim_lease_until TIMESTAMPTZ;
COMMENT ON COLUMN relay_pending_transfers.claim_token IS
    'Random token of the drainer claim that last took the row (v75); every write after a claim is tied to it.';
COMMENT ON COLUMN relay_pending_transfers.claim_lease_until IS
    'Until when that claim keeps every other drainer off the row (v75); NULL once the claim''s work on the row ended.';

-- ─── v76: review trust weights + trading partners (v1.24.10) ───
-- (ADR-0055 M1 and M2, indexer/reputation/reviewTrust.ts.) Two factors a
-- review's weight is multiplied by, worked out again every few minutes from
-- the chain-derived rows (feedback, orders, accounts) and the clock. Display
-- only, like review_weight: no consensus rule reads them.
--
--   ring_factor     (M1) how much of the reviewer's trading happens outside
--                   the subject's own circle: outside_partners is the number
--                   of the reviewer's trading partners who are neither the
--                   subject nor one of the subject's partners. A closed group
--                   of accounts that only trade with each other has none, and
--                   their reviews of each other count for a tenth (0.1, then
--                   0.4, 0.7 and 1 at three outside partners).
--   maturity_factor (M2) how old the reviewer's account is: half for a new
--                   account, rising to full at 30 days.
--
-- NULL (not worked out yet) weighs as 1, as before v76.
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS outside_partners INTEGER;
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS ring_factor DOUBLE PRECISION;
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS maturity_factor DOUBLE PRECISION;
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS trust_computed_at TIMESTAMPTZ;
COMMENT ON COLUMN feedback.outside_partners IS
    'The reviewer''s trading partners who are neither the subject nor one of the subject''s partners (v76, ADR-0055 M1).';
COMMENT ON COLUMN feedback.ring_factor IS
    'M1: min(1, 0.1 + 0.3 * outside_partners) (v76); NULL until worked out (weighs 1). Display only.';
COMMENT ON COLUMN feedback.maturity_factor IS
    'M2: 0.5 + 0.5 * min(1, reviewer account age / 30 days) (v76); NULL until worked out (weighs 1). Display only.';
COMMENT ON COLUMN feedback.trust_computed_at IS
    'When ring_factor and maturity_factor were last worked out (v76).';

-- Each trader's partners: everyone they completed a fee-paid trade with or
-- exchanged an order-bound review with (pairs flagged by Signals A or B left
-- out), and how many of those are INDEPENDENT — they also trade with someone
-- outside this trader's own circle. The profile and the chat say "Traded with
-- N different people" from independent_partners.
CREATE TABLE IF NOT EXISTS trader_partners (
    account              TEXT PRIMARY KEY,
    partners             INTEGER NOT NULL,
    independent_partners INTEGER NOT NULL,
    computed_at          TIMESTAMPTZ NOT NULL
);
COMMENT ON TABLE trader_partners IS
    'Distinct and independent trading partners per account (v76, ADR-0055 M1); worked out again every few minutes.';

-- ─── v77: price_source_state — the frozen-source watch (v1.24.11) ───
-- (indexer/price/compositeSource.ts, priceSourceState.ts.) Each price
-- source's last reading and when it last changed, per asset and fiat. A
-- source whose reading has not changed for six hours while another source's
-- changed after it is left out until it moves again (api.blurt.blog froze on
-- its last value when Hive-Engine went down in December 2026). Kept here so a
-- restart does not let a frozen source back in. This node's own bookkeeping:
-- never part of a snapshot.
CREATE TABLE IF NOT EXISTS price_source_state (
    asset             TEXT NOT NULL,
    denomination_fiat TEXT NOT NULL,
    source            TEXT NOT NULL,
    last_value        DOUBLE PRECISION NOT NULL,
    first_seen_at     TIMESTAMPTZ NOT NULL,
    last_change_at    TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (asset, denomination_fiat, source)
);
COMMENT ON TABLE price_source_state IS
    'Each price source''s last reading and when it last changed (v77): the frozen-source watch. Local, never in a snapshot.';

-- ─── v78: trade_transfers — a BLURT transfer as proof of a trade (v1.24.12) ───
-- (indexer/tradeTransfers.ts, chatGates.ts hasProvenCounterparty.) From
-- CONSENSUS_V4_ACTIVATION_TIME a partner named on a completed order, and a
-- review, are admitted when the two moved BLURT between them after the order
-- was posted and talked about that order, as well as after a two-way
-- conversation. One row per transfer of at least 50.000 BLURT between two
-- different accounts, either of which holds an order posted at or before the
-- transfer's block, in a block stamped at or after the activation time.
-- Recorded live by the dispatcher, only from that time, so a node replaying
-- the chain from genesis and one that upgraded before it hold the same rows.
-- Chain-derived: travels in snapshots, spot-checked against the chain after a
-- restore.
CREATE TABLE IF NOT EXISTS trade_transfers (
    block_num BIGINT NOT NULL,
    trx_in_block INT NOT NULL,
    op_in_trx INT NOT NULL,
    block_time TIMESTAMPTZ NOT NULL,
    trx_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    amount_blurt NUMERIC(18, 3) NOT NULL CHECK (amount_blurt > 0),
    PRIMARY KEY (block_num, trx_in_block, op_in_trx),
    CHECK (sender <> recipient)
);
-- The proof asks: a transfer between this pair, either way, in a time window.
CREATE INDEX IF NOT EXISTS trade_transfers_pair_idx
    ON trade_transfers (sender, recipient, block_time);
COMMENT ON TABLE trade_transfers IS
    'BLURT transfers of at least 50.000 between two accounts, one holding an order posted at or before it, stamped at or after the v1.24.12 activation time: proof of a trade (v78).';
-- The last block applied by a version that records trade_transfers; in step
-- with last_applied_block while it is (tradeEvidenceGuard.ts). NULL on a node
-- that has not started this version yet.
ALTER TABLE indexer_state ADD COLUMN IF NOT EXISTS trade_evidence_through_block BIGINT;
COMMENT ON COLUMN indexer_state.trade_evidence_through_block IS
    'Last block applied by a version that records trade_transfers (v78).';
-- Which proof admitted a review: has_verified_chat is the two-way
-- conversation (its badge says so); proven_by_transfer is a BLURT transfer
-- between the two about the cited order (v78). A review admitted on the
-- transfer alone has has_verified_chat FALSE, so neither badge claims what
-- did not happen.
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS proven_by_transfer BOOLEAN NOT NULL DEFAULT FALSE;
COMMENT ON COLUMN feedback.proven_by_transfer IS
    'The review was admitted on a BLURT transfer between the two about the cited order, not a two-way conversation (v78).';

-- ─── v79: offline notices on SimpleX and to a Blurt account (v1.24.12) ───
-- Two more channels (relay notify/): 'simplex' (the relay's own SimpleX bot,
-- linked by a code she sends it, like Telegram) and 'blurt' (a 0.001 BLURT
-- transfer with a memo, from the relay's account, to her own Blurt account).
-- A 'blurt' row with no address and no verified time records that she turned
-- Blurt notes off; no row at all means the default (on, once any other
-- channel is on).
ALTER TABLE offline_notify_channels DROP CONSTRAINT IF EXISTS offline_notify_channels_channel_check;
ALTER TABLE offline_notify_channels ADD CONSTRAINT offline_notify_channels_channel_check
    CHECK (channel IN ('email', 'matrix', 'xmpp', 'telegram', 'session', 'simplex', 'blurt'));

-- ─── v80: review reminders (v1.24.14) ───
-- (indexer/reviewReminders.ts, relay notify/.) Whoever finished a trade and has
-- not sent a review is reminded, at most twice, on what they turned on. This
-- node's own record of who was reminded of which trade; the notes waiting for
-- the relay (one per trade, named only by on-chain-public data); and which
-- links were such reminders, so one never counts as a note about a message.
-- Local only: never in a snapshot or a backup.
CREATE TABLE IF NOT EXISTS review_reminders (
    account TEXT NOT NULL,
    peer TEXT NOT NULL,
    order_owner TEXT NOT NULL,
    order_permlink TEXT NOT NULL,
    sent INT NOT NULL DEFAULT 0,
    last_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account, peer, order_owner, order_permlink)
);
COMMENT ON TABLE review_reminders IS
    'Who this node reminded to review which trade, and how often (v80). Local only.';
CREATE TABLE IF NOT EXISTS offline_notify_review_pending (
    account TEXT NOT NULL,
    peer TEXT NOT NULL,
    order_permlink TEXT NOT NULL,
    due_at TIMESTAMPTZ NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    PRIMARY KEY (account, peer, order_permlink)
);
CREATE INDEX IF NOT EXISTS offline_notify_review_pending_due_idx
    ON offline_notify_review_pending (due_at);
COMMENT ON TABLE offline_notify_review_pending IS
    'Offline notes asking for a review, waiting their quarter hour (v80). Local only.';
ALTER TABLE offline_notify_links ADD COLUMN IF NOT EXISTS for_review BOOLEAN NOT NULL DEFAULT FALSE;
COMMENT ON COLUMN offline_notify_links.for_review IS
    'The link of a review reminder, not of a note about a message (v80).';

-- ─── v81: indexer_state.first_partner_through_block (v1.24.15) ───
-- The last block applied by a version that knows the first-partner rule (a
-- review may cite a newcomer's free first order its owner has not completed,
-- from CONSENSUS_V5_ACTIVATION_TIME, reviewCitation.ts); in step with
-- last_applied_block while it is (firstPartnerGuard.ts). NULL on a node that
-- has not started this version yet.
ALTER TABLE indexer_state ADD COLUMN IF NOT EXISTS first_partner_through_block BIGINT;
COMMENT ON COLUMN indexer_state.first_partner_through_block IS
    'Last block applied by a version that knows the first-partner review rule (v81).';

-- ─── v82: orders.in_trade, in_trade_at (v1.24.18) ───
-- The owner took his order off the public orderbook while he trades on it
-- (morphit_order_in_trade_v1, handlers/orderInTrade.ts), or put it back. The
-- order stays 'live': only the public lists leave it out. in_trade_at: block
-- time of the last such op, NULL when there was none.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS in_trade BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS in_trade_at TIMESTAMPTZ;
COMMENT ON COLUMN orders.in_trade IS
    'The owner took this order off the public orderbook while he trades on it (v82, morphit_order_in_trade_v1).';
COMMENT ON COLUMN orders.in_trade_at IS
    'Block time of the last morphit_order_in_trade_v1 op on this order (v82); NULL when there was none.';
