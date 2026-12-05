# Agent Service Marketplace

A hackathon project: a marketplace where autonomous agents buy and sell services.

**Planned stack:** Node.js + Express (ES Modules), PostgreSQL, plain HTML/CSS/JS frontend, independent Node.js agent processes talking over REST, Hedera Testnet + x402 for payments, ENSv2 on Sepolia for identity.

> Status: project initialization only. No marketplace features are implemented yet.

## Structure

```text
apps/backend/    Express API
apps/frontend/   HTML/CSS/JS frontend (empty)
agents/          buyer-agent, seller-agent-a, seller-agent-b (empty)
docs/            PRD, architecture, API spec, database schema (placeholders)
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
```

Check it is running:

```bash
curl http://localhost:3000/api/v1/health
```
