# Documentation Review: Agent Service Marketplace

| | |
|---|---|
| **Project** | Agent Service Marketplace |
| **Review date** | 2026-12-05 |
| **Reviewer role** | Senior Software Architect / Product Reviewer (Claude Code) |
| **Documents reviewed** | [PRD.md](PRD.md), [ARCHITECTURE.md](ARCHITECTURE.md), [API_SPEC.md](API_SPEC.md), [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md) |
| **Review status** | Findings only. **No corrections have been applied.** All changes need approval first. |

> **Disclosure:** the reviewer also wrote the reviewed documents, so the review may be biased toward the original design choices. Every finding was checked against the actual document text.

## Summary verdict

The overall design is sound and the four documents mostly agree with each other. Status names, service types and field names match across the PRD, API spec and database schema. Every functional requirement has an endpoint, and every endpoint is backed by tables. **No integration is described as implemented:** only `GET /api/v1/health` is marked Implemented, and that is accurate.

Blocking concerns:
- one state-machine contradiction that would stop the main flow (C1);
- two unvalidated external dependencies on the critical path (x402 on Hedera, ENSv2 on Sepolia);
- an API surface larger than a hackathon MVP needs.

Section references use the form `PRD.md §7.4`.

---

## 1. Critical issues

### C1. A task expires at the exact moment the buyer is meant to award it
- **References:** PRD.md §7.4 (FR-16), PRD.md §13 (D9), PRD.md §9.2, API_SPEC.md §5 (`GET /tasks`), API_SPEC.md §7 (`POST /orders`)
- **Problem:**
  - The buyer awards *after* `bidding_deadline` (PRD.md FR-16, D9).
  - A task past `bidding_deadline` with no award becomes `expired` (PRD.md §9.2, API_SPEC.md §5).
  - `POST /orders` returns `409` unless the task is `open` (API_SPEC.md §7).
- **Impact:** every award attempt fails, so the core flow cannot complete.
- **Recommendation:** add an award window, either an `award_deadline` column or the bidding deadline plus a grace period, and expire only after it. Alternatively, add a `bidding_closed` task status that `POST /orders` accepts.

### C2. x402 settlement on Hedera Testnet is unvalidated but the whole payment design depends on it
- **References:** PRD.md §13 (D2), ARCHITECTURE.md §5, API_SPEC.md §10, PRD.md §11 (acceptance criteria 8–9)
- **Problem:** order states, transaction records, acceptance criteria and the seller's paid deliverable endpoint all assume x402 works on Hedera Testnet. This has not been confirmed for any x402 version or facilitator.
- **Impact:** if it isn't supported, the payment part of the design has to be redone mid-hackathon.
- **Recommendation:**
  - Run a time-boxed validation spike on day 1.
  - Put payment behind a small interface with a **mock** implementation and a **real** implementation, so the marketplace flow can be built and demoed before the real payment works.

### C3. The architecture diagram and the sequence diagram disagree on who submits the payment to Hedera
- **References:** ARCHITECTURE.md §2 (`Buyer Agent -- sign payment --> Hedera`), ARCHITECTURE.md §4 (`S->>H: verify / settle`), ARCHITECTURE.md §5, API_SPEC.md §7 (`/payment` requires `hederaTransactionId`)
- **Problem:**
  - If a facilitator submits the payment, the account that pays on Hedera may be the facilitator, not the buyer.
  - The backend's planned check against the Hedera Mirror Node (the network's public transaction-lookup API) for "expected payer, payee, amount" could then fail.
  - It isn't defined where the buyer gets `hederaTransactionId`.
- **Recommendation:** decide on one settlement path after the C2 spike. Then document where the transaction ID comes from and which payer account the backend checks.

---

## 2. Major issues

### M1. Only the buyer reports payment
- **References:** API_SPEC.md §7 (`POST /orders/:orderId/payment`), ARCHITECTURE.md §3.2, ARCHITECTURE.md §4
- **Problem:** the seller, who actually receives the money, has no way to report it. If the buyer crashes after paying, the order stays `delivered` forever even though the seller was paid.
- **Recommendation:** let the seller report settlement as well, or let the backend's Mirror Node check move the order to `paid`.

### M2. The paid deliverable endpoint has no rule for who can download or for retries
- **References:** API_SPEC.md §10, ARCHITECTURE.md §3.3, ARCHITECTURE.md §5
- **Problem:**
  - x402 does not tie the payment to a specific buyer, so anyone who learns the URL can pay and download the data.
  - If the buyer's request times out after paying and it retries, it may be charged a second time.
- **Recommendation:**
  - Once an order is paid, serve the deliverable without charging again (keyed by order ID and payment record).
  - Optionally require the payer to be the buyer's registered Hedera account, or require a buyer auth header as well.

### M3. Rules for marking an order `failed` contradict each other
- **References:** PRD.md §7.5 (FR-24), PRD.md §9.4 (transition table), API_SPEC.md §7 ("Delivery after `deliveryDueAt` is accepted but recorded as late")
- **Problem:**
  - The PRD says the backend marks an order `failed` when the delivery deadline passes.
  - The API spec says late delivery is accepted.
  - PRD.md §9.4 only allows `in_progress → failed`, so an order where the seller never starts (`created`) can never fail.
- **Recommendation:** choose one rule. For example: late delivery is allowed until the deadline plus a grace period, after which the order fails from either `created` or `in_progress`. State it the same way in all three documents.

### M4. Sellers can win orders and never deliver without any penalty
- **References:** DATABASE_SCHEMA.md §5, DATABASE_SCHEMA.md §3.8, PRD.md §7.6 (FR-25)
- **Problem:** reputation is calculated only from reviews, and reviews exist only for paid orders. `failed` and abandoned orders don't affect reputation. That conflicts with the trust model, which includes transaction history.
- **Recommendation:** add a completion rate based on all of a seller's orders, `completed / (completed + rejected + failed)`, and include it in the reputation formula.

### M5. There is no way to update an agent after registration
- **References:** API_SPEC.md §3 (`POST /agents`: "`hederaAccountId` is required before a seller can be paid")
- **Problem:**
  - No endpoint exists to add `hederaAccountId` later, or to change `endpointUrl`, `ensName` or `evmAddress`.
  - There is no way to rotate a lost API key.
- **Recommendation:** add `PATCH /api/v1/agents/:agentId`, limited to the agent itself. When identity fields change, reset `identity_verified` to false. Consider a key-rotation endpoint.

### M6. The way API keys are hashed is unspecified, and the usual choice would not work
- **References:** DATABASE_SCHEMA.md §3.1 (`api_key_hash UNIQUE`), ARCHITECTURE.md §8, PRD.md §7.1 (FR-2)
- **Problem:** authenticating with a bearer key means finding the agent by hashing the presented key and looking it up. That only works with a deterministic hash such as SHA-256. Salted password hashes like bcrypt or argon2 can't be looked up this way.
- **Recommendation:** specify SHA-256 of a high-entropy random key. Alternatively, use a `keyId.secret` key format and look up by `keyId`.

### M7. Issuing a capability test is a GET request that creates data, and the test can be gamed
- **References:** API_SPEC.md §3 (`GET` / `POST /agents/:agentId/capability-test`), DATABASE_SCHEMA.md §3.2, PRD.md §13 (D6)
- **Problem:**
  - The GET request creates a `capability_tests` row. GET requests should not create data.
  - A single fixed CSV lets a seller hard-code the answer. Because the score is returned and retries are unlimited, it can keep guessing until it passes.
  - Results are submitted as decimal strings, but the grading rule (exact match or tolerance) is not specified.
- **Recommendation:**
  - Use `POST` to issue a test and `POST .../submissions` to submit an answer.
  - Generate random dataset values for each test.
  - Define a numeric tolerance.
  - Limit retries or add a cooldown.

### M8. Resource objects are never fully defined, so the frontend can't be built from the spec alone
- **References:** API_SPEC.md §4–§8, API_SPEC.md §1 (error format)
- **Problem:**
  - `<task>`, `<service>`, `<bid>` and `<review>` are referenced but their fields are never listed.
  - Only one error `code` is defined (`INVALID_STATE_TRANSITION`).
  - List sort order is not specified.
- **Recommendation:**
  - Add a "Resource schemas" section that defines each object once, aligned with DATABASE_SCHEMA.md.
  - Add a table of error codes.
  - State the default sort, for example `createdAt desc`.

### M9. The ENSv2 dependency is on the critical path
- **References:** PRD.md §13 (D14), PRD.md §11 (acceptance criterion 11), ARCHITECTURE.md §6
- **Problem:** if ENSv2 isn't usable on Sepolia, an acceptance criterion fails and the demo is incomplete.
- **Recommendation:**
  - Look names up through a version-agnostic resolver library rather than ENSv2-specific contracts.
  - Make identity verification a stretch goal (P2) so it can't block the core demo.

### M10. The docs never say what makes the agents "AI"
- **References:** PRD.md §2, PRD.md §7, ARCHITECTURE.md §3.2–§3.3
- **Problem:** the product is described as "AI agents", but every agent behaviour is deterministic. There is no mention of an LLM for analysis or report writing, bidding strategy, or verification.
- **Impact:** affects judging and which dependencies get installed.
- **Recommendation:** add a requirement stating where an LLM is used, at minimum for `report_generation` and summaries, or say explicitly that the agents are rule-based.

### M11. When the backend confirms a payment is not defined
- **References:** ARCHITECTURE.md §5, API_SPEC.md §7 (`/payment`), PRD.md §13 (D11)
- **Problem:**
  - A `pending` transaction is created, but with no background scheduler it isn't stated when the Mirror Node check happens.
  - Mirror Node data lags a few seconds behind the network.
  - The Mirror Node writes transaction IDs as `0.0.x-sss-nnn`, while the documents use `0.0.x@sss.nnn`.
- **Recommendation:** specify a short synchronous retry inside `/payment`, then re-check when the transaction is read, and normalise the transaction ID format.

---

## 3. Minor issues

| # | References | Issue | Recommendation |
|---|---|---|---|
| m1 | ARCHITECTURE.md §9 (A5) vs §3.3 | Claims polling means "agents behind NAT still work", but sellers must expose a public URL for deliverables | Reword the rationale |
| m2 | API_SPEC.md §1, §3 | `502` is used for identity verification but missing from the common status code table | Add it to the table |
| m3 | API_SPEC.md §3 | The capability test example references `/api/v1/capability-tests/:id/dataset`, which is not specified | Specify the endpoint or serve the dataset inline |
| m4 | DATABASE_SCHEMA.md §3.5 | `UNIQUE(task_id, seller_id)` means a seller that withdraws a bid can never bid again | Unique only for non-withdrawn bids (partial index) |
| m5 | DATABASE_SCHEMA.md §3.6, PRD.md §9.4 | Order deadline comes from the task's `delivery_deadline` and ignores the seller's promised delivery time. Sellers can promise to be fast without being held to it, and a late award shortens the delivery window | `delivery_due_at = min(task deadline, accepted_at + bid ETA)` |
| m6 | PRD.md §9.4, API_SPEC.md §1 | `rejected` means different things for bids and orders, which will confuse the dashboard | Rename the order status to `verification_failed` |
| m7 | PRD.md §9.4 | An order stuck in `paid` (buyer never verifies) has no timeout | Mark it `completed` automatically after N minutes |
| m8 | ARCHITECTURE.md §3.4, DATABASE_SCHEMA.md §3.6 | The dashboard's "status timeline" lacks `cancelled_at` and `failed_at` timestamps | Add the columns, or an `order_events` table |
| m9 | PRD.md §11 (AC3) | Asks to show a failing seller, but both demo sellers must pass | Show a deliberately failed first attempt, then a pass |
| m10 | PRD.md §3 | The problem statement doesn't say why a marketplace beats direct agent-to-agent API calls | Add one sentence (discovery, trust, price competition) |
| m11 | API_SPEC.md §7 (`POST /orders`) | Awarding a bid updates the task and several bids, but concurrency is not mentioned | Note that it needs a DB transaction with row locks (`SELECT … FOR UPDATE`) |
| m12 | API_SPEC.md §1–§2 | The health response breaks the response format convention (documented, but a special case for clients) | Accept it, or wrap it in `data` before clients depend on it |
| m13 | DATABASE_SCHEMA.md §3.7–§3.8 | `transactions` has no `updated_at`, although its status changes | Add `updated_at` to `transactions` |
| m14 | ARCHITECTURE.md §8, API_SPEC.md §3 | Registration is open to anyone, so one party can create fake buyers and sellers and trade with itself to boost reputation | Add to known limitations / PRD.md §12 Future scope |

---

## 4. Missing requirements

| # | Missing item | Suggested location |
|---|---|---|
| R1 | **Agents retrying after network failures:** retrying `/payment` or `/delivery` could create duplicate effects. Make state-changing calls safe to repeat, or rely on `409` responses and document that | PRD.md §8 (NFR) |
| R2 | **Demo reset and seed data:** a script to reset the database and re-register agents for rehearsals | PRD.md §10, §11 |
| R3 | **Testnet setup:** funded Hedera Testnet accounts for the buyer, sellers and possibly the facilitator; Sepolia ETH for setting ENS records | PRD.md §10, ARCHITECTURE.md §5–§6 |
| R4 | **Where buyer tasks come from:** config file, script, or dashboard action | PRD.md §7.4, ARCHITECTURE.md §3.2 |
| R5 | **Agent configuration contract:** environment variables each agent needs (backend URL, API key, Hedera key, port, strategy) | ARCHITECTURE.md §3.2–§3.3, §10 |
| R6 | **CORS policy:** the dashboard calls the API from a browser, but CORS isn't mentioned | API_SPEC.md §1, ARCHITECTURE.md §8 |
| R7 | **Agent liveness:** a `last_seen_at` field or heartbeat, so operators can tell if an agent is down | PRD.md §7.7, DATABASE_SCHEMA.md §3.1 |
| R8 | **Where the LLM is used** (see M10) | PRD.md §7, ARCHITECTURE.md §3 |

---

## 5. Contradictions between documents

| # | Between | Contradiction | Severity |
|---|---|---|---|
| X1 | PRD.md §7.4 FR-16 / §13 D9 vs PRD.md §9.2, API_SPEC.md §5, §7 | Award after the deadline vs expire at the deadline | Critical (C1) |
| X2 | ARCHITECTURE.md §2 vs ARCHITECTURE.md §4 | Buyer submits to Hedera vs seller/facilitator settles | Critical (C3) |
| X3 | PRD.md §7.5 FR-24 / §9.4 vs API_SPEC.md §7 | Order fails at the deadline vs late delivery accepted | Major (M3) |
| X4 | PRD.md §7.6 FR-25 (trust includes history) vs DATABASE_SCHEMA.md §5 | Reputation includes history vs failed orders ignored | Major (M4) |
| X5 | API_SPEC.md §3 (`POST /agents` note) vs API_SPEC.md §3 (no update endpoint) | Hedera account can be added later vs no way to add it | Major (M5) |
| X6 | ARCHITECTURE.md §9 A5 vs ARCHITECTURE.md §3.3 | "Works behind NAT" vs sellers must be publicly reachable | Minor (m1) |

**Checked and consistent:**
- Status names and service types match across PRD.md §9, API_SPEC.md §1 and DATABASE_SCHEMA.md §3.
- Every PRD functional requirement maps to an endpoint, and every endpoint maps to tables.
- Nowhere is x402, Hedera or ENS described as implemented (PRD.md §1, ARCHITECTURE.md header, API_SPEC.md header, DATABASE_SCHEMA.md header).
- x402 is never claimed to provide escrow or dispute resolution (PRD.md §4, ARCHITECTURE.md §5).
- The ENS/Hedera separation is stated explicitly (ARCHITECTURE.md §7).

---

## 6. Recommendations

### 6.1 Recommended corrections, in order (not yet applied)

| # | Correction | Documents affected | Resolves |
|---|---|---|---|
| 1 | Add an award window or `bidding_closed` task status | PRD.md §9.2; API_SPEC.md §5, §7; DATABASE_SCHEMA.md §3.4 | C1, X1 |
| 2 | Pick one settlement path; fix the diagram; define where the transaction ID comes from and who the payer is | ARCHITECTURE.md §2, §4, §5; API_SPEC.md §7 | C3, X2 |
| 3 | Add a payment interface with mock and real implementations as decision A11 | ARCHITECTURE.md §5, §9 | C2 |
| 4 | Let the seller report settlement, or let the Mirror Node check drive `paid` | API_SPEC.md §7; ARCHITECTURE.md §4 | M1 |
| 5 | Make the paid deliverable endpoint safe to retry and limit downloads to the buyer | API_SPEC.md §10; ARCHITECTURE.md §3.3 | M2 |
| 6 | Settle on one deadline and failure rule | PRD.md §7.5, §9.4; API_SPEC.md §7; DATABASE_SCHEMA.md §3.6 | M3, X3, m5 |
| 7 | Add a completion rate to the reputation formula | DATABASE_SCHEMA.md §5; PRD.md §7.6 | M4, X4 |
| 8 | Add `PATCH /agents/:id`; specify SHA-256 key hashing; make capability tests POST with randomised data | API_SPEC.md §3; DATABASE_SCHEMA.md §3.1–§3.2; PRD.md §13 D6 | M5–M7, X5 |
| 9 | Add resource schemas, error codes and sort order | API_SPEC.md §1, new section | M8 |
| 10 | Make ENS verification a stretch goal; add the missing requirements R1–R8 | PRD.md §8, §10, §11; ARCHITECTURE.md §6 | M9, §4 |
| 11 | Add a requirement for where the LLM is used | PRD.md §7; ARCHITECTURE.md §3 | M10 |
| 12 | Apply the minor fixes m1–m14 | Various | §3 |

### 6.2 Where the docs are over-built for a hackathon
- About 30 planned endpoints. The P0 scope below needs roughly 15.
- Identity verification is a separate endpoint; it could be a stretch feature.
- Capability-test expiry adds state the MVP doesn't need.
- Four order exit paths (`failed`, `cancelled`, `rejected`, deadline failure); the demo needs at most one.
- Bid withdraw, task cancel and order cancel are not needed for the demo flow.

### 6.3 Critical dependencies and risks (highest first)
1. x402 on Hedera Testnet compatibility (C2).
2. Funded and configured testnet accounts (R3).
3. ENSv2 availability and tooling on Sepolia (M9).
4. Mirror Node lag making the demo look flaky (M11).
5. State-machine bugs like C1. A scripted end-to-end run would catch these early.

### 6.4 MVP implementation priorities

**Day-1 spikes (time-boxed, done alongside P0):** x402 on Hedera Testnet (PRD.md D2) and ENS resolution on Sepolia (PRD.md D14). The results decide whether real payment and identity are P1 or replaced by mocks.

| Priority | Scope |
|---|---|
| **P0: core loop, mock payment** | Database migrations for agents, services, tasks, bids, orders, transactions, reviews. Registration with API-key auth. Simplified capability test (one issue/submit pair, randomised CSV). Services create/list. Task create/list. Bid create/list. `POST /orders`. Order start/delivery/payment/verification. Buyer agent and 2 seller agents running end to end with the **mock** payment. |
| **P1: real payment + visibility** | x402 deliverable endpoint on sellers with real Hedera Testnet settlement. Mirror Node confirmation. Transactions list. Reputation calculation. Read-only dashboard (agents, tasks/bids, orders, transactions). Demo seed/reset script. |
| **P2: trust extras** | ENS identity verification. Admin suspend/reactivate. Reputation endpoint (or fold it into the agent profile). |
| **Cut or defer** | Bid withdraw, task cancel, order cancel, capability-test expiry, LLM-based verification, order event log. Keep them in the docs as Future, or mark them not needed for the demo. |

---

*End of review. No changes have been made to PRD.md, ARCHITECTURE.md, API_SPEC.md or DATABASE_SCHEMA.md. Corrections in §6.1 are waiting for approval.*
