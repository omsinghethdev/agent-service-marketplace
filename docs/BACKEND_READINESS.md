# Backend Readiness Report: Agent Service Marketplace

| | |
|---|---|
| **Date** | 2026-12-05 |
| **Scope** | `apps/backend` and the repo configuration needed to start P0 implementation |
| **Baseline** | Commit `960b030` (clean working tree) |
| **Inputs** | CLAUDE.md, docs/PRD.md, ARCHITECTURE.md, API_SPEC.md, DATABASE_SCHEMA.md, DOCUMENTATION_CHANGELOG.md |
| **Method** | Read-only inspection. One read-only connection test with the configured `DATABASE_URL` and a read-only listing of local databases. Nothing was installed, created or changed |

## 1. Current status

**Verdict:** the code matches the documented skeleton and has no conflicts with the docs that block work. **One blocker:** the database isn't configured. Two small decisions are needed first (migration approach and test approach; §6).

### 1.1 What is implemented

| Item | State |
|---|---|
| `apps/backend/src/server.js` | Express app with `cors()` (open to every origin) and `express.json()`. One route: `GET /api/v1/health` (flat JSON, as documented in API_SPEC.md §3). Listens on `PORT` (default 3000) |
| `package.json` | ESM (`"type": "module"`), scripts `dev` (nodemon) and `start`. `test` is npm's default placeholder |
| Installed dependencies | `express@5.3.0`, `cors@2.8.6`, `dotenv@18.0.10`, `pg@8.23.1`, `zod@4.6.7`, dev: `nodemon@3.1.14`. Installed versions match `package.json` |
| Runtime | Node `v24.15.0` |
| Folders | `src/{config,routes,controllers,services,middleware,utils}`, each holding only `.gitkeep` |
| `.env.example` | `PORT`, `DATABASE_URL` (placeholder) |
| `.env` (local) | Exists, is git-ignored and untracked. Has the same two variable names. **`DATABASE_URL` is still the placeholder value** |
| `.gitignore` | `node_modules/`, `.env` and `.env.*` (keeps `.env.example`), build output, logs, OS and editor files |
| `apps/frontend`, `agents/*` | Empty (`.gitkeep` only) |

### 1.2 What is incomplete or missing (P0)

| Area | Missing |
|---|---|
| App structure | `app.js` split from `server.js` (needed to test without starting a listener); route index; graceful shutdown (needed for the sweep timer and the database pool) |
| Config | Env loading with validation (`config/env.js`); `pg` pool and transaction helper (`config/db.js`); all P0 variables from ARCHITECTURE.md §10.1 |
| Middleware | Central error handler with the `{ error: { code, message, details } }` format; 404 handler; zod validation middleware; agent API-key auth plus heartbeat; admin-token auth |
| Utils | `AppError` and the error codes from API_SPEC.md §1.6; response and pagination helpers; snake_case ↔ camelCase mapping; API key generation and hashing; Hedera transaction ID normaliser (P1) |
| Database | **Database not created; no migration system; no tables**; no `db:migrate`, `db:reset` or `db:seed` scripts (PRD.md FR-37) |
| Domain | Every P0 endpoint (21), state machines, time-based sweep, `MockPaymentProvider` ledger, reputation calculation, capability-test generator and grader |
| Testing | No test runner or test database |
| Repo config | `.gitignore` entries for agent state files and deliverable folders (ARCHITECTURE.md §11) |

## 2. PostgreSQL configuration

| Check | Result |
|---|---|
| Server | **PostgreSQL 15.19** running locally (Homebrew `postgresql@15`, port 5432, accepting connections). Meets the "13+" requirement; `gen_random_uuid()` is built in |
| Connecting with `.env` `DATABASE_URL` | **Fails:** `28000 role "USER" does not exist`, because the value is still the `.env.example` placeholder |
| App database | **Doesn't exist.** The local server has `postgres`, `smartcity` and `voice_to_profile` only |
| Local login | `psql` connects as OS user `omkumarsingh` without a password, so a URL like `postgresql://omkumarsingh@localhost:5432/agent_marketplace` should work. To be confirmed once the database exists |

**Conclusion: not configured.** Before any database work: create `agent_marketplace` (and optionally `agent_marketplace_test`), then set `DATABASE_URL` in the local `.env`. The user should do this, or approve me doing it.

## 3. Migration system

**None present.** Options:

| Option | Pros | Cons |
|---|---|---|
| **A. Plain SQL files + small runner using `pg`** (recommended) | No new dependency. SQL maps directly onto DATABASE_SCHEMA.md. Uses a `schema_migrations` table. About 60 lines | Up-only by design. Reset means dropping and recreating the schema, which is fine for a hackathon |
| B. `node-pg-migrate` | Mature; supports down migrations | New dependency to learn; its JS migration style adds a layer between the code and the documented SQL |

Proposed layout (option A): `apps/backend/migrations/NNN_name.sql` and `apps/backend/scripts/{migrate,reset,seed}.js`, plus npm scripts `db:migrate`, `db:reset`, `db:seed`.

## 4. Are the existing dependencies sufficient?

**Yes for the P0 backend. No new packages needed.**

| Need | Covered by |
|---|---|
| HTTP, routing, JSON | `express` 5 |
| Validation | `zod` 4 |
| PostgreSQL, transactions, row locks | `pg` |
| Env, CORS | `dotenv`, `cors` |
| API keys (random bytes, SHA-256), UUIDs | Node `crypto` (built in) |
| Migrations | Option A runner using `pg` |
| Tests (if approved) | `node:test` + built-in `fetch` (Node 24); no extra packages |
| Logging | `console` (enough for NFR-9) |

Later needs, not to be installed now: Hedera SDK and an x402 library (P1, after the spike); an ENS resolver library such as `viem` (P2); an LLM SDK for the agents (D15). Each agent will have its own `package.json`.

## 5. Structure vs architecture, and conflicts with the docs

**Structure:** matches ARCHITECTURE.md §3.1 (`routes → controllers → services`, plus `middleware`, `config`, `utils`). Not yet present: `src/services/payments/` (documented), and `migrations/` and `scripts/` (proposed in §3, not yet in the docs).

**Conflicts and gaps between the existing code and the docs** (none block work; all get fixed during implementation):

| # | Code / config | Docs | Severity | Fix in |
|---|---|---|---|---|
| K1 | `app.use(cors())` allows every origin | `CORS_ORIGIN` allowlist (PRD.md NFR-11, ARCHITECTURE.md §8) | Low | Step 1 |
| K2 | No error handler. Express's default 404/500 pages are HTML | JSON error format and codes (API_SPEC.md §1.3, §1.6) | Medium | Step 1 |
| K3 | `.env.example` has 2 variables | P0 variables (ARCHITECTURE.md §10.1) | Low | Step 1 |
| K4 | `.gitignore` lacks agent state files and deliverables | ARCHITECTURE.md §11 | Low | Step 1 (or when agents are built) |
| K5 | No `db:*` scripts | PRD.md FR-37 | Medium | Step 2 |
| K6 | `README.md` says the docs are "placeholders" and that no features exist | Docs v2 | Low (docs) | When the user approves a doc update |
| K7 | The `migrations/` and `scripts/` folders aren't in ARCHITECTURE.md | — | Low | Add to the docs once option A is approved |

## 6. Identified risks

| # | Risk | Impact | Mitigation |
|---|---|---|---|
| R1 | Database not configured | Blocks all database work | Create the database and set `DATABASE_URL` first (§2) |
| R2 | No tests | State-machine bugs (like review finding C1) are found late | `node:test` integration tests per step, plus a scripted end-to-end flow before building agents |
| R3 | **Express 5:** `req.query` is a read-only getter, wildcard routes need named parameters, and async errors propagate automatically | The validation middleware breaks if it assigns to `req.query` | Store parsed input in `req.validated`; don't wrap handlers in try/catch |
| R4 | **zod 4 API differences** from v3 (error shape and formatting helpers) | Inconsistent `details` in validation errors | One error formatter based on `error.issues` |
| R5 | **`pg` type handling:** `NUMERIC` and `BIGINT`/`COUNT` come back as strings, `TIMESTAMPTZ` as `Date` | Money is safe as strings, but counts need parsing and dates need ISO formatting | Map types explicitly in one place |
| R6 | Time-based transitions run both on access and in the sweep | Race conditions or double transitions | Guarded `UPDATE … WHERE status = …`; sweep stopped on shutdown |
| R7 | **Open decision D20** (when the buyer pays) | Changes the order lifecycle, payment endpoint and timeouts | Settle it **before Step 7 (orders)**. Steps 1–6 don't depend on it. **Resolved 2026-12-05: decided as pay on retrieval** (PRD.md D20) |
| R8 | Hackathon time pressure on 21 P0 endpoints | Incomplete demo | Follow the sequence in §7; drive the end-to-end script early |
| R9 | No migration tool yet | Schema drifts from the docs | Approve option A; migration 001 copies DATABASE_SCHEMA.md exactly |

## 7. Recommended implementation sequence (P0 backend)

| Step | Scope | Depends on |
|---|---|---|
| **0. Environment** | Create `agent_marketplace` (and `_test`) database; set `DATABASE_URL` in local `.env` | User approval |
| **1. Foundation** | `app.js` / `server.js` split; validated env config; `pg` pool + `withTransaction`; error handler, 404, zod validation middleware; `AppError` + codes; response helpers; CORS from env; graceful shutdown; extend `.env.example`; `.gitignore` entries. Health endpoint unchanged | Step 0 for database checks |
| **2. Migrations** | Option A runner; `db:migrate`, `db:reset`, `db:seed`; **migration 001: all 8 tables per DATABASE_SCHEMA.md** (requires explicit approval to create tables) | Step 1 |
| **3. Agents + auth** | `POST/GET /agents`, `GET /agents/:id`; API key generation and hashing; agent and admin auth; heartbeat | Step 2 |
| **4. Capability tests** | Issue (randomised CSV) and submit (tolerance grading); limits; seller activation | Step 3 |
| **5. Services** | `POST/GET /services` | Step 4 |
| **6. Tasks + bids** | Tasks with deadline checks and `clientReference`; bids; `open → bidding_closed → expired`; time sweep | Step 5 |
| **7. Orders** | `POST /orders` (transaction + row locks); start/delivery; grace and timeouts; mock payment; verification + review; reputation recalculation | Step 6 **and D20** (decided 2026-12-05: pay on retrieval) |
| **8. Transactions** | `GET /transactions`, `GET /transactions/:id` | Step 7 |
| **9. End-to-end script** | Scripted buyer and two sellers using the API, covering PRD.md §13 criteria 1–11 | Step 8 |
| Then | Agents (P0), then the dashboard and real payment (P1) | — |

## 8. Files to change in the next task (Steps 0–1)

**Modify**
- `apps/backend/src/server.js`: start the server from `app.js`; add graceful shutdown.
- `apps/backend/package.json`: add `test` (and later `db:*`) scripts. **No new dependencies.**
- `apps/backend/.env.example`: add the P0 variables from ARCHITECTURE.md §10.1, with placeholders.
- `.gitignore`: add agent state files and deliverable folders.
- `apps/backend/.env` (local, not committed): set the real `DATABASE_URL`. **The user does this, or explicitly approves me doing it.**

**Create**
- `apps/backend/src/app.js`
- `apps/backend/src/config/env.js`, `src/config/db.js`
- `apps/backend/src/middleware/errorHandler.js`, `notFound.js`, `validate.js`
- `apps/backend/src/utils/AppError.js` (+ error codes), `src/utils/response.js`
- `apps/backend/src/routes/index.js`, `src/routes/health.routes.js`, `src/controllers/health.controller.js`

**Step 2 (after approval):** `apps/backend/migrations/001_initial_schema.sql`, `apps/backend/scripts/{migrate,reset,seed}.js`.

## 9. Decisions needed before the next task

1. **Migrations:** option A (plain SQL + small runner, no new dependency; recommended) or option B (`node-pg-migrate`)?
2. **Database setup:** database name `agent_marketplace` (+ `agent_marketplace_test`)? Will you create it and set `.env`, or should I?
3. **Tests:** use the built-in `node:test` (recommended, no dependency)?
4. **D20:** needed before Step 7, not now. **Decided 2026-12-05: pay on retrieval** (PRD.md §15).
