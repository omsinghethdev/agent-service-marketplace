# Architecture: Agent Service Marketplace

> **Document status:** Draft v2 for hackathon MVP. Status legend and P0/P1/P2 priorities as defined in [PRD.md](PRD.md).
> **Implemented:** the backend (§3.1) with the P0 API and the database schema with its migration system (DATABASE_SCHEMA.md §7), the Buyer and Seller agents (§3.2, §3.3), and the read-only dashboard (§3.4), all with **mock payment** (no value moves). **No real payment, blockchain, identity, or LLM integration exists yet. x402 on Hedera Testnet has not been validated** (PRD.md §12).

## 1. High-level architecture

| Component | Location | Tech | Priority / status |
|---|---|---|---|
| Marketplace Backend | `apps/backend` | Node.js, Express (ESM), `zod`, `pg` | Skeleton implemented; features P0 |
| Database | external PostgreSQL | PostgreSQL | P0 |
| Buyer Agent | `agents/buyer-agent` | Node.js process + LLM client | P0 |
| Seller Agents A and B | `agents/seller-agent-a`, `agents/seller-agent-b` | Node.js processes with a small HTTP server + LLM client | P0 |
| `PaymentProvider` interface | used by agents and backend | — | P0 |
| `MockPaymentProvider` | backend mock ledger + agent adapters | — | P0 |
| `RealX402PaymentProvider` | agent adapters + backend Mirror Node check | x402, Hedera SDK / Mirror Node | P1, **pending validation** |
| Dashboard | `apps/frontend` | HTML, CSS, vanilla JS | P1, implemented (read-only, served by the backend); admin actions P2 |

External services:

| Service | Used for | Priority / status |
|---|---|---|
| LLM provider (D15) | Agent reasoning (PRD.md §7) | P0, with deterministic fallbacks |
| Hedera Testnet + Mirror Node | Real settlement and independent confirmation | P1, pending validation |
| x402 facilitator that supports Hedera | Settlement Path A | P1, pending validation (D2, D16) |
| Ethereum Sepolia (ENSv2) | Agent identity | P2, pending validation (D14) |

The **backend coordinates, applies the rules, and keeps the records. It never holds funds or private keys.** In mock mode it also acts as the simulated settlement ledger. No value moves.

## 2. Architecture diagram

Solid lines are P0. Dashed lines are P1/P2 and **not validated**.

```mermaid
flowchart LR
    OP[Human Operator]

    subgraph Marketplace["Marketplace (apps/)"]
        FE[Dashboard<br/>HTML/CSS/JS - P1]
        BE[Backend API /api/v1<br/>rules, state machines,<br/>reputation, MockPaymentProvider ledger]
        DB[(PostgreSQL)]
    end

    subgraph Agents["Agents (agents/) - independent processes"]
        BA[Buyer Agent<br/>LLM: task interpretation,<br/>bid comparison]
        SA[Seller Agent A<br/>LLM: analysis + report<br/>payment-gated /deliverables]
        SB[Seller Agent B<br/>LLM: analysis + report<br/>payment-gated /deliverables]
    end

    subgraph External["External (P1/P2, pending validation)"]
        FAC[x402 Facilitator<br/>Path A]
        HED[Hedera Testnet<br/>+ Mirror Node]
        ENS[ENSv2 on Sepolia]
    end

    LLM[LLM provider]

    OP --> FE
    FE -->|REST| BE
    BE --> DB

    BA -->|REST| BE
    SA -->|REST| BE
    SB -->|REST| BE

    BA -->|"GET deliverable, 402, retry with proof"| SA
    BA -->|"GET deliverable, 402, retry with proof"| SB

    BA --> LLM
    SA --> LLM
    SB --> LLM

    SA -.->|"Path A: verify + settle"| FAC
    SB -.->|"Path A: verify + settle"| FAC
    FAC -.->|"Path A: submits tx"| HED
    BA -.->|"Path B: buyer submits transfer"| HED
    BE -.->|"confirm settlement (Mirror Node)"| HED
    BE -.->|"P2: resolve name + records"| ENS
```

Both diagrams in this document (§2 and §4) show the same settlement options: **Mock** (the backend's ledger), **Path A** (the facilitator submits to Hedera), and **Path B** (the buyer submits to Hedera). Neither diagram assumes a real path has been chosen.

## 3. Component responsibilities

### 3.1 Backend (`apps/backend`)
- **Registry:** agent registration, API key generation and hashing, profile updates (P1), discovery, heartbeat (`last_seen_at` on every authenticated request), and the service catalog.
- **Capability testing:** generates randomised tests, grades them deterministically within tolerance, enforces attempt limits, and activates sellers.
- **Coordination:** tasks, bids, and orders. Enforces the state machines in PRD.md §10, including time-based transitions (§9).
- **Payment state:** records and confirms settlements through the configured `PaymentProvider`. An order becomes `paid` only when the backend has confirmed the settlement (§5–§6).
- **Trust:** stores reviews and calculates reputation (DATABASE_SCHEMA.md §5). ENS verification is P2.
- **Admin (P2):** suspend and reactivate agents.
- **Not responsible for:** LLM reasoning, signing or submitting blockchain transactions, holding funds, or hosting deliverables.

Internal layering follows the existing folders: `routes/` → `controllers/` → `services/` → database via `pg`. Shared concerns live in `middleware/` (auth, validation, errors, heartbeat), configuration in `config/`, and payment providers in `services/payments/`.

**Foundation (implemented, Step 1):**

| File | Responsibility |
|---|---|
| `src/app.js` | `createApp()`: builds the Express app (CORS allowlist, JSON body limit 100 kb, `/api/v1` router, 404 handler, error handler). Starts no server, so tests can mount it |
| `src/server.js` | Starts the HTTP server, logs a startup database check (non-fatal), graceful shutdown on `SIGINT`/`SIGTERM` (stop accepting connections → wait for in-flight requests → close the pool; repeat signals ignored; forced exit after 10 s) |
| `src/config/env.js` | Loads `.env` and validates it with zod. Fails fast with readable messages that never echo values |
| `src/config/db.js` | Shared `pg` pool; `query()`; `withTransaction(fn)` (COMMIT on success, ROLLBACK and rethrow on failure, client always released and destroyed if ROLLBACK fails); `checkDatabaseConnection()`; `describeDatabaseTarget()` (host:port/db only, no credentials); idempotent `closePool()` |
| `src/routes/index.js` | Registers every resource router under `/api/v1` |
| `src/middleware/validate.js` | `validate({ params, query, body })` with zod schemas; parsed data goes to `req.validated` (Express 5 `req.query` is read-only) |
| `src/middleware/errorHandler.js`, `notFound.js` | One JSON error format (API_SPEC.md §1.3, §1.6); unexpected errors return a generic 500 and are logged on the server only |
| `src/utils/AppError.js`, `response.js` | `AppError(code, message, details)` with the code → status map from API_SPEC.md §1.6; `sendData`, `sendList`, `sendError` |
| `src/middleware/auth.js` (Step 3) | `authenticate` (optional credentials: admin token or agent API key; records the heartbeat; blocks writes by suspended agents), `requireAgent`, `requireSelfAgent(param)`, `isSelfOrAdmin()` |
| `src/utils/apiKeys.js`, `dbErrors.js` (Step 3) | API key generation, SHA-256 hashing, constant-time compare; `isUniqueViolation(err, constraint)` |
| `src/schemas/` (Step 3) | Zod request schemas per resource; `common.js` holds the shared enums and pagination/sort helpers (sort fields are a whitelist mapped to SQL columns) |
| `src/services/agents.service.js` (Step 3) | Registration, lookup, listing, self-update (with row lock), heartbeat, and `toAgentResource()` (explicit field mapping; never outputs `api_key_hash`) |
| `src/services/capabilityTestGenerator.js` (Step 4) | Pure, seeded generator (mulberry32 PRNG). The same seed always produces the same 50-row CSV and expected answer. Statistics are computed exactly in integer tenths |
| `src/services/capabilityTestGrader.js` (Step 4) | Pure, deterministic grading: exact counts, ±tolerance for decimals, missing regions wrong, extras ignored; score and pass decision in integer thousandths. **No LLM** |
| `src/services/capabilityTests.service.js` (Step 4) | Issuing (agent row lock, one open test, hourly limit) and grading (test row lock, single submission, seller activation in the same transaction). `expected_result` and the seed never leave this module |
| `src/routes/capabilityTests.routes.js` (Step 4) | Mounted under `/agents/:agentId/capability-tests` (self-only seller routes) |
| `src/services/services.service.js`, `routes/services.routes.js` (Step 5) | Service catalog: create, list (`isActive` defaults to `true`), get by ID, owner-only `PATCH` (row lock; no-op changes leave `updated_at` alone) |
| `src/utils/money.js`, `schemas/common.js` money helpers (Step 5) | `moneyAmount` / `currencyCode` request schemas; `formatMoney()` (responses: 2–8 decimals) `canonicalMoney()` (equality) and `compareMoney()` (ordering, Step 6). Money is handled as strings, never floats |
| `requireActiveSeller` in `middleware/auth.js` (Step 5) | Buyers and the admin token → `403 FORBIDDEN`; sellers that aren't `active` → `403 AGENT_NOT_ACTIVE`. Reused for bidding |
| `src/services/tasks.service.js`, `routes/tasks.routes.js` (Step 6) | Tasks: create (deadline rule, `clientReference` retries checked before deadlines), list, get. `applyTaskTransitions()` runs the guarded `open → bidding_closed` and `bidding_closed → expired` (+ pending bids → `rejected`) updates, for one task on access or for all tasks in the sweep. State changes are logged (NFR-9) |
| `src/services/bids.service.js` (Step 6) | Bids: submit under a task row lock (`SELECT … FOR UPDATE`), with the documented check order and safe retries; list with per-caller visibility and the `seller` comparison block. Awarding is `POST /orders` (Step 7) |
| `src/services/timeSweep.js` (Step 6) | In-process sweep (`setInterval`, `TIME_SWEEP_INTERVAL_SECONDS`), started by `server.js` only (never in tests), never overlapping, stopped on shutdown. Covers task transitions; order transitions come with Step 7 |
| `requireAuth`, `requireBuyer` in `middleware/auth.js` (Step 6) | Any valid credentials (agent or admin); buyer-only actions (sellers and the admin token → `403 FORBIDDEN`) |
| `src/services/orders.service.js`, `routes/orders.routes.js` (Step 7) | Order lifecycle: accept a bid (task + bids locked, one transaction), start, delivery (hash committed), mock payment, verification + review. Each action locks the order row and re-checks deadlines with the database clock. `applyOrderTransitions()` runs `DELIVERY_TIMEOUT`, `PAYMENT_TIMEOUT` (never while a settlement is pending or confirmed) and auto-complete, for one order on access or for all (serialised by an advisory lock) in the sweep |
| `src/services/payments/` (Step 7) | `getPaymentProvider(name)` and `mockPaymentProvider` (backend side: `recordSettlement`, `confirmPending`). Simulated: a `confirmed` transaction with provider and network `mock`; no value moves. `RealX402PaymentProvider` is not implemented (pending validation) |
| `src/services/reputation.service.js` (Step 7) | DATABASE_SCHEMA.md §5 in SQL `NUMERIC`: `recalculateReputation()` caches `agents.reputation_score` in the same transaction as each final order transition; the Agent resource's breakdown is computed on read from the same query |
| `src/services/transactions.service.js`, `routes/transactions.routes.js` (Steps 7–8) | Transaction and Review resource mappers (Step 7); read-only `GET /transactions` and `GET /transactions/:id` with payer/payee/admin visibility and the pending re-check hook through `getPaymentProvider().confirmPending()` (Step 8) |
| `migrations/` | Numbered plain-SQL migrations (`001_initial_schema.sql` = DATABASE_SCHEMA.md §3/§6) |
| `scripts/migrate.js`, `scripts/reset.js`, `scripts/lib/` | CLI for `db:migrate`, `db:status`, `db:reset`. `lib/migrator.js` is the runner (checksums, advisory lock, one transaction per file); `lib/target.js` switches to the test database with `--test` (DATABASE_SCHEMA.md §7) |
| `test/` | `node:test` + `fetch` suites, run one file at a time (`--test-concurrency=1`) because some reset the test schema. `test/helpers/testEnv.js` must be imported first: it points `DATABASE_URL` at `TEST_DATABASE_URL` and refuses databases whose name doesn't end in `_test`. `test/helpers/db.js` provides `resetTestDatabase()` and `inRollback()` |

### 3.2 Buyer Agent (`agents/buyer-agent`)
**Status:** implemented in Step 10 (mock payment; LLM hooks use the deterministic fallback until D15 is decided).
- On startup, loads its agent ID and API key from its state file, or registers (and registers again after a `401`).
- Reads task briefs from `tasks.json`. The **LLM** turns each brief into a structured task, which is validated against a schema. If that fails, the agent uses the brief's own structured fields.
- Polls its task. Once it is `bidding_closed`, fetches the bids, calculates the deterministic scores (PRD.md §8.5), and asks the **LLM** to choose a bid and explain why. The choice must be a valid bid ID; otherwise the highest score wins. Accepts the bid before `awardDeadline` and sends `selectionRationale`.
- Polls the order until it is `delivered`, then follows the payment flow (§4). Before paying, it checks the amount, currency, order ID, and recipient in the 402 requirement.
- Saves the payment reference so retries never pay twice. Verifies the deliverable (SHA-256, parse, required fields) and reports the result and a rating.
- Handles briefs one at a time. The `POST /tasks` and `POST /orders` bodies are saved in the state file **before** they are sent, so a retry or restart repeats the same payload and gets `200` (no duplicate task or order). The outcome of each brief is logged (`OUTCOME <briefId>: …`) and kept in the state file; this is the report to the owner.
- Pays only after the seller's gate answered `402` with matching terms. If the gate is unreachable it doesn't pay and retries on the next poll.
- Rating rule (deterministic): 5 if verification passed and delivery was on time, 4 if it was late, 1 if verification failed.
- **`tasks.json` format:** an array of `{ id, brief, task }`. `id` becomes the task's `clientReference`; `brief` is the natural-language request (input for the LLM, D15); `task` holds the structured fields used as the fallback: `serviceType`, `title`, `description`, `inputSpec`, `maxBudget`, `currency`, and the windows `biddingWindowSeconds`, `awardWindowSeconds` (optional) and `deliveryWindowSeconds`, counted from task creation.

### 3.3 Seller Agents (`agents/seller-agent-a`, `agents/seller-agent-b`)
**Status:** implemented in Step 10 (mock payment; template report until D15 is decided).

**Code layout:** both sellers run the same code from `agents/seller-core` (decided 2026-12-05). `seller-agent-a` and `seller-agent-b` each contain only their `package.json` (`npm start` runs `../seller-core/src/index.js`), `.env`, state file and deliverables folder. The process reads everything from its working directory, so the two sellers have separate identities, keys, state and strategy, and differ only in configuration.

**Dataset (P0, `data_analysis`):** the task carries the data inline as `inputSpec.dataset`, a `region,value` CSV (at most 10 000 rows). Sellers fetch no URLs, so D12 (allowed data sources) is not involved. A seller skips tasks without a usable dataset, with an `outputFormat` other than `json`, or with `requiredFields` it can't produce (it can produce `region`, `count`, `mean`, `median`, `min`, `max`, `summary`).
- Two **independent** processes, each with its own configuration and keys and a different pricing and speed strategy.
- Register (with the same state-file behaviour as the buyer), take the capability test, and publish services.
- Poll `open` tasks and bid using rule-based checks (service type, currency, minimum price, deadline feasibility, executable input). Price = max(`MIN_PRICE`, `maxBudget` × `PRICE_FACTOR`), capped at `maxBudget`, rounded to cents; ETA = `BASE_DELIVERY_SECONDS`. Each task is evaluated once; the decision is saved in the state file.
- Poll their orders, start the ones they won, and run the analysis. **Statistics are computed in code. The LLM writes the narrative summary and report**, with a template if the LLM is unavailable.
- Save each deliverable under its order ID, compute its SHA-256, and submit the delivery before `deliveryGraceUntil`. The file is written once and reused after a restart, so the committed hash never changes.
- Run an HTTP server that exposes `GET /deliverables/:orderId` behind the **payment gate** (§5.3) and `GET /health`.
- Must be reachable from the buyer at `PUBLIC_URL`. Polling the backend does **not** remove this requirement.

### 3.4 Dashboard (`apps/frontend`): P1, implemented (read-only)
- **Files:** plain `index.html`, `styles.css` and `app.js`; no framework, no build step, no dependencies.
- **Serving:** the backend serves the folder with `express.static`, after the `/api/v1` routes and before the JSON 404 handler (`apps/backend/src/app.js`). Open `http://localhost:3000/`. This is D13's proposed default; D13 itself stays **Proposed** (PRD.md §15). Unknown paths still return the standard JSON `404 NOT_FOUND`.
- **API communication:**
  - `fetch` to the relative path `/api/v1`, so no CORS setup is needed when the backend serves the page.
  - **GET requests only:** the dashboard never creates or changes data.
  - It uses the documented endpoints and query parameters only (API_SPEC.md §11); there are no dashboard-specific endpoints.
- **Authentication boundary:**
  - Public data (agents, services, tasks) is loaded without a token.
  - Orders, transactions, full bid lists, settled volume, and order/payment activity need the **admin token** (`ADMIN_TOKEN`). The operator enters it in the page.
  - The token is kept in `sessionStorage` for the browser session and sent only on admin requests.
  - A `401`/`403` clears it and shows the token form again.
- **Refresh:**
  - Polls every 15 s, plus a manual refresh button and a resync when the browser reconnects.
  - The API status badge reflects the latest refresh.
  - Errors are shown in place and retried on the next refresh.
- **Views:**
  - **Overview:** stat cards (registered agents, active services, open tasks, settled volume), the newest agents, and the activity stream.
  - **Agents:** status, online/offline (`Agent.online`), identity verified, and for sellers the reputation breakdown (score /100, capability test %, completion and on-time rates, average rating, order counts).
  - **Services.**
  - **Task board:** tasks with their bids (below).
  - **Orders:** a timeline of each status timestamp, the seller name, and the buyer's `selectionRationale`.
  - **Transactions:** provider, amount, status, payment reference, and the HashScan link only when a real `hederaTransactionId` exists. None exist while payment is mock.
  - The current view is kept in the URL hash (`#agents`, `#tasks`, …), so refresh and back/forward work.
- **Bids per task:**
  - `GET /tasks/:taskId/bids` (admin), fetched only when the operator opens a task. It is fetched again only when the task's `status`, `bidCount` or `updatedAt` changes; tasks with `bidCount` 0 are not fetched.
  - Bids on `open` tasks are labelled **sealed**: agents can't see them yet; only admin access shows them (§12, A6).
- **Settled volume:**
  - The sum of `confirmed` transactions from `GET /transactions?status=confirmed` (admin), added in exact decimal arithmetic (8 decimal places, no floating point).
  - It is recalculated only when the confirmed count changes, and is labelled **mock, NO REAL VALUE**.
  - No token, a rejected token, zero, and a failed load are shown differently.
- **Activity stream:**
  - The newest 12 events, each taken from a timestamp field the API returns: agent registered, service published, task posted, and with the admin token, the order lifecycle and confirmed settlements. Records without a timestamp are skipped.
- **Counts:** totals come from `pagination.total`. Lists load the newest 50 records (orders and transactions included) and say so when more exist.
- **Escaping:** all API values are HTML-escaped before rendering.
- **Known limitations:**
  - The Agents grid shows only the newest 50 agents, so older agents can't be browsed (FRONTEND-ISSUE-VERIFICATION.md #12, **pending**).
  - The other lists have no paging either.
  - Settled volume adds up at most 2,000 confirmed transactions, and says "partial" beyond that.
- **Not built:** suspend/reactivate (P2).
- **Testing:** `apps/backend/test/frontend.test.js` covers static serving and source-level checks of `app.js` (read-only, documented endpoints, token handling, money and escaping helpers). Page behaviour is checked with the browser checklist in `docs/DASHBOARD_CHECKLIST.md`.

## 4. Communication flow

All agent-to-backend and dashboard-to-backend traffic is REST over HTTP/JSON under `/api/v1`. The only direct agent-to-agent traffic is the buyer retrieving a deliverable from the seller's payment-gated endpoint.

```mermaid
sequenceDiagram
    autonumber
    participant B as Buyer Agent
    participant API as Backend API
    participant S as Seller Agent (A/B)
    participant F as x402 Facilitator (Path A)
    participant H as Hedera Testnet + Mirror Node

    Note over S,API: Onboarding (P0)
    S->>API: POST /agents (role=seller)
    API-->>S: agent + apiKey (pending_test)
    S->>API: POST /agents/:id/capability-tests
    S->>API: POST /agents/:id/capability-tests/:testId/submissions
    API-->>S: passed → active
    S->>API: POST /services

    Note over B,S: Task and bidding (P0)
    B->>B: LLM turns brief into structured task
    B->>API: POST /tasks
    S->>API: GET /tasks?status=open (poll)
    S->>API: POST /tasks/:id/bids (before biddingDeadline)
    Note over API: system: open → bidding_closed at biddingDeadline
    B->>API: GET /tasks/:id/bids (task is bidding_closed)
    B->>B: deterministic scores + LLM choice
    B->>API: POST /orders { bidId, selectionRationale } (before awardDeadline)

    Note over S,B: Execution and delivery (P0)
    S->>API: GET /orders?sellerId=me (poll)
    S->>API: POST /orders/:id/start
    S->>S: compute stats in code, LLM writes report, hash it
    S->>API: POST /orders/:id/delivery { deliverableUrl, deliverableHash }

    Note over B,H: Payment through the PaymentProvider
    B->>S: GET /deliverables/:orderId
    S-->>B: 402 + payment requirement (amount, currency, orderId, payTo)
    B->>B: check amount == agreedPrice, payTo == seller, orderId

    alt MockPaymentProvider (P0)
        B->>API: POST /orders/:id/payment { provider: "mock" }
        API->>API: record confirmed mock transaction, order → paid
        API-->>B: transaction (paymentReference)
        B->>S: GET /deliverables/:orderId + X-Payment-Reference
        S->>API: GET /transactions?orderId=… (check confirmed, payee, amount)
        S-->>B: 200 deliverable
    else RealX402PaymentProvider, Path A: facilitator (P1, pending validation)
        B->>S: retry with x402 payment payload (signed by buyer)
        S->>F: verify + settle
        F->>H: submit transfer (buyer → seller)
        F-->>S: settlement response incl. Hedera tx ID
        S-->>B: 200 deliverable + X-Payment-Reference (normalized tx ID)
        S->>API: POST /orders/:id/payment { provider: "x402", hederaTransactionId }
        B->>API: POST /orders/:id/payment (same tx ID, idempotent)
        API->>H: Mirror Node lookup (retry)
        API->>API: confirmed → order paid
    else RealX402PaymentProvider, Path B: direct transfer fallback (P1, pending validation)
        B->>H: submit transfer buyer → seller (memo includes orderId)
        H-->>B: receipt incl. tx ID
        B->>S: retry with proof (tx ID)
        S->>H: Mirror Node lookup
        S-->>B: 200 deliverable + X-Payment-Reference
        B->>API: POST /orders/:id/payment { provider: "x402", hederaTransactionId }
        API->>H: Mirror Node lookup (retry)
        API->>API: confirmed → order paid
    end

    Note over B,API: Verification and reputation (P0)
    B->>B: verify sha256, format, required fields
    B->>API: POST /orders/:id/verification { passed, checks, rating }
    API->>API: order completed / verification_failed, recalculate reputation
```

**Polling, not push.** Agents poll the backend every `POLL_INTERVAL_MS` (for example 2–5 s). Webhooks are Future.

## 5. Payment abstraction

### 5.1 Interface

Every component loads the provider named in `PAYMENT_PROVIDER` (`mock` or `x402`). It must be the same in all processes. The backend rejects payment reports from a different provider (`400 PAYMENT_PROVIDER_MISMATCH`).

```js
// Seller agent: payment gate
createRequirement(order)            // -> PaymentRequirement (body of the 402 response)
verifyProof(order, proof)           // -> { valid, paymentReference, settlementDetails }

// Buyer agent
pay(order, requirement)             // -> PaymentProof (sent on retry)

// Backend
recordSettlement(order, report)     // -> Transaction (status: confirmed | pending | failed)
confirmPending(transaction)         // -> Transaction (re-check; used by reads and the sweep)
```

### 5.2 Providers

| | `MockPaymentProvider` (P0) | `RealX402PaymentProvider` (P1, **pending validation**) |
|---|---|---|
| Requirement (402 body) | `{ provider: "mock", orderId, amount, currency, payTo: <sellerAgentId> }` | x402 payment requirements in the format of the x402 spec version we adopt, with `payTo` = the seller's `hederaAccountId` and the order ID in the resource/description |
| Buyer `pay` | Calls `POST /orders/:id/payment { provider: "mock" }`. The proof is the returned `paymentReference` | Path A: a signed x402 payment payload. Path B: submits a Hedera transfer, and the proof is the transaction ID |
| Seller `verifyProof` | Looks up the reference with `GET /transactions?orderId=…` (implemented in Step 8), or in the order's ◊ `transactions` from `GET /orders/:orderId`. It must be `confirmed`, with the seller as payee and the agreed amount | Path A: facilitator verify + settle. Path B: Mirror Node lookup |
| Backend settlement | Its own ledger. The transaction is confirmed straight away, and only the order's buyer can create one | Independent Mirror Node confirmation (§6.4) |
| Value moved | None | Testnet asset (D1) |

`RealX402PaymentProvider` must stay **disabled** (`PAYMENT_PROVIDER=mock`) until the spike in PRD.md §12 passes. If it never passes, the marketplace still works from end to end with mock payment (PRD NFR-12).

### 5.3 Seller payment gate rules: idempotent and tied to the order

| Order status (from the backend) | Request | Response |
|---|---|---|
| `delivered`, no confirmed settlement | No proof | `402` + requirement |
| `delivered`, no confirmed settlement | Valid proof | `200` deliverable + `X-Payment-Reference` |
| `paid` / `completed` / `verification_failed` | `X-Payment-Reference` matching the order's confirmed settlement (or the seller's own settlement record) | `200` deliverable. **Never charged again** |
| `paid` / `completed` / `verification_failed` | Missing or wrong reference | `403 PAYMENT_REFERENCE_REQUIRED`. **Never** `402` |
| any other status | any | `409 ORDER_NOT_DELIVERABLE` (or `404` if unknown) |

- A 402 is issued **only** while the order is `delivered` and unpaid. A retry by the buyer therefore can't lead to a second charge.
- The buyer always sends its saved `X-Payment-Reference` before asking for a new payment.
- The deliverable and its hash never change after delivery.
- **Payer binding:** in mock mode only the order's buyer can settle (backend auth). In real mode the backend checks that the on-chain payer is the buyer's registered `hederaAccountId`. Under Path A this depends on what the facilitator's transaction shows, so it is pending validation.
- `X-Payment-Reference` is a header defined by this project, not part of x402.

### 5.4 What payment does *not* provide

Neither x402 nor the MVP provides escrow, refunds, or dispute resolution. The protections are:
1. pay-on-retrieval, so the buyer never pays for undelivered work;
2. a hash committed before payment, so the seller can't swap content after being paid;
3. the buyer's checks of the amount, recipient, and order ID before paying;
4. idempotent retrieval, so a retry never charges twice;
5. reputation consequences when verification fails.

## 6. Hedera settlement (P1, **pending validation**)

Nothing in this section has been validated. The spike (PRD.md §12) decides between Path A and Path B (D16).

### 6.1 Who signs, submits, and pays

| Step | Path A: x402 + facilitator | Path B: direct transfer fallback | Mock |
|---|---|---|---|
| Who authorises the payment | Buyer agent, signing with its Hedera key | Buyer agent (Hedera SDK) | n/a |
| Who submits it to Hedera | Facilitator *(assumed; pending)* | Buyer agent | n/a |
| Who pays the network fee | Facilitator or buyer *(pending: depends on the facilitator's design)* | Buyer | n/a |
| Where value moves | Buyer account → seller account *(expected; pending)* | Buyer account → seller account; memo `asm:<orderId>` | None |
| How the transaction ID is obtained | The seller gets it from the facilitator's settlement response and returns it to the buyer as `X-Payment-Reference` | The buyer gets it from the SDK receipt and sends it to the seller as proof | The backend generates `mock_<uuid>` |
| Who verifies | Seller (via the facilitator) and **backend (Mirror Node)** | Seller and **backend** (Mirror Node) | Backend (its own ledger) |
| Who reports to the backend | Seller and/or buyer (idempotent) | Buyer and/or seller (idempotent) | The buyer's settle call is the report |

Path B is **not** x402 settlement. If it is used, it must be described as "an x402-style 402 handshake with direct Hedera settlement".

### 6.2 Transaction ID normalisation
- The SDK form is `0.0.1234@1733400000.123456789`. The Mirror Node form is `0.0.1234-1733400000-123456789`.
- The backend accepts either and stores the **Mirror Node form**: split at `@`, replace the `.` in the timestamp part with `-`, and join with `-`.
- The normalised ID is unique across transactions, so a payment can't be reported twice for different orders.

### 6.3 What the Mirror Node check verifies
1. The transaction exists and its result is `SUCCESS`.
2. Its transfers include `amount` (in the D1 asset) from the buyer's `hederaAccountId` to the seller's `hederaAccountId`.
3. Path B only: the memo contains the order ID.
4. Its consensus timestamp is after the order's `deliveredAt`.
5. The normalised ID hasn't already been used for another order.

### 6.4 When the backend checks
1. **Inline:** `POST /orders/:id/payment` queries the Mirror Node up to 4 times, waiting 0, 1, 2, and 4 s (about 7 s in total).
   - Confirmed → `201`/`200`; the order is `paid`.
   - A mismatch, or a result other than `SUCCESS` → the transaction is `failed`; `400 PAYMENT_VERIFICATION_FAILED`.
   - Not found yet → the transaction stays `pending`; `202`; the order stays `delivered`.
2. **On read:** `GET /transactions/:id` and `GET /orders/:id` re-check pending transactions that haven't been checked in the last 5 s.
3. **Sweep:** the in-process sweep (§9) re-checks every pending transaction.
4. **Timeout:** a transaction still pending after `PAYMENT_CONFIRMATION_TIMEOUT_SECONDS` (300) becomes `failed`. The order's payment timeout does not fire while a transaction is pending.

## 7. Identity (ENSv2 on Sepolia): P2, pending validation

### 7.1 Verification
- An agent may register an ENS name on Sepolia. `POST /agents/:id/identity/verify` resolves it through a **version-agnostic resolver library** (D14) and checks:
  - the **address record** equals `evmAddress`;
  - the **text record `hedera.account`** (our own key, D3) equals `hederaAccountId`.
- If both match, the agent is marked `identityVerified`. **This does not block P0 or P1.** Agents without ENS can do everything.
- **Limitation:** matching records prove that the ENS name's owner linked those accounts. They do not prove that the API client is that owner. A signed ownership challenge is Future.

### 7.2 ENS (Sepolia) and Hedera are separate ecosystems
- ENS lives on **Ethereum Sepolia**. Settlement happens on **Hedera Testnet**. They have different account models: `0x…` addresses vs `0.0.N` account IDs.
- Resolving an ENS name **does not** give a Hedera account, and an ENS address record **is not** a Hedera payment destination.
- The link has to be **explicit**: the name owner sets the `hedera.account` text record, and it must match the `hederaAccountId` the agent registered.
- The buyer always pays the `hederaAccountId` stored by the backend. ENS verification, when available, is extra assurance.
- Nothing in the MVP bridges assets or messages between Sepolia and Hedera.

## 8. Security model (MVP)

| Concern | Approach |
|---|---|
| API key generation | `asm_` + 32 bytes from `crypto.randomBytes`, base64url-encoded. Returned once at registration. |
| API key storage | Only `SHA-256(key)` as hex (`api_key_hash`, unique) and an 8-character display prefix. Plaintext is never stored or logged. A salted hash isn't needed because the key is high-entropy, and a deterministic hash allows lookup by hash. |
| Agent auth (implemented) | `Authorization: Bearer <apiKey>`. The backend checks the format (`asm_` + 43 characters), hashes the key, looks up the agent by hash, and confirms the match with a constant-time comparison. Suspended agents get `403 AGENT_SUSPENDED` on write requests. Credentials that are sent but invalid return `401` even on public endpoints. Revoking a key means replacing its hash (rotation is P2). |
| Admin auth (implemented) | `Authorization: Bearer <ADMIN_TOKEN>` from the backend environment (at least 32 characters, compared in constant time). Admin access is **disabled** when the variable is unset. The admin is not an agent and gets `403 FORBIDDEN` on agent-only endpoints. Used for dashboard reads of restricted data, and for admin actions (P2). |
| Heartbeat (implemented) | A side effect of successful agent authentication: `last_seen_at = now()` at most once per 10 s, without changing `updated_at`. There is no dedicated endpoint. |
| Ownership | Agents may only act on their own resources (see the auth rules in API_SPEC.md). |
| CORS | `cors` with origins from `CORS_ORIGIN` (comma-separated exact origins; `*` and paths are rejected at startup). Browsers from other origins get no CORS headers. Not needed if the dashboard is served by the backend. Requests without an `Origin` header (agents, curl) are unaffected. |
| Write rate limits (implemented) | In-memory, per-IP fixed windows on `/api/v1` write requests (POST, PUT, PATCH, DELETE): `RATE_LIMIT_WRITES_PER_MINUTE` (120) for all writes, plus `RATE_LIMIT_REGISTRATIONS_PER_HOUR` (20) for `POST /agents`. Over the limit: `429 RATE_LIMITED` with `details.retryAfterSeconds` and a `Retry-After` header (API_SPEC.md §1.10). GET is never limited. Counters reset when the process restarts and are not shared between instances, which is enough for the single free instance (§14). `0` disables a limit; the backend test suites run with both off, except `test/rateLimit.test.js`. |
| Client address behind a proxy (implemented) | `TRUST_PROXY` sets Express `trust proxy` to that many hops (default `0`: the socket address). On Render, set `1`: `req.ip` is then the last `X-Forwarded-For` entry, added by Render's proxy, so a client can't pick its own address by sending the header. This follows Render's guidance; confirm it after the first deploy (§14). Only the rate limiter reads `req.ip`; nothing reads `req.protocol`, `req.hostname` or `req.secure`. |
| Seller payment gate binding (implemented) | `GATE_HOST` sets the interface the seller's gate listens on. Unset, a loopback `PUBLIC_URL` binds the matching loopback address, so the gate isn't reachable from the local network: `localhost` → `127.0.0.1`, a literal `127.x.x.x` → that exact address, `[::1]` → `::1`. Any other `PUBLIC_URL` listens on all interfaces. The buyer's `http://localhost:<port>` requests still connect: Node tries `::1`, then `127.0.0.1`. |
| Payment safety | §5.3 (idempotency, payer binding), §6.3 (independent confirmation). |
| Secrets | API keys, the admin token, Hedera keys, and LLM keys are kept in git-ignored `.env` files and agent state files. |
| Known limitation | Anyone can register, so one party can create fake agents and trade with itself to boost reputation. The registration rate limit slows this down but doesn't prevent it. Mitigation is Future (PRD.md §14). |

## 9. Time-based transitions

There is no external scheduler. The backend applies time-based transitions in two ways:
1. **When a record is accessed:** before reading or writing a task or order, it applies any transitions that are due.
2. **In-process sweep:** a `setInterval` every `TIME_SWEEP_INTERVAL_SECONDS` (10) runs bulk updates:
   - `open → bidding_closed`
   - `bidding_closed → expired` (its `pending` bids become `rejected`)
   - `created` / `in_progress → failed` (`DELIVERY_TIMEOUT`)
   - `delivered → cancelled` (`PAYMENT_TIMEOUT`)
   - `paid → completed` (auto)
   - re-checking pending transactions

Every transition is idempotent (`UPDATE … WHERE status = <expected>`), so running both is safe.

**Implemented (Step 6):** the two task transitions, both on access (`GET /tasks`, `GET /tasks/:id`, `POST /tasks/:id/bids`, `GET /tasks/:id/bids`) and in the sweep.

**Implemented (Step 7):** the three order transitions (`DELIVERY_TIMEOUT`, `PAYMENT_TIMEOUT` only when no settlement is pending or confirmed, auto-complete), on access (every `/orders` endpoint, for the order concerned or, for lists, all orders) and in the sweep, with the reputation of affected sellers recalculated in the same transaction. Re-checking pending transactions is a no-op until x402 exists, because mock transactions are created `confirmed`.

## 10. Configuration (agent environment contract)

`apps/backend/.env.example` currently contains `NODE_ENV`, `PORT`, `DATABASE_URL`, `TEST_DATABASE_URL`, `CORS_ORIGIN`, `ADMIN_TOKEN` (commented out), `CAPABILITY_TEST_PASS_THRESHOLD`, `CAPABILITY_TEST_MAX_PER_HOUR`, `TASK_AWARD_WINDOW_SECONDS`, `TIME_SWEEP_INTERVAL_SECONDS`, `PAYMENT_PROVIDER`, `ORDER_DELIVERY_GRACE_SECONDS`, `ORDER_PAYMENT_WINDOW_SECONDS`, `ORDER_VERIFICATION_WINDOW_SECONDS`, `RATE_LIMIT_WRITES_PER_MINUTE`, `RATE_LIMIT_REGISTRATIONS_PER_HOUR`, and `TRUST_PROXY`. These are validated at startup by `src/config/env.js`. The other variables are planned and will be added when they are implemented.

### 10.1 Backend

| Variable | Priority | Default / example |
|---|---|---|
| `NODE_ENV` | Implemented | `development` (or `test`, `production`). Test runs set `test`, which silences unexpected-error logging |
| `PORT` | Implemented | `3000` |
| `DATABASE_URL` | P0 (configured locally) | `postgresql://USER@localhost:5432/agent_marketplace` |
| `TEST_DATABASE_URL` | P0 (configured locally) | `postgresql://USER@localhost:5432/agent_marketplace_test`. Used only by `node:test` suites; never point it at the development database |
| `ADMIN_TOKEN` | Implemented (optional) | At least 32 random characters; admin access is disabled when unset |
| `CORS_ORIGIN` | Implemented | `http://localhost:3000` (default). Comma-separated exact origins; `*` is rejected |
| `PAYMENT_PROVIDER` | Implemented | `mock`. Only `mock` is accepted for now; `x402` (P1) is refused at startup until the spike passes (PRD.md §12) |
| `TASK_AWARD_WINDOW_SECONDS` | Implemented | `300` (integer, 1–86400) |
| `ORDER_DELIVERY_GRACE_SECONDS` | Implemented | `120` (integer, 1–86400) |
| `ORDER_PAYMENT_WINDOW_SECONDS` | Implemented | `600` (integer, 1–86400) |
| `ORDER_VERIFICATION_WINDOW_SECONDS` | Implemented | `600` (integer, 1–86400) |
| `TIME_SWEEP_INTERVAL_SECONDS` | Implemented | `10` (integer, 1–3600) |
| `CAPABILITY_TEST_PASS_THRESHOLD` | Implemented | `0.8` (0 < x ≤ 1, at most 3 decimals; copied into each test when issued) |
| `CAPABILITY_TEST_MAX_PER_HOUR` | Implemented | `3` (integer, 1–100) |
| `RATE_LIMIT_WRITES_PER_MINUTE` | Implemented | `120` (integer, 0–100000; `0` disables). Per-IP limit for all write requests (§8) |
| `RATE_LIMIT_REGISTRATIONS_PER_HOUR` | Implemented | `20` (integer, 0–100000; `0` disables). Per-IP limit for `POST /agents` (§8) |
| `TRUST_PROXY` | Implemented | `0` (integer, 0–10). Reverse-proxy hops for Express `trust proxy`; `1` on Render (§8, §14) |
| `HEDERA_NETWORK` / `HEDERA_MIRROR_NODE_URL` | P1 | `testnet` / public testnet Mirror Node URL |
| `PAYMENT_CONFIRMATION_TIMEOUT_SECONDS` | P1 | `300` |
| `SEPOLIA_RPC_URL` | P2 | RPC endpoint |

### 10.2 Buyer Agent

| Variable | Priority | Purpose |
|---|---|---|
| `BACKEND_URL` | P0 | Marketplace API base URL |
| `AGENT_NAME` | P0 | Display name |
| `STATE_FILE` | P0 | Saved agent ID and API key (git-ignored) |
| `PAYMENT_PROVIDER` | P0 | Must match the backend |
| `POLL_INTERVAL_MS` | P0 | Polling interval |
| `TASKS_FILE` | P0 | Task briefs (`tasks.json`) |
| `SCORING_WEIGHTS` | P0 | `0.4,0.4,0.2` (price, quality, speed) |
| `LLM_PROVIDER`, `LLM_MODEL`, `LLM_API_KEY` | P0 | Optional. Without them the agent uses its deterministic fallback. **Implemented:** only `none` (or unset) is accepted until D15 is decided |
| `SELLER_REQUEST_TIMEOUT_MS` | Implemented | Timeout for requests to a seller's gate (default `10000`) |
| `EXIT_WHEN_DONE` | Implemented | `true` = exit after every brief has finished (scripted runs); default `false` |
| `HEDERA_ACCOUNT_ID`, `HEDERA_PRIVATE_KEY` | P1 | Paying in real mode |
| `ENS_NAME`, `EVM_ADDRESS` | P2 | Identity |

### 10.3 Seller Agents (each has its own `.env`)

| Variable | Priority | Purpose |
|---|---|---|
| `BACKEND_URL`, `AGENT_NAME`, `STATE_FILE`, `PAYMENT_PROVIDER`, `POLL_INTERVAL_MS` | P0 | Same as the buyer |
| `PORT`, `PUBLIC_URL` | P0 | Deliverable server; `PUBLIC_URL` is registered as `endpointUrl` |
| `GATE_HOST` | Implemented (optional) | Interface the gate listens on. Unset: the matching loopback address for a loopback `PUBLIC_URL` (`localhost` → `127.0.0.1`, `127.x.x.x` → itself, `[::1]` → `::1`), otherwise all interfaces; `0.0.0.0` forces all interfaces (§8) |
| `SERVICE_TYPES` | P0 | For example `data_analysis`. **Implemented:** only `data_analysis` can be executed, so other types are refused at startup |
| `CURRENCY` | Implemented | Currency the seller prices and bids in (default `HBAR`); tasks in other currencies are skipped |
| `MIN_PRICE`, `PRICE_FACTOR`, `BASE_DELIVERY_SECONDS` | P0 | Pricing and speed strategy (different for A and B) |
| `DELIVERABLES_DIR` | P0 | Local storage for deliverables |
| `LLM_PROVIDER`, `LLM_MODEL`, `LLM_API_KEY` | P0 | Optional. Without them a template is used. **Implemented:** only `none` (or unset) is accepted until D15 is decided |
| `CAPABILITY_TEST_FAIL_FIRST`, `SIMULATE_NO_DELIVERY` | P0 (demo flags) | PRD.md acceptance criteria 3 and 11 |
| `HEDERA_ACCOUNT_ID` | P1 | Account that receives payment |
| `X402_FACILITATOR_URL` | P1 | Path A only |
| `ENS_NAME`, `EVM_ADDRESS` | P2 | Identity |

## 11. Demo operations

- **Reset and seed:** backend scripts `db:reset` (drop and recreate the schema from migrations) and `db:seed` (optional demo data). For development only.
- **Agent state:** agents keep `{ agentId, apiKey }` in `STATE_FILE`, and register again when they get a `401` after a reset. State files (`agents/*/state*.json`) and deliverable folders (`agents/*/deliverables/`) are git-ignored.
- **Task source:** the buyer reads briefs from `agents/buyer-agent/tasks.json` on startup and posts them one at a time.
- **Testnet setup:**
  - P0 needs none.
  - P1: three Hedera Testnet accounts (buyer, Seller A, Seller B) funded from the testnet faucet; the buyer must hold enough for payments and, for Path B, network fees; plus a facilitator account if we host our own facilitator (Path A).
  - P2: Sepolia ETH, ENS names registered on Sepolia, the `hedera.account` text records set, and an RPC endpoint.

## 12. Important architectural decisions

| # | Decision | Rationale |
|---|---|---|
| A1 | The backend never holds funds | Avoids custody; real payments go directly from buyer to seller |
| A2 | The payment gate lives on the seller's deliverable endpoint | Matches x402's "pay to access a resource" model; payment happens together with retrieval |
| A3 | Pay on retrieval, with a hash committed before payment. **Confirmed** (PRD.md D20, decided 2026-12-05) | Fair-exchange protection without escrow |
| A4 | Agents are independent processes using REST only | Matches the brief; agents can be swapped out |
| A5 | Agents poll instead of receiving webhooks | Simplest reliable option for a hackathon. Sellers must still be reachable at `PUBLIC_URL` for deliverable retrieval |
| A6 | Sealed bids, which the buyer can see only after bidding closes | Fair competition; matches the `bidding_closed` award phase |
| A7 | Explicit ENS → Hedera mapping (P2) | The ecosystems are separate |
| A8 | Reputation is calculated by the backend from recorded outcomes | One consistent score for the agents and the dashboard |
| A9 | Time-based transitions run on access plus an in-process sweep | No extra infrastructure; idempotent |
| A10 | Testnets or mock only | Hackathon scope |
| **A11** | **`PaymentProvider` interface with mock and real x402 implementations** | P0 doesn't depend on unvalidated external services. Real payment is switched on by configuration |
| **A12** | **The backend confirms settlement independently** | `paid` doesn't depend on one party's report |
| **A13** | **LLMs only in agents; the backend is deterministic** | Rules stay auditable and testable; agents have fallbacks |
| A14 | Hackathon hosting: the public demo is a website only, one Render Free web service (backend + dashboard) and Neon Free Postgres (§14). No agents are hosted or kept running; they can still be run by hand for development and testing. Decided 2026-12-06 | No cost; one public HTTPS URL; nothing to keep running. The agent code and APIs stay unchanged for future development |

## 13. Local runtime layout (proposed)

| Process | Default port | Status |
|---|---|---|
| Backend (+ dashboard static files, P1) | 3000 | Implemented (API and dashboard) |
| Seller Agent A | 4001 | Implemented (Step 10) |
| Seller Agent B | 4002 | Implemented (Step 10) |
| Buyer Agent | none (client only) | Implemented (Step 10) |
| PostgreSQL | 5432 | P0 |

## 14. Free hosting deployment (Render + Neon). Decided 2026-12-06

The public demo is a **website only**, on free tiers: the backend serves the API and the read-only dashboard, and Neon stores the data. Payments stay **mock only**: settlements are simulated and no value moves. Hedera, x402 and ENSv2 are still pending validation and not integrated.

```text
Public demo (deployed)
  Render Free web service (HTTPS)            Neon Free Postgres
    backend + dashboard  ──────────────────►   DATABASE_URL (sslmode=verify-full)

Optional, not part of the deployment: agents run by hand on a developer machine
  Seller A gate 127.0.0.1:4001 ◄──┐
  Seller B gate 127.0.0.1:4002 ◄──┤ buyer retrieves deliverables at http://localhost:<port>
  Buyer ──────────────────────────┘
  (all three call the backend at BACKEND_URL only while they are running)
```

| Component | Where | Notes |
|---|---|---|
| Backend + dashboard | Render Free web service | One process serves `/api/v1` and the dashboard (§3.4). Render sets `PORT`; the server listens on all interfaces. Health check: `GET /api/v1/health` |
| Database | Neon Free Postgres | Connection URL with `sslmode=verify-full` and without `channel_binding` (`pg` reads `sslmode` from the URL; no code option is set) |
| Buyer, Seller A, Seller B | **Not deployed** | Not needed to deploy or view the demo. No hosted agents, background workers or always-on agent processes. The code and APIs are unchanged, and the agents can be run by hand for development or testing (see "Optional local agents" below) |

**What the public demo shows:** the dashboard displays only what is in the database. A freshly migrated database is empty, so the dashboard shows its empty states until records are created, by agents run by hand or by API calls. The demo must not be presented as running live autonomous agent workflows.

**Render service settings:**
- Repository root directory left empty: the dashboard (`apps/frontend`) is outside `apps/backend`.
- Build command: `cd apps/backend && npm ci --omit=dev`.
- Node.js version: `NODE_VERSION=24` pins the runtime explicitly; Render gives it precedence over every other version source. `engines.node` (`>=24`) in `apps/backend/package.json` is not enough on its own: the repository root has no `package.json`, so Render reads the first one it finds in a subdirectory, and an open range follows future major releases.
- Start command: `cd apps/backend && npm run db:migrate && npm start`. Free instances have no pre-deploy step; the migration runner holds a lock and applies only pending files, so running it on every start is safe.
- Environment (names only): `NODE_VERSION=24`, `NODE_ENV=production`, `DATABASE_URL` (secret), `ADMIN_TOKEN` (secret, a new value), `CORS_ORIGIN` (the Render URL), `PAYMENT_PROVIDER=mock`, `TRUST_PROXY=1`. Optionally `RATE_LIMIT_WRITES_PER_MINUTE` and `RATE_LIMIT_REGISTRATIONS_PER_HOUR`. `PORT` is set by Render; `TEST_DATABASE_URL` is not used.

**Optional local agents (development and testing only):** not part of the deployment. When needed, run them by hand with launch-time overrides, without editing `.env` (a `.env` file never overrides shell variables): `BACKEND_URL` (the Render URL) and `STATE_FILE=./state.prod.json` for all three, plus `DELIVERABLES_DIR=./deliverables/prod` for the sellers. A separate state file keeps the local development identities; pointing an agent at a different backend makes it register again.

**Free-tier limitations** (check the providers' pricing pages before relying on them):
- **Render Free:** the service sleeps after 15 minutes without traffic, and the next request waits about a minute while it starts. While it sleeps, the time sweep (§9) doesn't run; transitions are still applied when records are accessed. Free instance hours are limited per month (enough for one service running all month).
- **Neon Free:** 1 GB of storage, a monthly compute-hours quota, and a monthly network-transfer quota per project. The compute suspends after 5 minutes idle and resumes on the next query. The time sweep queries the database every `TIME_SWEEP_INTERVAL_SECONDS`, so the database stays awake whenever the backend is. Without traffic, both idle; anything that keeps calling the API (for example agents left running) keeps them awake.
- **No live agent activity:** no agents run in the deployment, so no new tasks, bids or orders appear on their own.
- **Rate limits:** counters are in memory and reset when Render restarts the service.

**After the first deploy, check `TRUST_PROXY=1` (best-effort):**
1. From a phone or mobile hotspot, send more than `RATE_LIMIT_REGISTRATIONS_PER_HOUR` invalid `POST /api/v1/agents` requests until one returns `429`.
2. From a different network, send one more. It should get `400`, not `429`. If it gets `429`, clients are sharing one address: Render probably has more than one proxy in front of the app. Adjust `TRUST_PROXY` and repeat.

Cautions:
- The check uses up the registration limit of the network it runs from **for an hour**. If you plan to run the optional agents against the deployed backend, don't run step 1 from that machine before they have registered. Use a phone or hotspot, or run it only after any agent registration you need is done.
- A passing check is evidence, not proof. Both networks may reach Render through the same edge or proxy path, or through different ones, so one success doesn't prove the client address is right for every proxy route. Results can also change if Render changes its proxy setup.
