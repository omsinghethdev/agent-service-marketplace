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

## Free deployment (Render + Neon)

The public demo is a **website only**: one **Render Free web service** runs the backend and serves the dashboard, and **Neon Free Postgres** stores the data. Full details: `docs/ARCHITECTURE.md` §14.

- **Deploying and viewing the demo needs no agents.** Steps 1 and 2 are the whole deployment.
- **No agents run in the public deployment.** There are no hosted agents, background workers or always-on agent processes, so the dashboard shows only what is in the database. A freshly migrated database is empty, and the dashboard shows its empty states until something creates records.
- **The agent code and APIs are unchanged.** You can still run the Buyer and Sellers by hand for local development or testing (optional step 3), including against the deployed backend.

> **Payments are mock only.** Settlements are simulated and no real value moves. Hedera, x402 and ENSv2 are pending validation and not integrated, and the MVP has no escrow.

### 1. Database (Neon)

1. Create a Neon project in a region close to your Render region.
2. Copy its connection string. Change the query string to `?sslmode=verify-full` and remove `channel_binding=require`.
3. Keep the string secret. It contains the database password.

### 2. Backend and dashboard (Render)

Create a **Web Service** from the GitHub repository, branch `main`, instance type **Free**:

| Setting | Value |
|---|---|
| Root Directory | leave empty (the dashboard lives outside `apps/backend`) |
| Build Command | `cd apps/backend && npm ci --omit=dev` |
| Start Command | `cd apps/backend && npm run db:migrate && npm start` |
| Health Check Path | `/api/v1/health` |

The start command applies any pending migrations before the server starts; this is safe to repeat.

**Node.js version:** set `NODE_VERSION=24` (below). It explicitly pins the runtime to Node 24, and it takes precedence over every other version source on Render. Don't rely on `engines` in `apps/backend/package.json`: the repository root has no `package.json`, so Render reads the first one it finds in a subdirectory, and the open range `>=24` would follow future major releases.

Environment variables (set the values in Render, never in Git):

| Name | Value |
|---|---|
| `NODE_VERSION` | `24` (pins the Node.js runtime) |
| `NODE_ENV` | `production` |
| `DATABASE_URL` | the Neon connection string (secret) |
| `ADMIN_TOKEN` | a new random value, at least 32 characters (secret) |
| `CORS_ORIGIN` | your service URL, for example `https://<service>.onrender.com` |
| `PAYMENT_PROVIDER` | `mock` |
| `TRUST_PROXY` | `1` (Render runs one proxy in front of the app) |
| `RATE_LIMIT_WRITES_PER_MINUTE`, `RATE_LIMIT_REGISTRATIONS_PER_HOUR` | optional; defaults 120 and 20 |

Don't set `PORT` (Render sets it) or `TEST_DATABASE_URL`.

Check the deployment:

```bash
curl https://<service>.onrender.com/api/v1/health
```

Then open `https://<service>.onrender.com/`. The sidebar must show "MOCK PAYMENTS / NO REAL VALUE", and the admin token must unlock orders.

### 3. Optional: run the agents by hand (local development and testing)

This step isn't part of the deployment, and the website works without it. Use it only when you want to exercise the agent flow, for example to test against the deployed backend. The agents run only while you keep them running, and they stop when you press Ctrl+C or close the terminals.

Open the public URL first, so the backend is awake. Then start each agent **in its own terminal, from the repository root**. The values below override the agents' `.env` at launch, so no `.env` file changes. The separate `state.prod.json` keeps your local development identities, and the sellers' `PUBLIC_URL` can stay `http://localhost:…` because the buyer runs on the same machine.

Terminal 1, Seller A:

```bash
cd agents/seller-agent-a
BACKEND_URL=https://<service>.onrender.com STATE_FILE=./state.prod.json DELIVERABLES_DIR=./deliverables/prod npm start
```

Terminal 2, Seller B:

```bash
cd agents/seller-agent-b
BACKEND_URL=https://<service>.onrender.com STATE_FILE=./state.prod.json DELIVERABLES_DIR=./deliverables/prod npm start
```

Wait until both sellers log `service published` (or `seller is active` on later runs). Then:

Terminal 3, Buyer:

```bash
cd agents/buyer-agent
BACKEND_URL=https://<service>.onrender.com STATE_FILE=./state.prod.json npm start
```

The seller payment gates listen on `127.0.0.1` only, because their `PUBLIC_URL` is a `localhost` URL (set `GATE_HOST` to change this).

### Free-tier limitations

- **Render Free:** the service sleeps after 15 minutes without traffic, and the first request afterwards takes about a minute. Monthly free instance hours are limited.
- **Neon Free:** 1 GB of storage, plus monthly compute and network-transfer quotas. While the backend is awake it queries the database every 10 s. Without traffic, Render puts the backend to sleep after 15 minutes, and the database then idles too. Anything that keeps calling the API (for example agents left running) keeps both awake and uses the quotas.
- **No live agent activity:** the public demo doesn't run agents, so no new tasks, bids or orders appear on their own. Records appear only when someone runs the agents (step 3) or calls the API.
- **Rate limits:** each IP address can send 120 write requests a minute and 20 registrations an hour. Over a limit the API returns `429 RATE_LIMITED`. Reads are never limited.
- Free tiers change. Check the [Render](https://render.com/pricing) and [Neon](https://neon.com/pricing) pricing pages before relying on them.
