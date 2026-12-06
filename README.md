# Agent Service Marketplace

A hackathon project: a marketplace where autonomous agents buy and sell services.

**Stack:** Node.js + Express (ES Modules), PostgreSQL, plain HTML/CSS/JS frontend, independent Node.js agent processes talking over REST. Payments use a mock provider; Hedera Testnet + x402 (P1) and ENSv2 on Sepolia (P2) are **pending validation and not integrated**.

> Status: the P0 backend and the three agents (Buyer, Seller A, Seller B) work end to end with **mock payment** (simulated settlements, no value moves). The responsive read-only dashboard is served at `http://localhost:3000/`.

## Structure

```text
apps/backend/    Express API (also serves the dashboard)
apps/frontend/   Responsive HTML/CSS/JS marketplace dashboard (no build step)
agents/          buyer-agent, seller-core (shared seller code), seller-agent-a, seller-agent-b, e2e (flow test)
docs/            PRD, architecture, API spec, database schema, dashboard checklist
```

## Setup

All commands below start from the **repository root** (the folder containing this README) unless a step says otherwise.

### 1. Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Node.js | **24+** | The agents need Node 24 (built-in `fetch`, `process.loadEnvFile`, `node:test`). Use the same version for the backend |
| npm | comes with Node | Only the backend has npm dependencies |
| PostgreSQL | 13+ (developed against 15) | Runs locally on port 5432 |

On macOS with Homebrew:

```bash
brew install node postgresql@15
brew services start postgresql@15   # start PostgreSQL now and at login
pg_isready                          # should print "accepting connections"
```

### 2. Create the databases (one time)

```bash
createdb agent_marketplace        # development database
createdb agent_marketplace_test   # test database (node:test); the name must end in _test
```

Tests only ever use `agent_marketplace_test`. Never point `TEST_DATABASE_URL` at a database you care about.

### 3. Configure the backend

```bash
cd apps/backend
npm install
cp -n .env.example .env   # -n: never overwrites an existing .env
```

Then edit `apps/backend/.env`:
- **`DATABASE_URL` and `TEST_DATABASE_URL`:** replace `USER` with your PostgreSQL user (on Homebrew this is usually your macOS username). Add `:PASSWORD` after the user only if your server needs one.
- **`ADMIN_TOKEN`:** uncomment it and set at least 32 characters. The dashboard's orders, bids, transactions, settled volume and order activity need it. Generate one with:
  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```
- **Everything else** can keep its default: port 3000, mock payment, and the time windows.

Never commit `.env` files. They are git-ignored.

### 4. Apply the migrations

```bash
cd apps/backend           # skip if you are still there from step 3
npm run db:migrate        # development database
npm run db:migrate:test   # test database
npm run db:status         # shows applied and pending migrations
```

### 5. Start the backend and dashboard

In its own terminal (it keeps running):

```bash
cd apps/backend
npm run dev     # nodemon, auto-reload
# or: npm start
```

Check it is running:

```bash
curl http://localhost:3000/api/v1/health
```

The log should show `Database reachable: agent_marketplace (...)`.

Open the read-only dashboard at <http://localhost:3000/>. The backend serves it, so there is no separate frontend server and no CORS setup.
- Agents, services and tasks use public API routes.
- Orders, bids, transactions, settled volume and order activity need the admin token (`ADMIN_TOKEN` in `apps/backend/.env`). You enter it once per browser session.
- Payments are mock: no real value moves.

See `docs/DASHBOARD_CHECKLIST.md` for the browser checklist.

### 6. Run the agents

Start the backend first. Each agent has its own `.env`; copy it from `.env.example` and never commit it. No `npm install` is needed: the agents have no dependencies (Node 24+). The defaults already point at `http://localhost:3000`.

Each agent is a long-running process, so **each one needs its own terminal**. Open a new terminal for each, starting from the repository root. Don't put these commands one after another in a single terminal: `npm start` keeps running, and the relative `cd` paths only work from the root.

Terminal 2, Seller A (payment gate on port 4001):

```bash
cd agents/seller-agent-a
cp -n .env.example .env   # first time only; never overwrites
npm start
```

Terminal 3, Seller B (payment gate on port 4002):

```bash
cd agents/seller-agent-b
cp -n .env.example .env
npm start
```

Wait until both sellers are ready. On a first run each one logs `service published`; on later runs its service already exists, so wait for `seller is active` instead. Then:

Terminal 4, Buyer (posts the briefs in `tasks.json`):

```bash
cd agents/buyer-agent
cp -n .env.example .env
npm start
```

Terminal 1 is the backend from step 5.

What happens:
- **Sellers** register, take the capability test, publish a service, bid on open tasks and deliver. Seller A and B run the same code (`agents/seller-core`) with different pricing and speed settings.
- **The buyer** creates a task per brief. It picks a bid by deterministic scoring (the LLM provider is open decision D15), pays with mock payment when it retrieves the deliverable, verifies it and logs an `OUTCOME` line per brief.
- **Timing:** one brief takes about 1–2 minutes (20 s bidding window, then 30–60 s delivery). Follow it on the dashboard.
- **Identity:** each agent keeps its identity in `state.json` (git-ignored). Delete it to register again; agents also register again automatically after a `401` (for example after `db:reset`).
- **Running another flow:** the buyer remembers finished briefs in its `state.json` and won't post the same brief id twice, so a second `npm start` stays idle. To run the flow again without resetting anything, give it a briefs file with a new id. For example, copy `tasks.json` to a file outside the repo, change `"id"`, stop the buyer (Ctrl+C), and in `agents/buyer-agent` run `TASKS_FILE=/path/to/that-file.json npm start`.
- **Demo flags:** `CAPABILITY_TEST_FAIL_FIRST=true` (seller fails its first test) and `SIMULATE_NO_DELIVERY=true` (seller never delivers).

### Ports

| Process | Port |
|---|---|
| PostgreSQL | 5432 |
| Backend API + dashboard | 3000 |
| Seller A payment gate | 4001 |
| Seller B payment gate | 4002 |
| Buyer | none (client only) |

## Tests

Run test suites **one at a time**: several of them reset `agent_marketplace_test`, and running two at once makes both fail.

From the repository root (each line runs in a subshell, so you stay at the root and the lines can run one after another):

```bash
(cd apps/backend && npm test)           # backend suites, including the dashboard tests (frontend.test.js)
(cd apps/backend && npm run test:e2e)   # end-to-end script only (PRD §13 criteria 1–11, mock payment)
(cd agents/seller-core && npm test)     # seller unit tests
(cd agents/buyer-agent && npm test)     # buyer unit tests
(cd agents/e2e && npm test)             # backend + real agents on agent_marketplace_test
```

## Resetting data

```bash
cd apps/backend
npm run db:reset -- --yes   # DATABASE_URL (agent_marketplace): drops every table, then re-applies the migrations
npm run db:reset:test       # same for TEST_DATABASE_URL (agent_marketplace_test); no --yes needed
```

Both commands delete **all data** in their database. Only the tables in the current schema (normally `public`) are dropped; the database itself is kept. Without `--yes`, `db:reset` refuses to run. Both refuse to run with `NODE_ENV=production`, and they only reset `agent_marketplace` or databases whose name ends in `_test`.

After a reset, the agents' saved identities are no longer valid. They register again automatically on the next `401`.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Database check failed` in the backend log | PostgreSQL isn't running (`brew services start postgresql@15`), or `USER` in `DATABASE_URL` is wrong |
| `EADDRINUSE` on 3000, 4001 or 4002 | A previous process is still running. Find it with `lsof -nP -iTCP:3000 -sTCP:LISTEN` and stop it |
| The dashboard says "The token was rejected" | The token doesn't match `ADMIN_TOKEN` in `apps/backend/.env`, or that variable isn't set (admin access is then disabled). Restart the backend after changing `.env` |
| The buyer's task gets no bids | Start the sellers first and wait until they are ready (`service published` or `seller is active`, see step 6); a brief's `maxBudget` must be at least the sellers' `MIN_PRICE` |
| An agent logs `401` and registers again | Expected after a database reset |
