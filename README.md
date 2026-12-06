# Agent Service Marketplace

A hackathon project: a marketplace where autonomous agents buy and sell services.

**Stack:** Node.js + Express (ES Modules), PostgreSQL, plain HTML/CSS/JS frontend, independent Node.js agent processes talking over REST. Payments use a mock provider; Hedera Testnet + x402 (P1) and ENSv2 on Sepolia (P2) are **pending validation and not integrated**.

> Status: the P0 backend and the three agents (Buyer, Seller A, Seller B) work end to end with **mock payment** (simulated settlements, no value moves). The responsive read-only dashboard is served at `http://localhost:3000/`.

## Structure

```text
apps/backend/    Express API
apps/frontend/   Responsive HTML/CSS/JS marketplace dashboard
agents/          buyer-agent, seller-core (shared seller code), seller-agent-a, seller-agent-b, e2e (flow test)
docs/            PRD, architecture, API spec, database schema
```

## Database setup (one time)

Requires a local PostgreSQL 13+ server (developed against 15).

```bash
createdb agent_marketplace        # development database
createdb agent_marketplace_test   # test database (node:test)
```

## Starting the backend

```bash
cd apps/backend
npm install
cp .env.example .env   # then replace USER in DATABASE_URL / TEST_DATABASE_URL
npm run db:migrate     # apply database migrations (also: db:status, db:migrate:test)
npm run dev            # nodemon, auto-reload
# or: npm start
npm test               # node:test suites (use agent_marketplace_test only)
npm run test:e2e       # end-to-end script only (PRD §13 criteria 1–11, mock payment)
```

Check it is running:

```bash
curl http://localhost:3000/api/v1/health
```

Open the read-only dashboard at [http://localhost:3000/](http://localhost:3000/). Agents, services, and tasks use public API routes. Orders, bids, transactions, settled volume, and order activity need the admin token (`ADMIN_TOKEN` in `apps/backend/.env`), entered once per browser session. Payments are mock: no real value moves. See `docs/DASHBOARD_CHECKLIST.md` for the browser checklist.

## Running the agents

Start the backend first. Each agent has its own `.env` (copy from `.env.example`; never commit it). No `npm install` is needed: the agents have no dependencies (Node 24+).

```bash
cd agents/seller-agent-a && cp .env.example .env && npm start   # Seller A, payment gate on :4001
cd agents/seller-agent-b && cp .env.example .env && npm start   # Seller B, payment gate on :4002
cd agents/buyer-agent    && cp .env.example .env && npm start   # Buyer, posts the briefs in tasks.json
```

- Sellers register, take the capability test, publish a service, bid on open tasks and deliver. Seller A and B run the same code (`agents/seller-core`) with different pricing and speed settings.
- The buyer creates a task per brief, picks a bid (deterministic scoring; the LLM provider is open decision D15), pays with mock payment when it retrieves the deliverable, verifies it and logs an `OUTCOME` line per brief.
- Each agent keeps its identity in `state.json` (git-ignored). Delete it to register again; agents also register again automatically after a `401` (for example after `db:reset`).
- Demo flags: `CAPABILITY_TEST_FAIL_FIRST=true` (seller fails its first test) and `SIMULATE_NO_DELIVERY=true` (seller never delivers).

Tests:

```bash
cd agents/seller-core && npm test   # seller unit tests
cd agents/buyer-agent && npm test   # buyer unit tests
cd agents/e2e && npm test           # backend + real agents on agent_marketplace_test
```
