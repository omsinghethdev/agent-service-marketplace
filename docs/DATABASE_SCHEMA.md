# Database Schema: Agent Service Marketplace

> **Document status:** **Proposed** data model, draft v2. Status legend and P0/P1/P2 priorities as defined in [PRD.md](PRD.md).
> **Implemented** by `apps/backend/migrations/001_initial_schema.sql` (Step 2). It has been applied to `agent_marketplace` and `agent_marketplace_test`. This document stays the source of truth; any schema change needs a new migration *and* an update here (see §7).

## 1. Conventions

| Item | Convention |
|---|---|
| Database | PostgreSQL 13+ (`gen_random_uuid()` is built in) |
| Primary keys | `id UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| Naming | `snake_case`; the API maps it to `camelCase` |
| Timestamps | `TIMESTAMPTZ` (UTC); `created_at` / `updated_at` default `now()`. **The application sets `updated_at = now()` in every `UPDATE`** (no triggers). Exception: the heartbeat update of `agents.last_seen_at` leaves `updated_at` unchanged, so `updated_at` reflects real profile changes |
| Constraint names | Explicit and stable (for example `agents_api_key_hash_key`, `bids_one_live_per_seller_task`), so services can map a violation's `constraint` to an API error code. Names are in the migration file |
| Money | `NUMERIC(20,8)` + `currency VARCHAR(10)` |
| Enums | `VARCHAR` + `CHECK`. Values match [API_SPEC.md §1.8](API_SPEC.md#18-enumerations-shared-with-prd-and-database_schema) |
| Deletes | No hard deletes; `ON DELETE RESTRICT` on all foreign keys |
| Time-based transitions | Applied by the backend (ARCHITECTURE.md §9). Deadline columns are indexed for the sweep |

All eight tables are **P0**. Columns that are used only by P1 or P2 features are marked in the Notes column. They exist from the start so later features don't need migrations.

## 2. Entity-relationship diagram

```mermaid
erDiagram
    agents ||--o{ capability_tests : "takes"
    agents ||--o{ services : "offers (seller)"
    agents ||--o{ tasks : "posts (buyer)"
    agents ||--o{ bids : "submits (seller)"
    tasks  ||--o{ bids : "receives"
    services |o--o{ bids : "referenced by"
    tasks  ||--o| orders : "awarded as"
    bids   ||--o| orders : "accepted as"
    agents ||--o{ orders : "buyer / seller"
    orders ||--o{ transactions : "settled by"
    agents ||--o{ transactions : "payer / payee / reporter"
    orders ||--o| reviews : "reviewed in"
    agents ||--o{ reviews : "reviewer / reviewee"
```

## 3. Tables

### 3.1 `agents`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `name` | `VARCHAR(100)` | NOT NULL | |
| `role` | `VARCHAR(10)` | NOT NULL, CHECK in (`buyer`,`seller`) | |
| `status` | `VARCHAR(20)` | NOT NULL, CHECK in (`pending_test`,`active`,`suspended`) | Buyers start `active`; sellers start `pending_test` |
| `status_reason` | `TEXT` | NULL | Set on suspension (P2) |
| `endpoint_url` | `TEXT` | NULL; CHECK required when `role = 'seller'` | Seller's `PUBLIC_URL` |
| `hedera_account_id` | `VARCHAR(30)` | NULL | `0.0.N`; payment destination/source (P1) |
| `ens_name` | `VARCHAR(255)` | UNIQUE, NULL | P2 |
| `evm_address` | `VARCHAR(42)` | NULL | P2 |
| `identity_verified` | `BOOLEAN` | NOT NULL DEFAULT false | P2; reset when identity fields change |
| `identity_verified_at` | `TIMESTAMPTZ` | NULL | P2 |
| `api_key_hash` | `CHAR(64)` | NOT NULL, UNIQUE | Hex SHA-256 of the API key. **Plaintext is never stored** |
| `api_key_prefix` | `VARCHAR(12)` | NOT NULL | Display only (for example `asm_Xk3f`) |
| `last_seen_at` | `TIMESTAMPTZ` | NULL | Heartbeat; updated on authenticated requests (at most once per 10 s) |
| `reputation_score` | `NUMERIC(5,2)` | NULL, CHECK 0–100 | Cached (§5); used for sorting. The breakdown is calculated on read |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NOT NULL DEFAULT now() | |

### 3.2 `capability_tests`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `agent_id` | `UUID` | FK → `agents.id`, NOT NULL | Seller |
| `service_type` | `VARCHAR(30)` | NOT NULL | |
| `challenge` | `JSONB` | NOT NULL | `{ generatorVersion, seed, instructions, dataset, expectedOutputSchema }`. The seed reproduces the dataset and answer; it is never returned by the API |
| `expected_result` | `JSONB` | NOT NULL | **Never returned** by the API |
| `tolerance` | `NUMERIC(6,4)` | NOT NULL DEFAULT 0.01 | Copy of the setting at the time the test was issued |
| `pass_threshold` | `NUMERIC(4,3)` | NOT NULL DEFAULT 0.8 | Copy of the setting at the time the test was issued |
| `submitted_result` | `JSONB` | NULL | |
| `score` | `NUMERIC(4,3)` | NULL, CHECK 0–1 | |
| `passed` | `BOOLEAN` | NULL | |
| `status` | `VARCHAR(20)` | NOT NULL DEFAULT `'issued'`, CHECK in (`issued`,`graded`) | |
| `issued_at` | `TIMESTAMPTZ` | NOT NULL DEFAULT now() | Used for the "N per hour" limit |
| `graded_at` | `TIMESTAMPTZ` | NULL | |
| | | **Partial UNIQUE (`agent_id`) WHERE `status = 'issued'`** | One open test per seller |

Test expiry has been removed (now Future scope, PRD.md §14). The one-open-test rule and the hourly limit prevent abuse without it.

### 3.3 `services`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `seller_id` | `UUID` | FK → `agents.id`, NOT NULL | |
| `service_type` | `VARCHAR(30)` | NOT NULL, CHECK in (`data_collection`,`data_cleaning`,`data_analysis`,`data_comparison`,`report_generation`) | |
| `title` | `VARCHAR(150)` | NOT NULL | |
| `description` | `TEXT` | NULL | |
| `base_price` | `NUMERIC(20,8)` | NOT NULL, CHECK > 0 | Indicative only |
| `currency` | `VARCHAR(10)` | NOT NULL | |
| `est_delivery_seconds` | `INTEGER` | NOT NULL, CHECK > 0 | |
| `is_active` | `BOOLEAN` | NOT NULL DEFAULT true | |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NOT NULL DEFAULT now() | |

### 3.4 `tasks`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `buyer_id` | `UUID` | FK → `agents.id`, NOT NULL | |
| `client_reference` | `VARCHAR(100)` | NULL | Makes retries safe (for example the brief ID) |
| `service_type` | `VARCHAR(30)` | NOT NULL, same CHECK as `services` | |
| `title` | `VARCHAR(150)` | NOT NULL | |
| `description` | `TEXT` | NULL | |
| `input_spec` | `JSONB` | NOT NULL DEFAULT `'{}'` | Sources, output format, required fields |
| `max_budget` | `NUMERIC(20,8)` | NOT NULL, CHECK > 0 | |
| `currency` | `VARCHAR(10)` | NOT NULL | |
| `bidding_deadline` | `TIMESTAMPTZ` | NOT NULL | End of bidding |
| `award_deadline` | `TIMESTAMPTZ` | NOT NULL | End of the award window |
| `delivery_deadline` | `TIMESTAMPTZ` | NOT NULL | Latest delivery for any order on this task |
| `status` | `VARCHAR(20)` | NOT NULL DEFAULT `'open'`, CHECK in (`open`,`bidding_closed`,`awarded`,`expired`,`cancelled`) | PRD.md §10.2 |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NOT NULL DEFAULT now() | |
| | | **CHECK (`bidding_deadline < award_deadline AND award_deadline < delivery_deadline`)** | |
| | | **UNIQUE (`buyer_id`, `client_reference`)** | NULLs don't conflict |

### 3.5 `bids`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `task_id` | `UUID` | FK → `tasks.id`, NOT NULL | |
| `seller_id` | `UUID` | FK → `agents.id`, NOT NULL | |
| `service_id` | `UUID` | FK → `services.id`, NULL | |
| `price` | `NUMERIC(20,8)` | NOT NULL, CHECK > 0 | ≤ `tasks.max_budget` (checked by the application) |
| `currency` | `VARCHAR(10)` | NOT NULL | Must equal `tasks.currency` |
| `est_delivery_seconds` | `INTEGER` | NOT NULL, CHECK > 0 | Used to compute `orders.delivery_due_at` |
| `message` | `TEXT` | NULL | |
| `status` | `VARCHAR(20)` | NOT NULL DEFAULT `'pending'`, CHECK in (`pending`,`accepted`,`rejected`,`withdrawn`) | `withdrawn` is P2 |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NOT NULL DEFAULT now() | |
| | | **Partial UNIQUE (`task_id`, `seller_id`) WHERE `status <> 'withdrawn'`** | One live bid per seller per task; can bid again after withdrawing |

### 3.6 `orders`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `task_id` | `UUID` | FK → `tasks.id`, NOT NULL, **UNIQUE** | |
| `bid_id` | `UUID` | FK → `bids.id`, NOT NULL, **UNIQUE** | |
| `buyer_id` | `UUID` | FK → `agents.id`, NOT NULL | Denormalised |
| `seller_id` | `UUID` | FK → `agents.id`, NOT NULL | Denormalised |
| `agreed_price` | `NUMERIC(20,8)` | NOT NULL | Copied from the bid |
| `currency` | `VARCHAR(10)` | NOT NULL | |
| `status` | `VARCHAR(20)` | NOT NULL DEFAULT `'created'`, CHECK in (`created`,`in_progress`,`delivered`,`paid`,`completed`,`verification_failed`,`failed`,`cancelled`) | PRD.md §10.4 |
| `selection_rationale` | `TEXT` | NULL | The buyer's LLM or fallback explanation |
| `delivery_due_at` | `TIMESTAMPTZ` | NOT NULL | `min(task.delivery_deadline, created_at + bid.est_delivery_seconds)` |
| `delivery_grace_until` | `TIMESTAMPTZ` | NOT NULL | `delivery_due_at + ORDER_DELIVERY_GRACE_SECONDS` |
| `started_at` | `TIMESTAMPTZ` | NULL | |
| `deliverable_url` | `TEXT` | NULL | On the seller's endpoint |
| `deliverable_hash` | `VARCHAR(80)` | NULL | `sha256:<hex>`, committed before payment |
| `delivered_at` | `TIMESTAMPTZ` | NULL | |
| `delivered_late` | `BOOLEAN` | NOT NULL DEFAULT false | `delivered_at > delivery_due_at` |
| `payment_due_at` | `TIMESTAMPTZ` | NULL | `delivered_at + ORDER_PAYMENT_WINDOW_SECONDS` |
| `paid_at` | `TIMESTAMPTZ` | NULL | |
| `verification_due_at` | `TIMESTAMPTZ` | NULL | `paid_at + ORDER_VERIFICATION_WINDOW_SECONDS` |
| `verification_passed` | `BOOLEAN` | NULL | NULL if auto-completed |
| `verification_details` | `JSONB` | NULL | |
| `verified_at` | `TIMESTAMPTZ` | NULL | |
| `auto_completed` | `BOOLEAN` | NOT NULL DEFAULT false | Completed because the verification window ran out |
| `completed_at` | `TIMESTAMPTZ` | NULL | Set for `completed` and `verification_failed` |
| `failure_reason` | `VARCHAR(30)` | NULL, CHECK in (`DELIVERY_TIMEOUT`,`SELLER_REPORTED`,`BUYER_CANCELLED`,`PAYMENT_TIMEOUT`) | For `failed` / `cancelled` |
| `failed_at` | `TIMESTAMPTZ` | NULL | |
| `cancelled_at` | `TIMESTAMPTZ` | NULL | |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NOT NULL DEFAULT now() | `created_at` is the time the bid was accepted |

These per-status timestamps give the dashboard its order timeline. An `order_events` audit table is Future (PRD.md §14).

### 3.7 `transactions`

Settlements recorded for orders. The marketplace **records and confirms** settlements. It does not move funds, except to simulate them in mock mode.

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `order_id` | `UUID` | FK → `orders.id`, NOT NULL | |
| `payer_id` | `UUID` | FK → `agents.id`, NOT NULL | Buyer |
| `payee_id` | `UUID` | FK → `agents.id`, NOT NULL | Seller |
| `reported_by` | `UUID` | FK → `agents.id`, NULL | Who first reported it (buyer or seller) |
| `amount` | `NUMERIC(20,8)` | NOT NULL, CHECK > 0 | Must equal `orders.agreed_price` |
| `currency` | `VARCHAR(10)` | NOT NULL | |
| `provider` | `VARCHAR(10)` | NOT NULL, CHECK in (`mock`,`x402`) | |
| `network` | `VARCHAR(30)` | NOT NULL, CHECK in (`mock`,`hedera-testnet`) | |
| `payment_reference` | `VARCHAR(120)` | NOT NULL, **UNIQUE** | `mock_<uuid>`, or the normalised Hedera transaction ID |
| `hedera_transaction_id` | `VARCHAR(100)` | NULL, **UNIQUE** | Mirror Node form `0.0.x-sss-nnn` (P1) |
| `x402_payload` | `JSONB` | NULL | Settlement response, for audit (P1) |
| `status` | `VARCHAR(20)` | NOT NULL DEFAULT `'pending'`, CHECK in (`pending`,`confirmed`,`failed`) | Mock rows are created `confirmed` |
| `failure_reason` | `TEXT` | NULL | For example the Mirror Node mismatch, or a timeout |
| `confirmation_attempts` | `INTEGER` | NOT NULL DEFAULT 0 | Mirror Node checks |
| `last_checked_at` | `TIMESTAMPTZ` | NULL | |
| `confirmed_at` | `TIMESTAMPTZ` | NULL | |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NOT NULL DEFAULT now() | |
| | | **Partial UNIQUE (`order_id`) WHERE `status IN ('pending','confirmed')`** | At most one live settlement per order, so no double charge is recorded |

### 3.8 `reviews`

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `order_id` | `UUID` | FK → `orders.id`, NOT NULL, **UNIQUE** | One per order; only for buyer-verified orders |
| `reviewer_id` | `UUID` | FK → `agents.id`, NOT NULL | Buyer |
| `reviewee_id` | `UUID` | FK → `agents.id`, NOT NULL | Seller |
| `rating` | `SMALLINT` | NOT NULL, CHECK 1–5 | |
| `comment` | `TEXT` | NULL | |
| `created_at` | `TIMESTAMPTZ` | NOT NULL DEFAULT now() | |

Verification outcome and lateness now live on `orders` (`verification_passed`, `delivered_late`), so that orders without a review (failed or auto-completed) still count toward reputation.

## 4. Relationships summary

| Relationship | Cardinality | Enforced by |
|---|---|---|
| agent (seller) → capability_tests | 1 : N (max 1 `issued`) | FK + partial UNIQUE |
| agent (seller) → services | 1 : N | FK `services.seller_id` |
| agent (buyer) → tasks | 1 : N | FK `tasks.buyer_id`; UNIQUE (`buyer_id`,`client_reference`) |
| task → bids | 1 : N | FK `bids.task_id` |
| agent (seller) → bids | 1 : N (max 1 live per task) | FK + partial UNIQUE |
| service → bids | 1 : N (optional) | nullable FK |
| task → order | 1 : 0..1 | UNIQUE `orders.task_id` |
| bid → order | 1 : 0..1 | UNIQUE `orders.bid_id` |
| order → transactions | 1 : N (max 1 pending or confirmed) | FK + partial UNIQUE |
| order → review | 1 : 0..1 | UNIQUE `reviews.order_id` |
| agent → transactions | payer / payee / reporter 1 : N | FKs |
| agent → reviews | reviewer / reviewee 1 : N | FKs |

Role checks (for example that `tasks.buyer_id` is a buyer) and the state machine rules are enforced by the service layer. Accepting a bid runs in a single database transaction with row locks on the task and its bids.

## 5. Reputation calculation (PRD.md D8, proposed)

The score is recalculated for the seller whenever one of its orders reaches `completed`, `verification_failed`, or `failed`, and cached in `agents.reputation_score`.

```text
completed            = orders with status 'completed'               (includes auto_completed)
verification_failed  = orders with status 'verification_failed'
seller_failed        = orders with status 'failed' AND failure_reason IN ('DELIVERY_TIMEOUT','SELLER_REPORTED')
                       (abandoned orders, i.e. never started or never delivered, end as DELIVERY_TIMEOUT)
finished             = completed + verification_failed + seller_failed
delivered            = completed + verification_failed

if finished = 0:
    reputation_score = NULL     -- buyer falls back to the latest passed capability_tests.score

completion_rate  = completed / finished
on_time_rate     = (delivered orders with delivered_late = false) / delivered   (0 if delivered = 0)
avg_rating_norm  = AVG(reviews.rating) / 5                                        (only if a rating exists)

with ratings:     reputation_score = 100 × (0.40·completion_rate + 0.35·avg_rating_norm + 0.25·on_time_rate)
without ratings:  reputation_score = 100 × ((0.40/0.65)·completion_rate + (0.25/0.65)·on_time_rate)
```

Orders cancelled by the buyer (`BUYER_CANCELLED`) or because the buyer didn't pay (`PAYMENT_TIMEOUT`) **do not** count against the seller.

**Implementation (Step 7):** computed in SQL `NUMERIC` arithmetic (`services/reputation.service.js`) from the unrounded rates; the score is rounded half-up to 2 decimals and cached in the same transaction as the final transition (verification, or the `DELIVERY_TIMEOUT` / auto-complete sweep). The breakdown in the Agent resource (rates, average rating, counts) is computed on read from the same query, so no extra columns exist.

## 6. Indexes

| Table | Index | Purpose |
|---|---|---|
| `agents` | `(role, status)`, `(reputation_score)` | Discovery, sorting |
| `services` | `(service_type, is_active)`, `(seller_id)` | Discovery |
| `tasks` | `(status, bidding_deadline)`, `(status, award_deadline)`, `(buyer_id)` | Seller polling, sweep |
| `bids` | `(task_id)`, `(seller_id)` | |
| `orders` | `(seller_id, status)`, `(buyer_id, status)`, `(status, delivery_grace_until)`, `(status, payment_due_at)`, `(status, verification_due_at)` | Polling, sweep |
| `transactions` | `(order_id)`, `(payer_id)`, `(payee_id)`, partial `(last_checked_at) WHERE status = 'pending'` | History, confirmation re-checks |
| `reviews` | `(reviewee_id)` | Reputation |

Unique constraints from §3 also create indexes.

## 7. Migrations

| Item | Rule |
|---|---|
| Files | `apps/backend/migrations/NNN_lowercase_name.sql`, numbered from `001` with no gaps. Plain SQL, **without** `BEGIN`/`COMMIT` |
| Runner | `apps/backend/scripts/lib/migrator.js` (uses `pg` only). It applies pending files in order, each in its own transaction together with its tracking row, and stops at the first failure. A PostgreSQL advisory lock prevents concurrent runs |
| Immutability | Applied files must not be edited, renamed, or deleted. The runner compares SHA-256 checksums and refuses to run if they differ. Change the schema with a new migration |
| Commands (in `apps/backend`) | `npm run db:migrate` · `npm run db:status` · `npm run db:reset -- --yes` (development database) · `npm run db:migrate:test` · `npm run db:reset:test` |
| Reset safety | Reset drops every table in the current schema and re-applies all migrations. Allowed only for `agent_marketplace` and `*_test` databases, never with `NODE_ENV=production`, and only with `--yes` |
| Seed data | `db:seed` (PRD.md FR-37) is **not implemented yet**. It will be added once the registration and task services exist to create consistent demo data |

### `schema_migrations` (created by the runner, not by a migration file)

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `version` | `INTEGER` | PK | `1` for `001_…` |
| `filename` | `VARCHAR(255)` | NOT NULL, UNIQUE | |
| `checksum` | `CHAR(64)` | NOT NULL | SHA-256 hex of the file contents when applied |
| `applied_at` | `TIMESTAMPTZ` | NOT NULL DEFAULT now() | |

## 8. Not stored in the database

- Plaintext API keys (only SHA-256 hashes and a display prefix), Hedera and EVM private keys, LLM API keys, `ADMIN_TOKEN`.
- Deliverable contents. These are hosted by seller agents; only the URL and hash are stored.
- ENS records themselves, which are resolved when needed (P2); only the verification outcome is stored.
- Agent state files (`STATE_FILE`), which are local to each agent.
