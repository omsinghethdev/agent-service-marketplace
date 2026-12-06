# Frontend Issue Verification Report

**Branch:** `aman-patel` (commit `8e581ae`), clean working tree.
**Scope:** re-inspection of the dashboard in `apps/frontend` against the earlier frontend review, `docs/PRD.md`, `docs/API_SPEC.md` and `docs/ARCHITECTURE.md`.
**Changes made during this check:** none. No branch switch, merge, push, backend change or dependency install. (Later prompts resolved most issues; see §9.)

---

## 1. Verified issues

| # | Issue | Exact location | Status |
|---|---|---|---|
| 1 | Bids per task not shown | `app.js` never requests bids; `loadTasks()` (lines 108–129) shows only `bidCount` | Confirmed |
| 2 | Order timestamps per status and `selectionRationale` missing | `loadAdminData()` (lines 139–147) shows only `updatedAt`. Line 142 reads `order.seller?.name`, which the API doesn't return, so the seller column always shows a short ID | Confirmed |
| 3 | Reputation breakdown incomplete | `renderAgents()` (lines 60–64) reads only `score` and `capabilityTestScore` | Confirmed |
| 4 | Dead widgets | "Settled volume" (`index.html:122`, `#stat-volume`, `#volume-summary`) and "Activity stream" (`index.html:132`, `#activity-list`) are never updated by `app.js` | Confirmed |
| 5 | Counts capped at 50 | `loadList()` (lines 28–31) throws away `pagination`; the counts at lines 53, 72, 121–122 and 191–192 use loaded rows only | Confirmed |
| 6 | Mixed score scales | Lines 61–64 show the capability-test score (0–1) as "/ 1" next to reputation "/ 100" | Confirmed |
| 7 | Misleading or outdated text | `index.html:29` "LOCAL NETWORK · TESTNET"; `app.js:91`, `124`, `127`, `165` "planned / not implemented / not available" messages | Confirmed |
| 8 | Docs not updated | PRD §1 still says "Read-only dashboard: Planned, P1"; no changelog entry; ARCHITECTURE §3.4 status unchanged; README lost two unrelated lines (the `curl` health check and part of a database comment) | Confirmed |
| 9 | No tests for the dashboard or the static-file serving | No test files changed on the branch | Confirmed |
| 10 | Some IDs not escaped | `app.js:140`, `141`, `150`, `151`, and the `shortId(tx.paymentReference)` fallback at `155`. These are server-generated values, so the risk is low | Confirmed |
| 11 | No URL routing; refresh returns to Overview | No `location.hash` handling in `app.js` | Confirmed (nice to have) |

---

## 2. Already fixed or not reproducible

| Item | Result |
|---|---|
| `ADMIN_TOKEN` not set locally | **Fixed** (set in `apps/backend/.env`, local only, git-ignored) |
| API paths, sort options, fields read | Not a problem: valid against API_SPEC; live check against the test database 17/17 |
| Backend broken by the static-file change in `apps/backend/src/app.js` | Not reproducible: backend tests 251/251 on this branch; unknown paths still return the JSON 404 |
| Missing frontend dependencies or build step | Not applicable: plain HTML/CSS/JS, nothing to install |

---

## 3. Files affected

| File | Issues |
|---|---|
| `apps/frontend/app.js` | 1, 2, 3, 4, 5, 6, 7, 10, 11 |
| `apps/frontend/index.html` | 4, 7 |
| `apps/frontend/styles.css` | Only for styling new UI (bids, timestamps, reputation breakdown) |
| `docs/ARCHITECTURE.md` §3.4, `docs/PRD.md` §1, `docs/DOCUMENTATION_CHANGELOG.md`, `README.md`, `CLAUDE.md` | 8 |
| New backend test file (test code only, **no backend source change**) | 9 |

---

## 4. Classification

### A. Frontend-only (uses data the page already loads)
- **#2 Order timestamps and rationale:** already in the `/orders` list response (`startedAt`, `deliveredAt`, `deliveredLate`, `paidAt`, `completedAt`, `failureReason`, `selectionRationale`, …). The seller name comes from a lookup by `sellerId` in the agents list.
- **#3 Reputation breakdown:** already in `agent.reputation` (`score`, `completionRate`, `onTimeRate`, `averageRating`, `completedOrders`, `verificationFailedOrders`, `failedOrders`, `ratingsCount`, `capabilityTestScore`).
- **#6 Score scales:** reputation shown as /100 and the capability-test score shown separately; never mixed.
- **#5 Counts:** use `pagination.total` from the same requests. Open tasks: `GET /tasks?status=open&limit=1` and read its total (documented parameters only).
- **#7 Text fixes:** remove or relabel "TESTNET" (for example "MOCK PAYMENTS"); replace the "planned / not available" messages with real error messages.
- **#10 Escaping:** escape every value written into the page.
- **#11 Routing:** keep the current view in the URL hash, so refresh and back navigation work.

### B. Needs new calls to existing, documented endpoints
No new endpoints or response fields.
- **#1 Bids per task:** `GET /tasks/:taskId/bids` with the admin token. The admin sees all bids, including on open tasks, so the UI should label them as sealed to agents. Without a token, show the same token prompt as Orders.
- **#4 Settled volume:** sum the `confirmed` transactions from `GET /transactions` (admin), using decimal-string arithmetic, not floats (money rule). Without a token, show "admin only" instead of a number.
- **#4 Activity stream:** built from data already loaded (task and agent timestamps), plus orders and transactions when the admin token is present.

### C. Documentation and testing
- **#8 Docs:**
  - mark ARCHITECTURE §3.4 implemented;
  - update the PRD §1 dashboard row;
  - add a changelog entry for serving the frontend from the backend (D13 stays "Proposed"; only its current default is implemented);
  - restore the two README lines;
  - correct the dashboard wording in CLAUDE.md.
- **#9 Tests:**
  - A backend test that `/`, `/app.js` and `/styles.css` are served and unknown paths still return the JSON 404. This adds a test file only; approval needed before adding it.
  - `app.js` can't be unit-tested as written: it touches the page as soon as it loads, and there's no test framework.
  - Practical coverage: an HTTP smoke test plus a manual browser checklist.

---

## 5. Mock data and local state

- **No mock data.** Every view has a real, documented endpoint, and fake data on an observer dashboard would conflict with CLAUDE.md §8 (never present simulated data as real).
- **Local state only:**
  - admin token in `sessionStorage` (as now);
  - current view in the URL hash;
  - which task's bids are expanded;
  - agent filter and service search (as now).
- **Empty, no-token and error states** take the place of mock data. Each view already has them; they only need correct wording.

---

## 6. Must not break

- Backend API and its tests (251/251), and the route order in `apps/backend/src/app.js`: API routes, then static files, then the JSON 404, then the error handler.
- The relative API path `/api/v1`, so the page keeps working when served by the backend.
- Admin token behaviour: entered once per session, cleared and re-prompted when rejected, never sent on public calls.
- Read-only behaviour: no write requests.
- Escaping of user-supplied text (names, titles, descriptions).
- The 15-second refresh, the manual refresh button and the reconnect toast.
- Reduced-motion handling and the responsive layout.
- Mock-payment labelling ("NO REAL VALUE", "pending validation").
- The agents and the agent flow test (`agents/e2e`), which don't depend on the frontend.

---

## 7. Recommended order for the next four prompts

1. **Frontend-only fixes (A):** #7, #10, #6, #3, #2, #5, #11. Small, low-risk changes in `app.js` and `index.html`.
2. **New calls to existing endpoints (B):** #1 bids per task, #4 settled volume and activity stream, with consistent admin-token gating.
3. **Docs and tests (C):** #8 docs updates and #9 static-serving test.
4. **Final verification:** backend suite, agent flow test, a live run with the agents, and a manual browser checklist (layout, mobile, admin flow, empty states). Pages can't be rendered in this environment, so the visual check needs to be done in a browser by you.

---

## 8. Pending items recorded after Prompt 1 (2026-12-06)

| # | Item | Status |
|---|---|---|
| 12 | **Agents grid pagination.** The agent count uses `pagination.total` and is correct, but the Agents grid shows only the newest 50 agents (`GET /agents?limit=50&sort=-createdAt`). Older agents can't be browsed yet. A way to navigate them is needed, for example previous/next pages using the documented `limit` and `offset` query parameters (API_SPEC: `GET /agents`, `limit` at most 100). No new endpoint is needed. | Pending, not scheduled in a prompt yet |

---

## 9. Resolution history (Prompts 1–3, 2026-12-06)

Merged from the former `FRONTEND-PROGRESS-HANDOFF.md`. All work is on `aman-patel` (based on `8e581ae`) and **uncommitted**. The design as built is described in `docs/ARCHITECTURE.md` §3.4; the browser checklist is in `docs/DASHBOARD_CHECKLIST.md`.

### 9.1 Issue status

| # | Issue | Resolved in | Status |
|---|---|---|---|
| 1 | Bids per task | Prompt 2 | Fixed |
| 2 | Order timestamps and rationale | Prompt 1 | Fixed |
| 3 | Reputation breakdown | Prompt 1 | Fixed |
| 4 | Dead widgets (settled volume, activity stream) | Prompt 2 | Fixed |
| 5 | Counts capped at 50 | Prompt 1 | Fixed |
| 6 | Mixed score scales | Prompt 1 | Fixed |
| 7 | Misleading text | Prompt 1 | Fixed |
| 8 | Docs not updated | Prompt 3 | Fixed |
| 9 | No tests | Prompt 3 | Fixed (`apps/backend/test/frontend.test.js` + browser checklist) |
| 10 | IDs not escaped | Prompt 1 | Fixed |
| 11 | No URL routing | Prompt 1 | Fixed |
| 12 | Agents grid pagination | none | **Pending** (see §8) |

### 9.2 Implementation notes not covered by ARCHITECTURE §3.4
- **Prompt 1:**
  - The order seller name is looked up from the loaded agents, then with `GET /agents/:agentId` (public) for sellers outside the newest 50, once each.
  - The API status badge used to stay "API CONNECTED" forever after the first success (a pre-existing bug); it now follows the latest refresh.
  - The overview panel id `agents` was renamed to `overview-agents-panel` so it doesn't clash with the `#agents` URL hash.
- **Prompt 2:**
  - Bids are cached per task, keyed on `status|bidCount|updatedAt`; two requests for the same task at once share one call.
  - Settled volume pages oldest first (`sort=createdAt`) so new transactions don't shift offsets.
  - Admin data for volume and activity is loaded only while Overview is open.
  - The bid-panel token form is not re-rendered while the operator is typing in it.
- **Prompt 3:**
  - Restored the two README lines the branch had lost.
  - Corrected the stale ARCHITECTURE header line and the §13 runtime row.
  - The browser checklist lives in `docs/` because `apps/frontend` is served publicly.

### 9.3 Endpoints the dashboard uses (GET only, all documented)

| Endpoint | Token |
|---|---|
| `/agents?limit=50&sort=-createdAt`, `/agents/:agentId` | none |
| `/services?limit=50&sort=-createdAt` | none |
| `/tasks?limit=50&sort=-createdAt`, `/tasks?status=open&limit=1` | none |
| `/tasks/:taskId/bids?limit=100&sort=price` | admin |
| `/orders?limit=50&sort=-createdAt`, `/orders?limit=20&sort=-updatedAt` | admin |
| `/transactions?limit=50&sort=-createdAt` | admin |
| `/transactions?status=confirmed&limit=10&sort=-confirmedAt` | admin |
| `/transactions?status=confirmed&limit=100&offset=…&sort=createdAt` | admin |

The admin token is kept in `sessionStorage` (key `asm-admin-token`) and cleared on `401`/`403`.

### 9.4 Verification results

| Check | Result |
|---|---|
| `node --check apps/frontend/app.js` | OK (after each prompt) |
| Backend suite | 251/251 after Prompts 1 and 2; **263/263** after Prompt 3 (12 new tests in `frontend.test.js`) |
| Prompt 1 headless browser check | 28/28 (also re-run after Prompt 2) |
| Prompt 2 headless browser check | 22/22 |
| Decimal money-sum edge cases | 7/7 (now also in `frontend.test.js`) |
| Requests made by the page during the browser checks | All GET, no writes |

About the browser checks:
- They used headless Brave with a temporary profile, against a backend on `agent_marketplace_test` filled by real agent runs.
- The scripts were in `/tmp/asm-smoke/` and are **not** part of the repo, so treat them as temporary.
- **Lesson learned:** the backend suite, the e2e tests and the browser checks all reset `agent_marketplace_test`. Running two at once made both fail (9 false test failures and a hung run). Run them one at a time (also noted in `docs/DASHBOARD_CHECKLIST.md`).

### 9.5 Remaining limitations
- **#12:** the Agents grid shows only the newest 50 agents.
- **No paging:** tasks, orders and transactions show the latest 50, with a "SHOWING THE LATEST n OF total" note.
- **Settled volume** adds up at most 2,000 confirmed transactions and says "partial" beyond that.
- **Activity stream:**
  - it covers the newest 50 agents, services and tasks, the 20 latest orders and the 10 latest confirmed settlements;
  - it shows no bid submissions, no task status changes (no timestamp exists for them) and no pending or failed transactions.
- **Token form resets:** the token form in Orders and Transactions resets every 15 s (behaviour that was already there).
- **Source-reading tests:** the `app.js` source checks in `frontend.test.js` fail on purpose if helpers are renamed or the API calls are restructured.
- **Visual check:** layout, mobile and reduced motion have not been checked by eye yet (Prompt 4).

### 9.6 Next step
**Prompt 4: final verification:**
1. the backend suite;
2. `npm run test:e2e`;
3. the `agents/e2e` flow test;
4. a live run with the agents;
5. the manual browser checklist in `docs/DASHBOARD_CHECKLIST.md`.

Run each one at a time.

---

**Status (2026-12-06):** Prompts 1–3 done, waiting for approval before Prompt 4. Nothing committed or pushed.
