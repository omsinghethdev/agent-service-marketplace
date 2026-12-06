# Documentation Changelog: Agent Service Marketplace

| | |
|---|---|
| **Project** | Agent Service Marketplace |
| **Date** | 2026-12-05 |
| **Change** | Docs v1 → v2: corrections from [DOCUMENTATION_REVIEW.md](DOCUMENTATION_REVIEW.md) |
| **Files changed** | [PRD.md](PRD.md), [ARCHITECTURE.md](ARCHITECTURE.md), [API_SPEC.md](API_SPEC.md), [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md) |
| **Not changed** | DOCUMENTATION_REVIEW.md (kept as the historical record), application code, `.env.example`, `.gitignore`. No tables or migrations were created |

## 1. Summary of structural changes

- **Priorities added everywhere.** Every planned item is tagged **P0** (full flow with mock payment), **P1** (real x402/Hedera after validation, plus the dashboard), or **P2** (ENS, admin, extra lifecycle actions).
- **New task status `bidding_closed`** and a new `awardDeadline` / `award_deadline`.
- **Order status `rejected` renamed to `verification_failed`.**
- **Payment abstraction:** `PaymentProvider` with `MockPaymentProvider` (P0) and `RealX402PaymentProvider` (P1, pending validation). A time-boxed validation spike is defined in PRD.md §12.
- **Settlement:** Path A (facilitator) and Path B (direct transfer fallback) are both documented. For each path it is stated who signs, who submits, who pays fees, and how the transaction ID is obtained and verified. Both remain **pending validation**.
- **Backend-confirmed settlement:** an order becomes `paid` only after the backend confirms the settlement.
- **The API spec now defines:** resource schemas, error codes, sorting, safe-retry rules, and an endpoint index with priorities.
- **Where the LLM is used** is now stated (PRD.md §7), with deterministic fallbacks.
- **New sections:** configuration and environment variables, demo operations, testnet setup, time-based transitions.

## 2. Findings resolved

### Critical

| Finding | Resolution | Where |
|---|---|---|
| **C1** Task expires when the award should happen | Added the `bidding_closed` status and `award_deadline`. Bids are accepted only while `open`. Awards are allowed only while `bidding_closed` and before `awardDeadline`. The task expires only after `awardDeadline`. New error codes `BIDDING_CLOSED`, `BIDDING_STILL_OPEN`, `AWARD_WINDOW_CLOSED` | PRD.md §8.4 (FR-17–FR-21), §10.2; API_SPEC.md §1.6, §2.4, §7, §8, §9 (`POST /orders`); DATABASE_SCHEMA.md §3.4; ARCHITECTURE.md §4, §9 |
| **C2** x402 on Hedera unvalidated but on the critical path | Added the `PaymentProvider` interface (decision A11). `MockPaymentProvider` is P0, so the marketplace works end to end without real payment. `RealX402PaymentProvider` is P1 and disabled until the spike passes. The spike has a 4-hour time-box, exit criteria, and go/no-go outcomes. Nothing claims x402 on Hedera works | PRD.md §1, §11, §12, NFR-12, D2; ARCHITECTURE.md §5; API_SPEC.md §9 (`/payment`) |
| **C3** Diagrams disagreed on settlement | Both diagrams now show the same three options (Mock, Path A, Path B). Real paths are dashed and marked pending. A table covers signer, submitter, fee payer, where value moves, how the transaction ID is obtained, who verifies, and who reports | ARCHITECTURE.md §2, §4, §6.1; PRD.md D16 |

### Major

| Finding | Resolution | Where |
|---|---|---|
| **M1** Only the buyer reports payment | `paid` requires settlement confirmed by the backend: its own ledger for mock, the Mirror Node for x402. In x402 mode either the buyer or the seller can report, idempotently (decision A12) | PRD.md FR-27, FR-28; ARCHITECTURE.md §5.2, §6.1, §6.4; API_SPEC.md §9 (`/payment`) |
| **M2** Paid deliverable not idempotent or tied to the order | Seller gate rules: a 402 only while the order is `delivered` and unpaid; after payment, the content is served for a matching `X-Payment-Reference` and **never** charged again. The payer is bound to the buyer. Partial unique index: one live settlement per order | ARCHITECTURE.md §5.3; API_SPEC.md §12; PRD.md FR-29; DATABASE_SCHEMA.md §3.7 |
| **M3** Contradictory failure and late-delivery rules | One policy: on time before `deliveryDueAt`; accepted and flagged late before `deliveryGraceUntil`; afterwards the order fails (`DELIVERY_TIMEOUT`) from `created` or `in_progress`. Also defined `PAYMENT_TIMEOUT` and auto-complete | PRD.md FR-25, FR-31, §10.4; API_SPEC.md §9; DATABASE_SCHEMA.md §3.6; ARCHITECTURE.md §9 |
| **M4** Reputation ignored failed orders | New formula: completion rate (counting `DELIVERY_TIMEOUT` and `SELLER_REPORTED`, including abandoned orders), average rating, and on-time rate. Outcomes are read from `orders`, so orders without a review still count | DATABASE_SCHEMA.md §5, §3.8; PRD.md FR-33; API_SPEC.md §2.1 |
| **M5** No agent update endpoint | Added `PATCH /api/v1/agents/:agentId` (P1, self only). Identity changes reset `identityVerified`. Key rotation added as P2 | API_SPEC.md §4; PRD.md FR-5, FR-8 |
| **M6** API key hashing unspecified | `asm_` + 32 random bytes (base64url), SHA-256 hex stored in `api_key_hash`, plus a display prefix. Plaintext is never stored or logged. Lookup by hash | ARCHITECTURE.md §8; DATABASE_SCHEMA.md §3.1; PRD.md FR-2, NFR-1; API_SPEC.md §1.2 |
| **M7** Capability test was a GET that created data, and was gameable | Issuing is now `POST …/capability-tests`, and answers go to `POST …/submissions`. Randomised CSV, ±0.01 tolerance, pass at 0.8, one open test at a time, 3 per hour (`429`), expected answer never returned | API_SPEC.md §5, §2.2; PRD.md FR-9–FR-12, D6; DATABASE_SCHEMA.md §3.2 |
| **M8** Resource objects undefined | Full schemas for Agent, CapabilityTest, Service, Task, Bid, Order, Transaction, and Review | API_SPEC.md §2 |
| **M9** ENSv2 on the critical path | ENS verification moved to **P2**. It doesn't block P0 or P1. Uses a version-agnostic resolver library. The acceptance criterion moved to P2 | PRD.md FR-7, §11.3, §13 (#14), D4, D14; ARCHITECTURE.md §7; API_SPEC.md §4 |
| **M10** Where AI/LLM is used was undefined | Buyer: task interpretation and bid comparison (validated, with fallback). Seller: analysis narrative and reports (statistics computed in code). Backend: no LLM (decision A13) | PRD.md §5, §7, §8.5; ARCHITECTURE.md §3.2, §3.3 |
| **M11** Timing of payment confirmation undefined | Inline retries (0, 1, 2, 4 s) → `202` if pending → re-check on read and in the sweep → `failed` after 300 s. Transaction IDs normalised to Mirror Node form. Defined exactly what the Mirror Node check verifies | ARCHITECTURE.md §6.2–§6.4; API_SPEC.md §9; DATABASE_SCHEMA.md §3.7 |

### Minor

| Finding | Resolution | Where |
|---|---|---|
| **m1** NAT claim | Rationale reworded. Sellers must be reachable at `PUBLIC_URL` | ARCHITECTURE.md §12 (A5), §3.3 |
| **m2** `502` missing from the status table | Added, along with `202`, `429`, `503` | API_SPEC.md §1.5 |
| **m3** Dataset endpoint unspecified | The dataset is now returned inline in the test | API_SPEC.md §2.2 |
| **m4** Couldn't bid again after withdrawing | Partial unique index `WHERE status <> 'withdrawn'` | DATABASE_SCHEMA.md §3.5 |
| **m5** Order deadline ignored the bid's ETA | `deliveryDueAt = min(task deadline, order created + bid ETA)` | PRD.md FR-24; API_SPEC.md §9; DATABASE_SCHEMA.md §3.6 |
| **m6** `rejected` used for both bids and orders | Order status renamed to `verification_failed` | All four documents |
| **m7** No timeout for `paid` | Auto-complete after `ORDER_VERIFICATION_WINDOW_SECONDS` (`auto_completed`) | PRD.md FR-31; DATABASE_SCHEMA.md §3.6 |
| **m8** Missing timestamps for the timeline | Added `failed_at`, `cancelled_at`, `completed_at`, and due-date columns. **`order_events` table moved to Future**: the per-status timestamps are enough for the MVP timeline | DATABASE_SCHEMA.md §3.6; PRD.md §14 |
| **m9** Couldn't demonstrate a failing seller | Seller B fails its first attempt using the `CAPABILITY_TEST_FAIL_FIRST` demo flag | PRD.md §13 (#3); ARCHITECTURE.md §10.3 |
| **m10** Problem statement didn't justify a marketplace | Added discovery, trust signals, and price competition | PRD.md §3 |
| **m11** Concurrency when accepting a bid | One database transaction with `SELECT … FOR UPDATE` | API_SPEC.md §9; PRD.md NFR-2; DATABASE_SCHEMA.md §4 |
| **m12** Health response breaks the envelope | **Kept flat, documented as a permanent exception (D19).** Reason: the endpoint is already implemented and verified, and changing it would mean changing code, which was out of scope | API_SPEC.md §1.3, §3; PRD.md D19 |
| **m13** `transactions` had no `updated_at` | Added, plus `confirmation_attempts` and `last_checked_at` | DATABASE_SCHEMA.md §3.7 |
| **m14** Fake agents trading with themselves | Documented as a known limitation; mitigation moved to Future | ARCHITECTURE.md §8; PRD.md §4, §14 |

### Missing requirements

| Finding | Resolution | Where |
|---|---|---|
| **R1** Safe retries | NFR-5, plus a table of retry behaviour for every state-changing endpoint. `clientReference` added for tasks | PRD.md NFR-5; API_SPEC.md §1.7; DATABASE_SCHEMA.md §3.4 |
| **R2** Demo reset and seed | `db:reset` / `db:seed` scripts; agent state files and automatic re-registration | PRD.md FR-37, FR-38; ARCHITECTURE.md §11 |
| **R3** Testnet setup | None for P0. Hedera accounts and faucet for P1. Sepolia ETH and ENS records for P2 | ARCHITECTURE.md §11 |
| **R4** Where buyer tasks come from | `agents/buyer-agent/tasks.json`, interpreted by the LLM | PRD.md FR-15; ARCHITECTURE.md §3.2, §11 |
| **R5** Agent environment variables | Full variable tables for the backend, buyer, and sellers | ARCHITECTURE.md §10 |
| **R6** CORS policy | `CORS_ORIGIN`; not needed when the dashboard is served by the backend | PRD.md NFR-11; ARCHITECTURE.md §8; API_SPEC.md §11 |
| **R7** Agent heartbeat | `last_seen_at` updated on authenticated requests; `online` derived from it | PRD.md FR-6; DATABASE_SCHEMA.md §3.1; API_SPEC.md §1.2, §2.1 |
| **R8** LLM usage | Same as M10 | PRD.md §7 |

### Contradictions between documents (review §5)

| Item | Resolved by |
|---|---|
| X1 | C1 |
| X2 | C3 |
| X3 | M3 |
| X4 | M4 |
| X5 | M5 |
| X6 | m1 |

## 3. Things moved, removed, or reprioritised (with reasons)

| Item | Change | Reason |
|---|---|---|
| `GET /agents/:id/reputation` | Removed; folded into `Agent.reputation` | One fewer endpoint; the dashboard and buyer already fetch agents |
| `GET /agents/:id/capability-test` | Replaced with `POST` endpoints | M7 (GET requests shouldn't create data) |
| Capability-test expiry (`expires_at`) | Moved to Future | The one-open-test rule and hourly limit already prevent abuse; it was unnecessary state for the MVP |
| `reviews.verification_passed`, `reviews.delivered_on_time` | Moved to `orders` (`verification_passed`, `delivered_late`) | Orders without a review must still count toward reputation (M4) |
| ENS verification, admin suspend/reactivate | P1 → **P2** | M9; neither blocks the core demo |
| Task cancel, order cancel, seller-reported failure, bid withdraw, `GET /bids/:id` | Moved to **P2** (not removed) | The P0 flow doesn't need them; timeouts cover abandoned orders |
| Dashboard | Moved to **P1** (read-only) | Not needed for the agents' flow, and can be built in parallel. Still part of the product vision |
| `order_events` table | Future | m8; per-status timestamps are enough |

No product requirement was removed. Everything moved is still documented with a priority or listed as Future.

## 4. Validation performed

| Check | Result |
|---|---|
| Cross-references (`DOC.md §x`) point to existing sections | Pass (checked with grep) |
| No old terms (order status `rejected`, `GET …/capability-test`, `expires_at`) remain | Pass |
| Status values match across PRD.md §10, API_SPEC.md §1.8, DATABASE_SCHEMA.md §3 | Pass |
| Every P0 step has endpoints and tables | Pass (see below) |
| Task and order transitions are complete. Every non-final state has an exit, and every final state is reachable | Pass. Task final states: `awarded`, `expired`, `cancelled`. Order final states: `completed`, `verification_failed`, `failed`, `cancelled` |
| The payment and delivery flow completes with mock payment | Pass (traced below) |
| No integration is described as implemented or validated | Pass. Only the health endpoint is marked Implemented; x402, Hedera, and ENS are all "pending validation" |
| x402 never claimed to provide escrow or disputes; ENS/Hedera separation stated | Pass (ARCHITECTURE.md §5.4, §7.2) |
| Mermaid diagrams | Checked by reading through. **Not rendered.** Preview them in a Mermaid-capable viewer |

**P0 coverage:**

| P0 step | API | Tables |
|---|---|---|
| Register agents | `POST /agents` | `agents` |
| Capability test | `POST …/capability-tests`, `…/submissions` | `capability_tests` |
| Register services | `POST /services`, `GET /services` | `services` |
| Create task | `POST /tasks` | `tasks` |
| Evaluate and bid | `GET /tasks?status=open`, `POST /tasks/:id/bids` | `bids` |
| Compare and select | `GET /tasks/:id/bids` (with seller reputation) | `bids`, `agents` |
| Create order | `POST /orders` | `orders` |
| Execute and deliver | `GET /orders?sellerId=`, `/start`, `/delivery` | `orders` |
| Mock payment | Seller `GET /deliverables` (402) → `POST /orders/:id/payment {mock}` → seller `GET /transactions?orderId=` → 200 | `transactions`, `orders` |
| Verify and review | `POST /orders/:id/verification` | `orders`, `reviews` |
| History and reputation | `GET /transactions`, `GET /agents/:id` | `transactions`, `agents`, `orders`, `reviews` |

**Mock flow trace:**
1. The order is `delivered`.
2. The buyer's GET to the deliverable returns `402 {provider: mock}`.
3. The buyer checks the amount, recipient, and order ID.
4. `POST /payment {mock}` creates a confirmed transaction, and the order becomes `paid`.
5. The buyer's GET with `X-Payment-Reference`: the seller checks the transaction (confirmed, seller is payee, amount matches) and returns `200`.
6. The buyer verifies and calls `POST /verification`. The order becomes `completed` and reputation is recalculated.
7. A retry of step 5 returns `200` without creating a new transaction. A retry of step 4 returns `200` with the same transaction.

## 5. Unresolved decisions

See PRD.md §15. The ones that need attention:

| # | Decision | Status |
|---|---|---|
| **D2 / D16** | Does x402 work on Hedera Testnet, and which settlement path? | Pending validation (spike) |
| **D20** | When the buyer pays: on retrieval or upfront. The MVP workflow in the brief lists payment before execution | **Decided 2026-12-05: pay on retrieval** (see §6) |
| **D15** | LLM provider and model | Open |
| **D12** | Allowed data sources | Open (not needed for the P0 `data_analysis` demo) |
| **D14** | Whether ENSv2 is usable on Sepolia | Pending validation (P2) |
| D1, D6–D9, D13, D17, D18 | Asset, test parameters, weights, formula, windows, hosting, dashboard priority | Proposed defaults in place |

## 6. Change log

A running record of significant decisions made after docs v2, newest first. Each entry gives the date, the decision, the reason, and the files affected.

| Date | Decision | Reason | Files affected |
|---|---|---|---|
| 2026-12-06 | **Free hosting decided (A14): the public demo is a website only.** One Render Free web service for the backend + dashboard, and Neon Free Postgres. No agents are hosted or kept running, and the demo isn't presented as running live agent workflows; a fresh database shows empty states. The agent code and APIs are unchanged and can still be run by hand for development or testing (optionally against the public URL, with launch-time `BACKEND_URL`, `STATE_FILE=./state.prod.json` and the sellers' `DELIVERABLES_DIR=./deliverables/prod`). Payments stay mock only; Hedera, x402 and ENSv2 stay out of scope. Backend `package.json` now declares `engines.node >=24`, and the Render service pins the runtime with `NODE_VERSION=24` (Render doesn't reliably use `engines` from a subdirectory `package.json`). Render start command runs `db:migrate` before `npm start` (free instances have no pre-deploy step) | Public URL for the hackathon submission at no cost. Render's free Postgres expires after 30 days; Neon's free tier doesn't expire or pause projects | `apps/backend/package.json`, `docs/ARCHITECTURE.md` §12 (A14), §14 (new), `README.md` |
| 2026-12-06 | **Per-IP write rate limits (API behaviour change).** In-memory fixed windows on `/api/v1` writes: `RATE_LIMIT_WRITES_PER_MINUTE` (default 120) and `RATE_LIMIT_REGISTRATIONS_PER_HOUR` (default 20, `POST /agents`); `0` disables. Over a limit: the existing `429 RATE_LIMITED` with `details.retryAfterSeconds`, plus a `Retry-After` header. GET is never limited. New `TRUST_PROXY` (default 0; `1` on Render) sets Express `trust proxy`. The backend test environment turns the limits off; `test/rateLimit.test.js` covers them. No dependency added | The deployed API is public, and every write endpoint was open to unlimited requests | `apps/backend/src/middleware/rateLimit.js` (new), `apps/backend/src/app.js`, `apps/backend/src/config/env.js`, `apps/backend/.env.example`, `apps/backend/test/rateLimit.test.js` (new), `apps/backend/test/helpers/testEnv.js`, `docs/API_SPEC.md` §1.5, §1.6, §1.10 (new), §4, `docs/ARCHITECTURE.md` §8, §10, §10.1 |
| 2026-12-06 | **Seller payment gate binds to loopback by default.** New optional `GATE_HOST`. Unset: a loopback `PUBLIC_URL` binds the matching loopback address (`localhost` → `127.0.0.1`, `127.x.x.x` → itself, `[::1]` → `::1`); all interfaces otherwise | A gate whose public URL is `localhost` can only be used from the same machine, so listening on every interface only exposed it to the local network. The buyer's `http://localhost` requests still connect | `agents/seller-core/src/{config.js, index.js}`, `agents/seller-core/test/units.test.js`, `agents/seller-agent-{a,b}/.env.example`, `docs/ARCHITECTURE.md` §8, §10.3 |
| 2026-12-06 | **Step 11: read-only dashboard implemented** (P1, FR-35, mock payment). Static `apps/frontend` (plain HTML/CSS/JS) served by the backend with `express.static` after the `/api/v1` routes and before the JSON 404. **D13 stays Proposed**: only its proposed default is in use. GET requests only, to documented endpoints, with no dashboard-specific endpoints. Public: agents (reputation breakdown), services, tasks. Admin token (`sessionStorage`, cleared on `401`/`403`): bids per task (sealed while open), orders (status timeline, `selectionRationale`), transactions, settled volume (sum of `confirmed` transactions in exact decimal arithmetic, labelled NO REAL VALUE), order/payment activity. Counts use `pagination.total`; the view is kept in the URL hash. **Known limitation, pending:** the Agents grid shows only the newest 50 agents. New test file `test/frontend.test.js` (static serving and source-level checks of `app.js`) plus a browser checklist in `docs/DASHBOARD_CHECKLIST.md` (kept out of `apps/frontend`, which is served publicly). No API, schema or business-logic change | Observer dashboard (PRD.md §8.8); issues in FRONTEND-ISSUE-VERIFICATION.md | `apps/frontend/{index.html, styles.css, app.js}`, `docs/DASHBOARD_CHECKLIST.md`, `apps/backend/src/app.js` (static serving), `apps/backend/test/frontend.test.js`, `docs/ARCHITECTURE.md` (header, §1, §3.4, §13), `docs/PRD.md` §1, §8.8 (FR-35), `docs/API_SPEC.md` §11, `CLAUDE.md` §1, `README.md` |
| 2026-12-06 | **Fix:** restored two README lines lost on the dashboard branch (the `curl` health check and the test-database comment) | Unrelated content had been removed by accident | `README.md` |
| 2026-12-05 | **Step 10 done: Buyer Agent and Seller Agents A and B** (mock payment). The buyer turns briefs into tasks, scores bids (PRD.md §8.5), awards, pays on retrieval after checking the 402 terms, verifies and reviews. The sellers onboard, publish a service, bid by rule, execute `data_analysis` in code, deliver behind the payment gate (ARCHITECTURE.md §5.3) and survive restarts without duplicate bids, deliveries or payments. Tests: seller unit tests, buyer unit tests, and an agent-to-agent flow test (`agents/e2e`) that runs the backend on the test database with real agent processes. No backend code changed | P0 agents (PRD.md §11.1) | `agents/**`, `.gitignore`, `docs/ARCHITECTURE.md` §3.2, §3.3, §10.2, §10.3, §11, §13, `docs/API_SPEC.md` §12, `docs/PRD.md` §1, `CLAUDE.md` §1, §3, §4, §5, §7, `README.md` |
| 2026-12-05 | **Seller code shared in `agents/seller-core`** (user decision). Seller A and B directories hold only `package.json`, `.env`, state and deliverables, and run `../seller-core/src/index.js`. This is an explicit exception to "agents never import code from each other"; the buyer has its own copy of the small helpers | One seller codebase, as "different strategies by env vars, not forked logic" requires, without duplicating it | `CLAUDE.md` §4, §7, `docs/ARCHITECTURE.md` §3.3 |
| 2026-12-05 | **LLM: deterministic fallback only until D15 is decided** (user decision). The hooks (task interpretation, bid choice, seller narrative) exist and validate any LLM output, but `LLM_PROVIDER` accepts only `none`. D15 stays **Open** | D15 is an open decision; NFR-12 requires the agents to work without an LLM | `docs/ARCHITECTURE.md` §10.2, §10.3 |
| 2026-12-05 | **`data_analysis` input is inline:** `inputSpec.dataset` holds a `region,value` CSV (user decision). Sellers fetch no URLs, so D12 stays open and untouched. The API already keeps extra `inputSpec` keys, so there is no API change | Fills a gap: the docs did not say where the analysed data comes from | `docs/ARCHITECTURE.md` §3.3 |
| 2026-12-05 | **Gaps filled in the agent contract (no rule changed):** the `tasks.json` brief format; new agent variables `CURRENCY` (seller), `SELLER_REQUEST_TIMEOUT_MS` and `EXIT_WHEN_DONE` (buyer); `SERVICE_TYPES` limited to `data_analysis` (the only executable type); the gate answers `503` when it can't reach the backend (never `402`); deterministic rating rule (5 on time, 4 late, 1 failed); agents have no npm dependencies (Node 24 built-ins) | The docs listed the behaviour but not these details | `docs/ARCHITECTURE.md` §3.2, §3.3, §10.2, §10.3, `docs/API_SPEC.md` §12, `CLAUDE.md` §3 |
| 2026-12-05 | **Step 9 done: end-to-end script.** `apps/backend/test/e2e.test.js` scripts one buyer and two sellers through the real HTTP API on the test database, covering PRD.md §13 criteria 1–11 (mock payment, pay on retrieval). New npm script `test:e2e`; the file also runs in `npm test`. The test rebuilds the test schema first, uses real short deadlines (no SQL time shifts) and sets `ORDER_DELIVERY_GRACE_SECONDS=1` for its own process only (`test/helpers/e2eEnv.js`). The seller gate is the existing test-only stand-in; the buyer's bid choice uses a deterministic fallback (no LLM). No application code or API behaviour changed | BACKEND_READINESS.md §7 step 9; check the whole P0 flow before building the agents | `apps/backend/test/e2e.test.js`, `apps/backend/test/helpers/e2eEnv.js`, `apps/backend/package.json`, `docs/PRD.md` §1, `CLAUDE.md` §1, §5, `README.md` |
| 2026-12-05 | **Step 8 done: transaction history.** Read-only `GET /transactions` and `GET /transactions/:transactionId`, reusing the Step 7 Transaction mapper and the payment provider's `confirmPending()` for the documented pending re-check. No reputation endpoint was added: reputation stays in the Agent resource (API_SPEC §1.9), as implemented in Step 7. `PAYMENT_PROVIDERS` and `TRANSACTION_STATUSES` added to the shared enums. **No schema change, no migration** | P0 transaction history (FR-34) | `apps/backend/src/{services/transactions.service.js, controllers/transactions.controller.js, routes/transactions.routes.js, routes/index.js, schemas/transactions.schemas.js, schemas/common.js}`, `test/transactions.test.js`, `docs/API_SPEC.md` §1.9, §10, `docs/ARCHITECTURE.md` §3.1, §5.2, `docs/PRD.md` §1, `CLAUDE.md` §1 |
| 2026-12-05 | **Rules made explicit where the docs were silent (no rule changed):** for agents, `/transactions` filters only narrow the caller's own transactions (same rule as `GET /orders`); transactions without `confirmedAt` sort last in both directions (same as the agents list); list status codes `200`, `400`, `401`; `x402_payload` is never returned; no write routes | Exact, testable behaviour, consistent with Steps 3 and 7 | `docs/API_SPEC.md` §10 |
| 2026-12-05 | **Step 7 done: orders, mock payment, verification and reputation (backend side).** `POST /orders`, `GET /orders`, `GET /orders/:orderId`, `POST /orders/:id/start`, `/delivery`, `/payment` (mock), `/verification`; order transitions on access and in the sweep; `MockPaymentProvider` (backend side) in `services/payments/`; reputation per DATABASE_SCHEMA §5; `PAYMENT_PROVIDER` and the three `ORDER_*` windows added to the env schema. Follows D20 (pay on retrieval). **No schema change, no migration** | P0 order lifecycle | `apps/backend/src/{services/orders.service.js, services/reputation.service.js, services/transactions.service.js, services/payments/index.js, services/payments/mockPaymentProvider.js, services/agents.service.js, services/timeSweep.js, controllers/orders.controller.js, routes/orders.routes.js, routes/index.js, schemas/orders.schemas.js, schemas/common.js, config/env.js}`, `.env.example`, `test/{orders,env}.test.js`, `test/helpers/{marketplace,sellerGate}.js`, `docs/API_SPEC.md` §1.6, §1.9, §2.1, §2.6, §9, §12, `docs/ARCHITECTURE.md` §3.1, §5.2, §9, §10, `docs/DATABASE_SCHEMA.md` §5, `docs/PRD.md` §1, `CLAUDE.md` §1, §6 |
| 2026-12-05 | **Approved by the user: the HTTP 402 payment gate stays in the seller agent.** Step 7 builds the backend side only; the gate (`GET /deliverables/:orderId`) is built with the seller agents, as API_SPEC §12 and ARCHITECTURE §5.3 already state. Step 7 tests use a test-only stand-in written to those rules | The Step 7 request asked for the 402 flow, which the docs place outside the backend | `docs/API_SPEC.md` §12 |
| 2026-12-05 | **Approved by the user: an x402 payment report returns `503 PAYMENT_PROVIDER_UNAVAILABLE`, and `PAYMENT_PROVIDER` accepts only `mock` at startup.** §1.5 (503 example) and §1.6 (`PAYMENT_PROVIDER_MISMATCH`) both seemed to cover the case; `400 PAYMENT_PROVIDER_MISMATCH` is now reserved for a provider that is available but differs | Resolve the contradiction; keep x402 disabled until validated | `docs/API_SPEC.md` §1.6, §9, `docs/ARCHITECTURE.md` §10.1 |
| 2026-12-05 | **Approved by the user: `notes` removed from `POST /orders/:id/delivery`.** It had no column and was never returned | Avoid silently discarded data; no migration | `docs/API_SPEC.md` §9 |
| 2026-12-05 | **Rules made explicit where the docs were silent (no rule changed):** `POST /orders` check order and retry identity (same `bidId` + same rationale); conflicting delivery or verification repeats → `409 INVALID_STATE_TRANSITION`; `deliverableUrl` must share the seller `endpointUrl`'s scheme, host and port; hash format `sha256:` + 64 lower-case hex; verification `passed` must match the checks, `rating` required (1–5), `comment` ≤ 2000; agents list only their own orders; reputation breakdown computed on read with 2 decimals | Exact, testable behaviour | `docs/API_SPEC.md` §2.1, §9, `docs/DATABASE_SCHEMA.md` §5 |
| 2026-12-05 | **D20 decided by the user: pay on retrieval** (option A). The buyer pays after delivery, when it retrieves the deliverable through the seller's payment gate (`402` only while the order is `delivered` and unpaid); the seller commits the SHA-256 hash before payment. The existing lifecycle (`created → in_progress → delivered → paid → completed / verification_failed`), API contract, `PAYMENT_TIMEOUT` (`delivered → cancelled`, not counted against the seller), and verification window are **unchanged**. No escrow, refunds or partial upfront payments. Upfront payment (option B) was rejected. Architecture decision A3 marked confirmed. **Documentation status change only; no behaviour, schema or API change** | Required before Step 7 (orders). Every detailed spec already described pay on retrieval; upfront payment without escrow would let a seller take payment and never deliver, and doesn't fit x402's pay-to-access-a-resource model | `docs/PRD.md` §15, `docs/ARCHITECTURE.md` §12, `docs/DOCUMENTATION_CHANGELOG.md` §5, §6, `docs/BACKEND_READINESS.md` §6, §7, §9, `CLAUDE.md` §2 |
| 2026-12-05 | **Step 6 done: tasks and bidding.** `POST /tasks`, `GET /tasks`, `GET /tasks/:taskId`, `POST /tasks/:taskId/bids`, `GET /tasks/:taskId/bids`; time-based task transitions on access and in the in-process sweep; `TASK_AWARD_WINDOW_SECONDS` and `TIME_SWEEP_INTERVAL_SECONDS` added to the env schema. **No schema change, no migration** | P0 tasks and bidding | `apps/backend/src/{services/tasks.service.js, services/bids.service.js, services/timeSweep.js, services/agents.service.js (formatter extracted), controllers/tasks.controller.js, controllers/bids.controller.js, routes/tasks.routes.js, routes/index.js, schemas/tasks.schemas.js, schemas/bids.schemas.js, schemas/common.js, utils/money.js, middleware/auth.js, config/env.js, server.js}`, `.env.example`, `test/{tasks,bids,env}.test.js`, `test/helpers/marketplace.js`, `docs/API_SPEC.md` §1.9, §2.4, §2.5, §7, §8, `docs/ARCHITECTURE.md` §3.1, §9, §10, `docs/PRD.md` §1, `CLAUDE.md` §1, §6 |
| 2026-12-05 | **Decision confirmed by the user: awarding a bid stays in Step 7** (`POST /orders`, as FR-24 and API_SPEC §9 define). The Step 6 request listed "winning bid selection and award", but an award without an order would contradict FR-24. Step 6 provides the buyer's comparison data only | Keep the documented single-transaction award | `docs/API_SPEC.md` §8 |
| 2026-12-05 | **Approved by the user: bid `serviceId` rule.** Optional; when sent, it must be the seller's own active service with the task's `serviceType` and `currency`, otherwise `400 VALIDATION_ERROR` on `serviceId`. Previously unspecified | Bids reference services (Step 5) but no rule existed | `docs/API_SPEC.md` §2.5, §8 |
| 2026-12-05 | **Approved by the user: another buyer calling `GET /tasks/:taskId/bids` gets `403 FORBIDDEN`.** Status code added to the endpoint | Previously unspecified | `docs/API_SPEC.md` §8 |
| 2026-12-05 | **Rules made explicit where the docs were silent (no rule changed):** task and bid field limits (`clientReference` ≤ 100, `description` ≤ 5000, `message` ≤ 2000, `inputSpec` key types, deadlines need a time zone); `clientReference` retries are checked before the deadline rule; bid check order (existing bid → closed → currency → budget → service), so a same-payload bid retry returns `200` after bidding closes; `bidCount` excludes `withdrawn` bids and is public; bids list is paginated; the `seller` block holds `score` and `capabilityTestScore` | Exact, testable behaviour | `docs/API_SPEC.md` §2.4, §2.5, §7, §8 |
| 2026-12-05 | **Step 5 done: service management.** `POST /services`, `GET /services`, `GET /services/:serviceId` (P1, delivered early), and the approved `PATCH /services/:serviceId`, built to the revised contract. **No schema change, no migration** | P0 service catalog | `apps/backend/src/{services/services.service.js, controllers/services.controller.js, routes/services.routes.js, routes/index.js, schemas/services.schemas.js, schemas/common.js, utils/money.js, middleware/auth.js}`, `test/services.test.js`, `docs/API_SPEC.md` §1.9, §6, `docs/ARCHITECTURE.md` §3.1, `docs/PRD.md` §1, `CLAUDE.md` §1, §6 |
| 2026-12-05 | **New endpoint approved by the user: `PATCH /api/v1/services/:serviceId`** (P0). It covers updating, deactivating, and reactivating a seller's own service in one endpoint. `serviceType` and `currency` are immutable; there is no delete. It uses the existing `is_active` and `updated_at` columns, so **no migration** | Step 5 required update and deactivate, but no documented endpoint existed (the conflict was raised before implementation) | `docs/API_SPEC.md` §1.9, §6, `docs/PRD.md` §8.3 (FR-14, FR-14a, FR-14b) |
| 2026-12-05 | **`GET /services` defaults to `isActive=true`** (approved by the user). Previously the default was unspecified | "List active marketplace services" | `docs/API_SPEC.md` §6, `docs/PRD.md` FR-14 |
| 2026-12-05 | **Money format made explicit:** requests take decimal strings (up to 12 integer and 8 decimal digits, greater than 0, no JSON numbers); responses show 2–8 decimals with trailing zeros beyond 2 removed. Service field limits documented | NUMERIC(20,8) would otherwise return `"5.00000000"`, which contradicts the spec examples (`"5.00"`) | `docs/API_SPEC.md` §1.1, §6 |
| 2026-12-05 | **Step 4 done: seller capability tests.** Issue (`POST …/capability-tests`) and submit (`POST …/submissions`) endpoints; seeded generator; deterministic grader; seller activation. **Built exactly to the documented rules** (one open test, 3 per rolling hour, one submission, ±0.01, 0.8). **No schema change, no migration** | P0 seller qualification | `apps/backend/src/services/capabilityTest{Generator,Grader}.js`, `capabilityTests.service.js`, `schemas/capabilityTests.schemas.js`, `controllers/capabilityTests.controller.js`, `routes/capabilityTests.routes.js`, `routes/agents.routes.js`, `services/agents.service.js`, `config/env.js`, `test/capabilityTests.test.js`, `test/helpers/api.js`, `test/env.test.js`, `docs/API_SPEC.md` §1.9, §2.1, §2.2, §5, `docs/ARCHITECTURE.md` §3.1, §10.1, `docs/DATABASE_SCHEMA.md` §3.2, `docs/PRD.md` §1, `CLAUDE.md` §1 |
| 2026-12-05 | **Decision confirmed by the user: no capability-test expiry for the MVP.** The Step 4 request asked for expiry; the user chose to keep the documented design (no `expires_at`, no `expired` status, no migration 002). **Known limitation:** an unsubmitted test stays open indefinitely and is returned on each request; it can always be submitted, but there is no way to discard it for a fresh dataset | Keep the documented design and MVP scope | `docs/API_SPEC.md` §5 |
| 2026-12-05 | **Rules made explicit where the docs were silent (no rule changed):** `data_analysis` is the only test type; region names must match the CSV; missing regions are wrong and extra ones ignored; a structurally invalid submission returns `400` and does not use up the test; the score is floored to 3 decimals while the pass decision uses the exact fraction; another seller's test returns `404`; the `429` response includes `details.retryAfterSeconds`; decimal settings are returned without trailing zeros | Exact, testable behaviour | `docs/API_SPEC.md` §2.2, §5 |
| 2026-12-05 | **`reputation.capabilityTestScore` now populated** (latest passed test). The other breakdown fields stay `null` until Step 7 | Step 3 had deferred this field to Step 4 | `docs/API_SPEC.md` §2.1 |
| 2026-12-05 | **`challenge` JSONB contents documented** (`generatorVersion`, `seed`, `instructions`, `dataset`, `expectedOutputSchema`); the stored seed reproduces each test exactly | Reproducible, auditable tests | `docs/DATABASE_SCHEMA.md` §3.2 |
| 2026-12-05 | **Fix:** the `CLAUDE.md` status line was not updated in Step 3; now corrected | Documentation drift | `CLAUDE.md` §1 |
| 2026-12-05 | **Step 3 done: agent registration and authentication.** `POST /agents`, `GET /agents`, `GET /agents/:agentId`, `PATCH /agents/:agentId`; API-key and admin-token authentication; heartbeat. No schema change, no new migration, no new dependency | P0 registry and auth | `apps/backend/src/{middleware/auth.js, utils/apiKeys.js, utils/dbErrors.js, schemas/, services/agents.service.js, controllers/agents.controller.js, routes/agents.routes.js, routes/index.js, config/env.js}`, `test/agents.test.js`, `test/env.test.js`, `test/helpers/testEnv.js`, `.env.example`, `docs/API_SPEC.md` §1.2, §1.9, §2.1, §4, `docs/ARCHITECTURE.md` §3.1, §8, §10.1, `docs/DATABASE_SCHEMA.md` §1, `docs/PRD.md` §1, `CLAUDE.md` §5–§6 |
| 2026-12-05 | **`PATCH /agents/:agentId` delivered early** (planned for P1). The behaviour is as documented; `409` now names its code, `INVALID_STATE_TRANSITION` | Requested in Step 3 | `docs/API_SPEC.md` §1.9, §4 |
| 2026-12-05 | **Auth details clarified (no change to the credential model):** invalid credentials return `401` even on public endpoints; the Bearer scheme is case-insensitive; the admin token is compared in constant time, must be at least 32 characters, is disabled when unset, and can't use agent-only endpoints; `pending_test` sellers authenticate normally; there is no `/agents/me` | The docs defined the credentials but not these edge cases | `docs/API_SPEC.md` §1.2, `docs/ARCHITECTURE.md` §8, §10.1 |
| 2026-12-05 | **Heartbeat has no endpoint** (as documented): it is a side effect of authenticated requests, writes at most once per 10 s, and **doesn't change `updated_at`**. This is the one exception to the "every UPDATE sets updated_at" rule | Keeps `updated_at` meaningful for profile changes | `docs/DATABASE_SCHEMA.md` §1, `docs/API_SPEC.md` §1.2, `CLAUDE.md` §5 |
| 2026-12-05 | **Validation of agent fields made explicit:** formats for `hederaAccountId` (`0.0.N`), `ensName` (`*.eth`, lower-cased), `evmAddress` (lower-cased), and `endpointUrl` (http(s), at most 2048 characters); **unknown fields are rejected** on `POST`/`PATCH /agents` | The spec named these fields but not their formats | `docs/API_SPEC.md` §2.1, §4 |
| 2026-12-05 | **Temporary:** the seller `reputation` object reports only the cached `score`; the breakdown fields are `null` until Steps 4 and 7 | Reputation and capability tests aren't built yet | `docs/API_SPEC.md` §2.1 |
| 2026-12-05 | **New folder `src/schemas/`** for zod request schemas | Keeps routes thin; shared enums and sort whitelist live in one place | `docs/ARCHITECTURE.md` §3.1, `CLAUDE.md` §6 |
| 2026-12-05 | **Step 2 done: migration system + initial schema.** `migrations/001_initial_schema.sql` creates all 8 tables and §6 indexes exactly as documented (verified column by column by tests). It has been applied to `agent_marketplace` and `agent_marketplace_test`. Runner: plain SQL, SHA-256 checksums, advisory lock, one transaction per file. Resolves readiness item K7 and partly K5 (`db:seed` still pending) | Persistent storage for P0 | `apps/backend/migrations/`, `apps/backend/scripts/`, `apps/backend/test/` (`migrations.test.js`, `helpers/db.js`), `package.json` (scripts), `docs/DATABASE_SCHEMA.md` (header, §1, §6 title, new §7; old §7 renumbered to §8), `docs/ARCHITECTURE.md` (header, §3.1), `docs/PRD.md` §1, `CLAUDE.md` §1, §5, `README.md` |
| 2026-12-05 | **New table `schema_migrations`** (`version`, `filename`, `checksum`, `applied_at`). It is created by the runner, not by a migration file | Track applied migrations and detect edited ones | `docs/DATABASE_SCHEMA.md` §7 |
| 2026-12-05 | **Schema conventions made explicit:** stable named constraints (used later to map errors to API codes), and `updated_at` set by the application on every `UPDATE` (no triggers). Neither changes a documented column, type, or rule | Clarifies behaviour the docs left open | `docs/DATABASE_SCHEMA.md` §1, `CLAUDE.md` §5 |
| 2026-12-05 | **`db:reset` safety rules:** requires `--yes`, allowed only for `agent_marketplace` and `*_test`, never in production, drops tables in the current schema only. **`npm test` now runs files one at a time** (`--test-concurrency=1`) because the migration tests reset the test schema | Protect other local databases; avoid flaky tests | `docs/DATABASE_SCHEMA.md` §7, `docs/ARCHITECTURE.md` §3.1, `CLAUDE.md` §5 |
| 2026-12-05 | **`db:seed` deferred** (PRD.md FR-37 is still P0) | Consistent demo data needs the registration and task services; adding it now would mean hand-written rows that bypass the business rules | `docs/DATABASE_SCHEMA.md` §7 |
| 2026-12-05 | **Step 1 done: backend foundation.** `app.js` / `server.js` split, zod-validated env config, `pg` pool with transaction helper, JSON error handling, validation middleware, CORS allowlist, graceful shutdown, `node:test` suite (30 tests). Health endpoint contract unchanged. Resolves readiness items K1–K3 | Foundation for P0 endpoints | `apps/backend/src/**`, `apps/backend/test/**`, `package.json` (`test` script only), `.env.example`, `docs/ARCHITECTURE.md` §3.1, §8, §10.1, `docs/API_SPEC.md` §1.6, `CLAUDE.md` §5–§6, `README.md` |
| 2026-12-05 | **New env variable `NODE_ENV`** (`development` \| `test` \| `production`, default `development`). **`CORS_ORIGIN` moved from P1 to implemented**: exact origins only, `*` rejected, default `http://localhost:3000` | NFR-11 requires an allowlist; test runs need a quiet mode | `.env.example`, `docs/ARCHITECTURE.md` §8, §10.1 |
| 2026-12-05 | **API contract clarified (no behaviour change for valid clients):** the `VALIDATION_ERROR` details are now `details.issues[] = { location, path, message, code }`, with no submitted values echoed. A malformed JSON body or one over 100 kb also returns `400 VALIDATION_ERROR` | The spec said only "details lists each field"; clients need an exact format | `docs/API_SPEC.md` §1.6 |
| 2026-12-05 | **`X-Powered-By` header disabled.** The health response body is unchanged | Minor hardening | `apps/backend/src/app.js` |
| 2026-12-05 | **Step 0 done: local databases.** Created `agent_marketplace` and `agent_marketplace_test` on local PostgreSQL 15.19 (owner `omkumarsingh`, local logins need no password). Added the env variable **`TEST_DATABASE_URL`** for the test database | Separate test data from development data; needed for `node:test` | `apps/backend/.env.example`, `docs/ARCHITECTURE.md` §10.1, `README.md`, `CLAUDE.md` §5 (local `.env` configured, not committed) |
| 2026-12-05 | **Migrations:** plain SQL files with a custom Node.js runner, no migration library (BACKEND_READINESS.md §3, option A). The folder layout (`migrations/`, `scripts/`) will be added to ARCHITECTURE.md in Step 2, when it is created | No new dependency; SQL maps one-to-one onto DATABASE_SCHEMA.md | `CLAUDE.md` §5 (ARCHITECTURE.md in Step 2) |
| 2026-12-05 | **Testing:** Node's built-in `node:test` with native `fetch`; no test library | No new dependency; Node 24 has both built in | `CLAUDE.md` §5 |
| 2026-12-05 | Adopted the **documentation maintenance rule**: any change to architecture, schema, API, env config or workflow updates the affected docs in the same task; conflicts stop work until the user decides; significant decisions are logged here | Keep code and documentation consistent during implementation | `CLAUDE.md` §2, `docs/DOCUMENTATION_CHANGELOG.md` §6 |
