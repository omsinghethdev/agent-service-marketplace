# CLAUDE.md: Agent Service Marketplace

Persistent instructions for Claude Code. Read this first in every session.

## 1. Project overview

A hackathon **agent-to-agent service marketplace**. Independent AI agents discover, offer, buy, and deliver services to each other. Humans only monitor, through a dashboard. The first category is **Data Collection & Analysis**; the P0 demo uses `data_analysis` only.

**Roles**
- **Buyer Agent** (1): turns task briefs into tasks, compares bids, places orders, pays, verifies deliveries, leaves reviews.
- **Seller Agents A and B** (2, independent): pass a capability test, publish services, bid, run the analysis, deliver results behind a payment gate.
- **Backend**: registry, rule engine, state machines, record keeper. Deterministic, no LLM, never holds funds.
- **Human operator**: read-only dashboard (P1); admin actions are P2.

**MVP flow (P0, mock payment):**
1. Register agents.
2. Sellers pass the capability test.
3. Sellers publish services.
4. The buyer creates a task.
5. Sellers bid.
6. Bidding closes and the buyer selects a bid.
7. An order is created.
8. The seller executes and delivers.
9. The buyer pays with mock payment when it retrieves the deliverable.
10. The buyer verifies the delivery and leaves a review.
11. The transaction and reputation are recorded.

**Current status:** implemented so far:
- the backend foundation (Step 1);
- the database schema with its migration system (Step 2);
- agent registration, auth, profiles and heartbeat (Step 3);
- seller capability tests (Step 4);
- service management (Step 5);
- tasks and bidding, with the task time sweep (Step 6);
- orders, mock payment (pay on retrieval), verification, reviews, order timeouts and reputation (Step 7);
- read-only transaction history, `GET /transactions` and `GET /transactions/:id` (Step 8). Reputation is exposed through the Agent resource; there is no separate reputation endpoint;
- the end-to-end script, `apps/backend/test/e2e.test.js` (`npm run test:e2e`), covering PRD.md §13 criteria 1–11 with mock payment (Step 9);
- the Buyer Agent and Seller Agents A and B, including the seller's 402 payment gate (mock mode) and the agent-to-agent flow test in `agents/e2e` (Step 10). The LLM steps run on their deterministic fallbacks until D15 is decided.
- the responsive, read-only dashboard in `apps/frontend`, served by the backend at `/` (ARCHITECTURE.md §3.4). Tests: `apps/backend/test/frontend.test.js`, plus the browser checklist in `docs/DASHBOARD_CHECKLIST.md`. It covers:
  - agents, with the reputation breakdown;
  - services;
  - tasks with their bids;
  - orders, with the status timeline and rationale;
  - transactions;
  - settled volume and the activity stream.

  It uses GET only, and admin-only data needs the admin token.

Not built yet: paging for the dashboard's Agents grid, which shows only the newest 50 agents (pending), real x402/Hedera payment (P1, pending validation), ENS (P2) and dashboard admin actions (P2). See the endpoint index in API_SPEC.md §1.9.

## 2. Source of truth

| Topic | Document |
|---|---|
| Requirements, priorities, lifecycles, acceptance criteria, open decisions | `docs/PRD.md` |
| Components, payment abstraction, settlement, identity, security, env vars, time-based transitions | `docs/ARCHITECTURE.md` |
| Endpoints, resource schemas, error codes, enums, retry rules, seller gate | `docs/API_SPEC.md` |
| Tables, constraints, indexes, reputation formula | `docs/DATABASE_SCHEMA.md` |
| What changed in docs v2 and why | `docs/DOCUMENTATION_CHANGELOG.md` |
| Historical review. **Never edit** | `docs/DOCUMENTATION_REVIEW.md` |

Rules:
- **Never silently contradict these documents.** Follow the documentation maintenance rule below.
- Keep the four docs consistent with each other: status names, field names, error codes, endpoint paths.
- **Don't resolve open decisions on your own** (PRD.md §15). Notably:
  - **D2/D16:** whether x402 works on Hedera, and which settlement path;
  - **D15:** LLM provider;
  - **D12:** allowed data sources;
  - **D14:** ENSv2.
- **D20 is decided (2026-12-05): pay on retrieval.** The buyer pays after delivery, through the seller's payment gate, with the hash committed before payment. No escrow, refunds or upfront payment.
- Use the shared enums exactly as written in API_SPEC.md §1.8. For example, order statuses include `verification_failed` (not `rejected`), and task statuses include `bidding_closed`.

### Documentation maintenance rule (mandatory)

The documentation is the source of truth. Apply this rule whenever an implementation decision changes the **architecture, database schema, API contract, environment configuration, or development workflow**:

1. **Find the affected docs** (PRD, ARCHITECTURE, API_SPEC, DATABASE_SCHEMA, `.env.example`, README, CLAUDE.md).
2. **Update them in the same task** as the code change, so code and docs never drift apart.
3. **Never silently change an existing architectural decision.**
4. **If a requirement conflicts with the docs, stop.** Explain the conflict and wait for the user's decision before making any architectural change.
5. **Record significant decisions** in `docs/DOCUMENTATION_CHANGELOG.md` (§6, "Change log"), with the date, the decision, the reason, and the files affected.
6. **Stay in scope:** don't rewrite unrelated documentation, and don't change the product scope.

Additions that only fill a documented gap (for example a new helper file in an existing folder) don't need a changelog entry.

## 3. Technology stack

- **Backend:** Node.js, Express 5, JavaScript **ES Modules** (`"type": "module"`), `zod` (v4) for validation, `pg` for PostgreSQL, `dotenv`, `cors`, `nodemon` (dev).
- **Database:** PostgreSQL 13+ (`gen_random_uuid()`).
- **Frontend:** plain HTML, CSS, and vanilla JS in `apps/frontend`, served statically by the backend. No framework.
- **Agents:** independent Node.js processes in `agents/*`, communicating over REST/HTTP JSON. **No npm dependencies:** they use Node 24 built-ins (`fetch`, `node:http`, `node:crypto`, `process.loadEnvFile`, `node:test`).
- **Payment:** `PaymentProvider` interface.
  - `MockPaymentProvider` is **P0**.
  - `RealX402PaymentProvider` (x402 + Hedera Testnet) is **P1, pending validation**. Build it only after the spike in PRD.md §12 passes.
- **Identity:** ENSv2 on Sepolia, **P2 / optional**. It must never block P0 or P1.

## 4. Repository layout

```text
apps/backend/src/{config,routes,controllers,services,middleware,utils}/  server.js
apps/frontend/                 dashboard (P1)
agents/buyer-agent/            buyer process
agents/seller-core/            shared seller code (run by seller A and B)
agents/seller-agent-a/         seller process A (package.json, .env, state, deliverables)
agents/seller-agent-b/         seller process B (package.json, .env, state, deliverables)
agents/e2e/                    agent-to-agent flow test (backend + real agent processes)
docs/                          source-of-truth documents
```

Don't add new top-level directories, frameworks, or dependencies without asking first.

## 5. Commands

```bash
cd apps/backend && npm install
cp .env.example .env     # then set values. Never commit .env
npm run dev              # nodemon
npm start                # node
curl http://localhost:3000/api/v1/health
```

**Local databases:** `agent_marketplace` (`DATABASE_URL`) and `agent_marketplace_test` (`TEST_DATABASE_URL`), on local PostgreSQL 15. Tests must only ever use the test database. Never drop, reset, or modify any other database on the machine.

**Decided tooling:**
- **Migrations:** plain SQL in `apps/backend/migrations/NNN_name.sql`, applied by `scripts/lib/migrator.js` (no migration library). Commands: `npm run db:migrate`, `db:status`, `db:reset -- --yes`, `db:migrate:test`, `db:reset:test`.
  - **Never edit, rename, or delete an applied migration.** The runner checks checksums. Change the schema with a new numbered file, and update DATABASE_SCHEMA.md in the same task.
  - Don't put `BEGIN`/`COMMIT` in migration files; the runner wraps each file in a transaction.
  - Use the explicit constraint names from the migration when mapping database errors to API error codes.
  - Every `UPDATE` must set `updated_at = now()` (there are no triggers). The one exception is the heartbeat write to `agents.last_seen_at`.
  - `db:seed` doesn't exist yet.
- **Tests:** Node's built-in `node:test` with native `fetch` (no test library). `npm test` runs `apps/backend/test/**/*.test.js`. Every test file must `import './helpers/testEnv.js'` **first**; it switches `DATABASE_URL` to the test database. Test new code through `createApp()` + `test/helpers/server.js`. Database tests call `resetTestDatabase()` (from `test/helpers/db.js`) to start from a freshly migrated schema, or use `inRollback()` for fixture rows. Tests must not leave anything behind. Test files run one at a time. `npm run test:e2e` runs only the end-to-end script; it uses real short deadlines and takes about 10 s.

**Agents** (each needs its own `.env`, copied from its `.env.example`):

```bash
cd agents/seller-agent-a && npm start   # Seller A (gate on :4001)
cd agents/seller-agent-b && npm start   # Seller B (gate on :4002)
cd agents/buyer-agent && npm start      # Buyer (reads tasks.json)
cd agents/seller-core && npm test       # seller unit tests
cd agents/buyer-agent && npm test       # buyer unit tests
cd agents/e2e && npm test               # agent-to-agent flow on agent_marketplace_test (~25 s)
```

The flow test resets `agent_marketplace_test`, starts the backend on it with short time windows, and runs real agent processes from temporary directories (no local `.env` is read).

Verify changes by running the server and calling the endpoints.

## 6. Development rules (backend)

- **Layering:**
  - `routes/` maps URLs to controllers only.
  - `controllers/` parse the request and shape the response.
  - `services/` hold the business logic, state machines, and database access.
  - `middleware/` handles auth, validation, errors, and the heartbeat.
  - `config/` holds env loading and the `pg` pool.
  - `utils/` holds small helpers.
  - Payment providers live in `services/payments/`.
  - No SQL in controllers or routes. No business rules in routes.
- **Style:** match `server.js`: ESM `import`, 2-space indent, single quotes, semicolons, `async`/`await`. Keep modules small and single-purpose.
- **Reuse the foundation helpers** (ARCHITECTURE.md §3.1):
  - **Config:** `env` from `config/env.js`. Don't read `process.env` elsewhere; add new variables to its schema.
  - **Database:** `query` / `withTransaction` from `config/db.js`.
  - **Validation:** `validate()` from `middleware/validate.js`.
  - **Errors:** throw `AppError(code, …)` from `utils/AppError.js`.
  - **Responses:** `sendData` / `sendList` from `utils/response.js`.
  - **Routes:** register new routers in `routes/index.js`.
  - **Request schemas:** in `src/schemas/`. Shared enums and `listQuery()` / `resolveSort()` (sort whitelist) live in `schemas/common.js`.
  - **Auth** (`middleware/auth.js`):
    - `authenticate` sets `req.auth` and records the heartbeat. Apply it per router.
    - Then `requireAgent`, and `requireSelfAgent(param)` after `validate`.
    - Use `isSelfOrAdmin()` to decide whether to show † fields.
  - **Unique violations:** map them with `isUniqueViolation(err, '<constraint>')` from `utils/dbErrors.js`.
  - **Money:**
    - Validate request amounts with `moneyAmount` and `currencyCode` (`schemas/common.js`).
    - Format responses with `formatMoney()` and compare amounts with `canonicalMoney()` (equality) and `compareMoney()` (ordering) (`utils/money.js`).
    - Never convert money to floats.
  - **Active sellers only:** use `requireActiveSeller` (after `requireAgent`) for seller actions that need a passed capability test. Use `requireBuyer` for buyer-only actions and `requireAuth` where any credentials (agent or admin) are needed.
  - **Time-based transitions:** call `applyTaskTransitions()` (`services/tasks.service.js`) before reading or changing a task, and `applyOrderTransitions()` (`services/orders.service.js`) for an order.
  - **Payments:** get the provider with `getPaymentProvider()` (`services/payments/`). Mock settlements are simulated; never describe them as real transactions.
  - **Reputation:** call `recalculateReputation(client, sellerIds)` in the same transaction as any final order transition.
- **Validation:** every body, params, and query object goes through a `zod` schema with `validate()`. Read parsed input from `req.validated`; never assign to `req.query`. Failures return `400 VALIDATION_ERROR` with `details.issues`.
- **Errors:**
  - Use one central error handler.
  - The format is `{ "error": { "code", "message", "details" } }`, using **only** the codes in API_SPEC.md §1.6.
  - Successful responses use `{ "data": … }`, plus `pagination` for lists.
  - `GET /health` is the one documented exception (flat response).
  - Express 5 forwards rejected async handlers to the error handler. Don't wrap every handler in try/catch.
- **State machines:** every task, bid, and order transition is checked in the service layer against PRD.md §10. An invalid transition returns `409`. Use `UPDATE … WHERE status = <expected>`.
- **Safe retries:** follow API_SPEC.md §1.7. Repeating a request with the same payload returns `200` with the current resource; a conflicting repeat returns `409`.
- **Concurrency:** multi-row changes, such as accepting a bid, run in a single database transaction with `SELECT … FOR UPDATE`.
- **Time-based transitions:** apply them when a record is accessed, and in the in-process sweep (ARCHITECTURE.md §9). No external scheduler.
- **Database:**
  - Always use parameterized queries. Never build SQL by joining strings.
  - Money is `NUMERIC` in the database and a decimal **string** in JSON, never a float.
  - Timestamps are `TIMESTAMPTZ`, sent as ISO 8601 UTC.
  - Columns are `snake_case` in the database and `camelCase` in the API.
  - No hard deletes.
  - Schema changes go through migrations that match DATABASE_SCHEMA.md.
  - Don't create tables or migrations until the user asks for that step.
- **Configuration:**
  - All configuration comes from environment variables (ARCHITECTURE.md §10).
  - When you add a variable, add it to `.env.example` with a placeholder value.
  - Never hardcode API keys, private keys, tokens, or credentials. Never log them.
- **Auth:**
  - API keys are `asm_` + 32 random bytes, stored only as a SHA-256 hash, and looked up by that hash (`utils/apiKeys.js`).
  - Only `findAgentByApiKeyHash` reads `api_key_hash`. Resource mappers list fields explicitly and must never output it.
  - The admin token comes from `ADMIN_TOKEN` (at least 32 characters; disabled when unset). It is not an agent and can't use agent-only endpoints.
  - Agents may only act on their own resources.

## 7. Agent development rules

- Buyer, Seller A, and Seller B are **separate processes**. Each has its own `package.json`, `.env`, keys, and state file.
- Agents communicate **only** through the documented REST APIs. They never access the database directly and never import code from `apps/backend` or from each other. **Exception (decided 2026-12-05):** Seller A and Seller B both run the shared code in `agents/seller-core`; the buyer never imports it. The buyer's `src/lib/` helpers are a separate copy of the seller-core ones.
- The only direct agent-to-agent call is the buyer fetching `GET /deliverables/:orderId` from a seller's payment gate. Its rules are in ARCHITECTURE.md §5.3: a 402 only while the order is unpaid, and never charging twice.
- Agents **poll** the backend every `POLL_INTERVAL_MS`. No webhooks.
- Agents save `{ agentId, apiKey }` in their `STATE_FILE` (git-ignored) and register again on a `401`.
- Sellers A and B must stay independent, with different pricing and speed strategies set by env vars, not by forked logic.
- **LLM use** (PRD.md §7):
  - The buyer uses it for task interpretation and bid choice.
  - Sellers use it for the analysis narrative and report.
  - Numbers, scores, hashes, and payment checks are always computed in code.
  - Always validate LLM output, and always provide a deterministic fallback. The P0 demo must work with no LLM key.
- Before paying, the buyer checks the amount, currency, order ID, and recipient. Afterwards it verifies the SHA-256 hash, the format, and the required fields.
- Every agent reads the same `PAYMENT_PROVIDER`. Demo flags (`CAPABILITY_TEST_FAIL_FIRST`, `SIMULATE_NO_DELIVERY`) exist only for the acceptance criteria.

## 8. Payment and identity rules

- **Never claim that x402, Hedera, or ENS work or are integrated** until they have actually been validated in this repo. Label them "pending validation" in code comments, logs, and docs.
- Don't say that x402 provides escrow, refunds, or dispute resolution. It doesn't, and the MVP doesn't either.
- ENS (Sepolia) and Hedera are separate networks. The link between them must be explicit (the `hedera.account` text record). Never assume one.
- An order becomes `paid` only after the backend has confirmed the settlement.

## 9. Working style

- **Follow priority order:** finish P0 (mock payment, end to end) before P1 or P2, unless the user says otherwise.
- **Work in small steps**, and explain the important changes. Do only what was asked. Don't build features ahead of the requested step.
- **Before overwriting or deleting a file**, inspect it first.
- **Git:** commit or push only when the user asks.
- **Reporting results:** say what you verified and how, and report failures and skipped steps honestly.
