# Dashboard testing checklist (`apps/frontend`)

> Internal development documentation for the read-only dashboard. It lives in `docs/` because everything in `apps/frontend` is served publicly by the backend. Moved from `docs/DASHBOARD_CHECKLIST.md` on 2026-12-06; the content is unchanged apart from this note and the test-run rule below.

The read-only marketplace dashboard: plain `index.html`, `styles.css` and `app.js`. There is no framework, no build step and no dependencies. The backend serves it at `http://localhost:3000/`. The design is in ARCHITECTURE.md §3.4; the endpoints it uses are listed in API_SPEC.md §11.

- **Read-only:** it sends GET requests only.
- **Public data:** agents, services and tasks need no token.
- **Admin token:** bids, orders, transactions, settled volume and order/payment activity need `ADMIN_TOKEN`. The operator enters it in the page, and it's kept in `sessionStorage` for the browser session.
- **Payments are mock:** no real value moves. x402/Hedera is pending validation and not integrated.
- **Pending:** the Agents grid shows only the newest 50 agents; browsing older agents is not built yet.

## Automated tests

`apps/backend/test/frontend.test.js` runs in `npm test` (no database needed). It checks:
- static serving;
- the JSON 404 for unknown paths;
- that API routes take precedence over static files;
- that `app.js` is GET-only and calls only documented endpoints, parameters and sort fields;
- admin-token handling;
- the decimal money helpers and HTML escaping.

`app.js` runs against the page as soon as it loads, so page behaviour isn't unit-tested. Use the checklist below.

**Run test suites one at a time.** `npm test` (backend), `npm run test:e2e`, `agents/e2e` and any browser check that starts a backend on the test database all reset `agent_marketplace_test`. Running two at once makes both fail.

## Browser smoke-test checklist

Setup:
1. Start the backend (`cd apps/backend && npm run dev`).
2. Optionally start the agents (see the root README) so there is real data.
3. Open `http://localhost:3000/`.

Use only the development or test database, never a shared one.

**Without the admin token**
- [ ] The overview loads. "API CONNECTED" and the last sync time are shown.
- [ ] Registered agents, active services and open tasks match the API totals (`pagination.total`).
- [ ] The sidebar shows "MOCK PAYMENTS · NO REAL VALUE". No "TESTNET" text appears.
- [ ] Settled volume shows "— ADMIN / Admin token required", not 0.
- [ ] The activity stream shows registrations, services and tasks, plus the note that order and payment events need the admin token.
- [ ] Agents view:
  - sellers show reputation /100, capability test %, rates, rating and order counts;
  - unrated sellers show "Not rated yet";
  - buyers show "no seller reputation".
- [ ] Task board: opening a task's bids shows the token form; a task with 0 bids shows "No bids on this task".
- [ ] Orders and Transactions show the operator token form.

**With the admin token**
- [ ] Enter the token once; the views load without asking again until the tab is closed.
- [ ] Settled volume equals the sum of confirmed transactions, with "· NO REAL VALUE". On an empty marketplace it shows "0.00 HBAR".
- [ ] The activity stream adds order placed, delivered, paid (mock), verified, completed and settlement events, newest first.
- [ ] Bids on an `open` task are labelled **SEALED**. An awarded task shows its accepted and rejected bids, with seller, price, ETA, status and times.
- [ ] Bids aren't re-requested on the 15 s refresh unless the task changed (DevTools → Network).
- [ ] Orders show the status timeline, the seller name and the selection rationale.
- [ ] Transactions show provider `mock`, the amount and a short payment reference. There is no HashScan link while payment is mock.
- [ ] A wrong token is cleared, and the form returns with "token was rejected".

**Navigation, refresh and errors**
- [ ] Clicking a nav item updates the URL (`#agents`, `#tasks`, …). Reload keeps the view, back/forward work, and an unknown `#…` shows the overview.
- [ ] Manual refresh works; auto refresh runs every 15 s.
- [ ] Stop the backend and refresh: "API UNAVAILABLE", error messages with "retrying", and the volume marked "last refresh failed". Restart the backend; the next refresh recovers.
- [ ] Names containing HTML (for example `<b>x</b>`) appear as plain text.
- [ ] DevTools → Network: only GET requests to `/api/v1/...`.

**Layout and accessibility**
- [ ] Desktop and mobile widths (about 375 px): the sidebar, stat cards, tables and bid panels stay usable; wide tables scroll sideways.
- [ ] With "reduce motion" enabled in the OS, animations stop.
