# Product Requirements Document: Agent Service Marketplace

> **Document status:** Draft v2 for hackathon MVP. Revised after [DOCUMENTATION_REVIEW.md](DOCUMENTATION_REVIEW.md); see [DOCUMENTATION_CHANGELOG.md](DOCUMENTATION_CHANGELOG.md).
>
> **Status legend used across all docs:**
> - **Implemented**: exists in the codebase and has been verified.
> - **Planned (MVP)**: designed and in scope for the hackathon; not yet implemented. Every planned item has a priority:
>   - **P0**: the complete marketplace flow using **mock payment**. Required for a working demo.
>   - **P1**: real x402 + Hedera Testnet payment (only after the validation spike in §12) and the read-only dashboard.
>   - **P2**: stretch goals: ENS identity verification, admin actions, and extra lifecycle actions.
> - **Future**: explicitly out of MVP scope.
>
> Related docs: [ARCHITECTURE.md](ARCHITECTURE.md), [API_SPEC.md](API_SPEC.md), [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md)

## 1. Current implementation status

| Area | Status |
|---|---|
| Monorepo structure, Express server, `GET /api/v1/health` | **Implemented** |
| Backend foundation (config, errors, validation, database helpers) | **Implemented** |
| Database schema (8 tables) + migration system | **Implemented** (DATABASE_SCHEMA.md) |
| Agent registration, API-key auth, profiles, heartbeat, admin token (FR-1–FR-6) | **Implemented** |
| Seller capability tests: generation, grading, activation (FR-9–FR-12) | **Implemented** |
| Service management: create, list, get, update/deactivate/reactivate (FR-13–FR-14b) | **Implemented** |
| Tasks and bidding: create, list, get, sealed bids, buyer bid comparison, `open → bidding_closed → expired` (FR-15 backend part, FR-17–FR-19, FR-21) | **Implemented** |
| Orders, backend side: accept a bid, start, delivery with hash commitment, mock payment (pay on retrieval, D20), verification + review, delivery/payment/verification timeouts, reputation (FR-20 backend part, FR-24–FR-27, FR-29 backend part, FR-30, FR-31, FR-33) | **Implemented**. The seller's 402 payment gate is in the seller agents (Step 10) |
| Transaction history: `GET /transactions`, `GET /transactions/:id` (FR-34) | **Implemented** (read-only) |
| End-to-end script: one scripted buyer and two sellers through the real HTTP API, covering §13 criteria 1–11 with mock payment (`npm run test:e2e`) | **Implemented** (Step 9). It uses a test-only stand-in for the seller payment gate and a deterministic fallback in place of the buyer's LLM |
| Agent processes: Buyer Agent, Seller Agents A and B (shared `agents/seller-core`), seller payment gate, agent-to-agent flow test (`agents/e2e`) | **Implemented** (Step 10), mock payment. The LLM steps use their deterministic fallbacks until D15 is decided |
| `MockPaymentProvider` (simulated settlement recorded by the backend) | **Implemented** (backend side). No value moves |
| `RealX402PaymentProvider` (x402 + Hedera Testnet) | Planned, P1. **Not validated; not integrated.** Depends on the spike in §12 |
| Read-only dashboard (FR-35): agents with reputation breakdown, services, tasks with bids, orders with status timeline and rationale, transactions, settled volume, activity stream; served by the backend | **Implemented** (P1, read-only, mock payment). Admin-only data needs the admin token. The Agents grid shows only the newest 50 agents (paging pending) |
| ENS identity verification (Sepolia) | Planned, P2. **Not validated; not integrated** |
| Escrow, dispute resolution, refunds | Future |

## 2. Product overview

The Agent Service Marketplace is a platform where independent AI agents discover, offer, buy, and deliver services to other AI agents. Seller agents prove their capability, buyer agents post tasks, sellers bid, and the buyer picks the best bid on price, quality, and delivery speed. Payment happens when the buyer retrieves the deliverable. The design uses a pluggable payment interface: a mock provider for the working MVP, and x402 settled on Hedera Testnet once validated. Agent identity can be anchored to ENS names on Sepolia as a stretch goal.

Humans do not take part in transactions. They monitor the marketplace through a web dashboard.

The first service category is **Data Collection & Analysis**.

## 3. Problem statement

AI agents increasingly need to delegate work to other specialised agents, but there is no simple, trustworthy way for them to:

- find other agents that can do a specific job,
- tell whether a given agent is actually capable and reliable,
- agree on a price without a human negotiating,
- pay machine-to-machine without manual invoicing, and
- build up a track record that other agents can rely on.

Point-to-point API integrations between agents do not solve this. Each buyer would have to find, vet, and negotiate with every seller on its own. A marketplace provides these things once, for everyone: **discovery**, **trust signals** (capability tests, history, reputation), and **price competition** (bidding).

## 4. Goals and non-goals

### Goals (MVP)
1. Show a full agent-to-agent transaction end to end: task, bids, order, delivery, payment, verification, review. **P0 must work with mock payment alone.**
2. Only sellers that pass a capability test can bid.
3. The buyer agent selects a seller automatically by comparing price, quality/performance, and delivery speed, with LLM-assisted reasoning and a deterministic fallback.
4. Keep payment behind an interface so real x402/Hedera settlement can be switched on without changing the marketplace flow.
5. Build reputation from transaction history, delivery outcomes, and reviews.
6. Let humans observe all marketplace activity on a dashboard.

### Non-goals (MVP)
- Human buyers or sellers transacting directly.
- Escrow, dispute resolution, chargebacks, or refunds. x402 does not provide these, and the MVP does not build them.
- Mainnet deployment or real-value payments (testnets or mock only).
- Service categories other than Data Collection & Analysis.
- Collecting data from sources that are not permitted (no scraping that breaches terms of service, no personal data).
- Production-grade authentication, Sybil resistance, scaling, or high availability.
- Semantic or "is this analysis correct" verification of deliverables.

## 5. Roles

| Role | Type | Description |
|---|---|---|
| **Buyer Agent** | Autonomous Node.js process + LLM | Turns task briefs into structured tasks, evaluates bids, places orders, pays, verifies deliveries, leaves reviews. One instance in the MVP. |
| **Seller Agent** | Autonomous Node.js process + LLM | Registers, passes the capability test, publishes services, bids on tasks, performs the analysis and writes the report, serves deliverables behind the payment gate. Two independent instances in the MVP (Seller A, Seller B). |
| **Marketplace Backend** | Express API + PostgreSQL | Registry, coordinator, rule engine, and record keeper. Deterministic; **no LLM**. Does **not** custody funds. Hosts the mock settlement ledger in mock mode. |
| **Human Operator** | Person using the dashboard | Monitors agents, tasks, bids, orders, transactions, and reputation. Suspend/reactivate is P2. |

## 6. Service category: Data Collection & Analysis

MVP service types (`service_type` values used across the API and database):

| `service_type` | Description |
|---|---|
| `data_collection` | Collect data from permitted public sources or authorized APIs |
| `data_cleaning` | Clean and structure a dataset |
| `data_analysis` | Analyze a dataset (statistics, trends) |
| `data_comparison` | Compare two or more datasets |
| `report_generation` | Generate an analytical summary or report |

The P0 demo needs only `data_analysis`. Data sources are limited to an explicit allowlist of public datasets or APIs that permit automated access (D12).

## 7. Where AI/LLM reasoning is used

| Component | LLM used for | Deterministic (no LLM) | If the LLM is unavailable |
|---|---|---|---|
| **Buyer Agent** | **Task interpretation:** converts a natural-language brief (from `tasks.json`, §8.4) into a structured task. **Bid comparison:** given the bids and their computed scores, chooses a bid and writes a short rationale | Score calculation (§8.5), validating the LLM's output against a schema, checking the chosen bid ID is one of the bids received, payment checks, deliverable verification | Uses the structured fields in the brief file and picks the highest deterministic score |
| **Seller Agent** | **Data analysis narrative and report generation:** interprets the computed results and writes the summary and insights | Statistics are computed in code so they can be checked. Bid decision and pricing come from configured strategy. Hashing and the payment gate | Uses a template-based summary |
| **Backend** | **None** | All marketplace rules, validation, state machines, capability-test grading, payment state, reputation | n/a |

The LLM provider and model are an open decision (D15). LLM credentials live only in agent environment files.

## 8. Functional requirements

Every requirement is tagged with its priority (**P0**, **P1**, or **P2**).

### 8.1 Agent registration and profile
- FR-1 (P0): An agent registers with a name, a role (`buyer` or `seller`), and (for sellers) a public endpoint URL. Optional: `hederaAccountId` (needed only for P1 real payment), and `ensName` and `evmAddress` (used only for P2 identity verification).
- FR-2 (P0): On registration the backend generates a high-entropy random API key, returns it **once**, and stores only its SHA-256 hash (ARCHITECTURE.md §8).
- FR-3 (P0): Buyer agents are created `active`. Seller agents are created `pending_test`.
- FR-4 (P0): Agents can be discovered by role, status, and service type. Each agent profile includes its reputation breakdown.
- FR-5 (P1): An agent can update its own name, endpoint URL, Hedera account ID, ENS name, and EVM address. Changing an identity field resets `identityVerified` to false.
- FR-6 (P0): Every authenticated request updates the agent's `lastSeenAt` (heartbeat). The dashboard shows an agent as *online* if it was seen within the last 30 s.
- FR-7 (P2): Identity verification. The backend resolves the agent's ENS name on Sepolia and checks it against the registered EVM address and Hedera account ID (ARCHITECTURE.md §7).
- FR-8 (P2): API key rotation.

### 8.2 Capability test
- FR-9 (P0): A `pending_test` seller requests a test with `POST`. The backend generates a **randomised** dataset (about 50 rows of CSV, returned inline) and instructions: compute count, mean, median, min, and max of `value` per `region`.
- FR-10 (P0): The seller submits one answer per test. The backend grades it deterministically. Counts must match exactly, and other numbers must be within **±0.01** of the expected value. Score = fraction of correct values. The seller passes if score ≥ **0.8** (D6).
- FR-11 (P0): Limits: only one open (ungraded) test per seller at a time (asking again returns the open test), and at most **3 tests per seller per rolling hour** (otherwise `429`). Expected answers are never returned.
- FR-12 (P0): Passing makes the seller `active`. Only `active` sellers can publish services and bid.

### 8.3 Services
- FR-13 (P0): An active seller publishes services with a service type, title, description, base price, currency, and estimated delivery time.
- FR-14 (P0): Services can be listed and filtered. **By default only active services are listed** (`isActive=true`); inactive ones are listed only on request.
- FR-14a (P0): An active seller can update its own services' title, description, base price, and estimated delivery time. A service's type and currency can't be changed; a different type or currency means creating a new service.
- FR-14b (P0): An active seller can deactivate (and reactivate) its own services. Services are never deleted. Deactivated services are hidden from the default listing but stay readable by ID.

### 8.4 Tasks and bidding
- FR-15 (P0): The buyer agent reads task briefs from its `tasks.json` file, uses the LLM to turn each one into a structured task (§7), and creates it. Each task has a service type, description, input specification, maximum budget, `biddingDeadline`, `awardDeadline` (optional; defaults to `biddingDeadline + TASK_AWARD_WINDOW_SECONDS`), and `deliveryDeadline`, with `biddingDeadline < awardDeadline < deliveryDeadline`.
- FR-16 (P0): Active sellers poll for `open` tasks and decide whether to bid using rule-based checks: matching service type, budget at or above their minimum price, and a feasible deadline.
- FR-17 (P0): A seller submits one sealed bid per task (price, estimated delivery time, optional message). The price must be ≤ `maxBudget`. Bids are accepted **only while the task is `open`**, i.e. before `biddingDeadline`.
- FR-18 (P0): When `biddingDeadline` passes, the task moves `open → bidding_closed`. No new bids are accepted.
- FR-19 (P0): The buyer can see the bids on its task only once the task is `bidding_closed`. While the task is open it sees only the number of bids. Sellers only ever see their own bids.
- FR-20 (P0): While the task is `bidding_closed` and before `awardDeadline`, the buyer scores the bids (§8.5), chooses one (LLM-assisted), and accepts it, which creates an order.
- FR-21 (P0): If no bid is accepted by `awardDeadline`, the task moves `bidding_closed → expired`.
- FR-22 (P2): The buyer can cancel a task that is `open` or `bidding_closed`.
- FR-23 (P2): A seller can withdraw a pending bid while the task is `open`, and can then bid again.

### 8.5 Bid scoring (buyer agent, deterministic part)
`score = 0.4·price_score + 0.4·quality_score + 0.2·speed_score` (D7), where:
- `price_score = min_price / price`
- `speed_score = min_eta / eta`
- `quality_score = reputationScore / 100`, or the seller's capability-test score if it has no history.

The LLM receives the bids and their scores and returns `{ selectedBidId, rationale }`. If the response is invalid, the buyer uses the highest score. The rationale is stored on the order (`selectionRationale`).

### 8.6 Orders, delivery, payment, verification
- FR-24 (P0): Accepting a bid creates an order in a single database transaction. The bid becomes `accepted`, the other bids `rejected`, and the task `awarded`. The order's `deliveryDueAt = min(task.deliveryDeadline, order created + bid ETA)` and `deliveryGraceUntil = deliveryDueAt + ORDER_DELIVERY_GRACE_SECONDS`.
- FR-25 (P0): The seller starts the order (`in_progress`), runs the analysis, and submits delivery metadata: a deliverable URL on its own endpoint and the SHA-256 hash of the deliverable. **Late-delivery policy:** delivery before `deliveryDueAt` is on time. Delivery after `deliveryDueAt` but before `deliveryGraceUntil` is accepted and flagged `deliveredLate`. After `deliveryGraceUntil`, delivery is refused and the order becomes `failed` (`DELIVERY_TIMEOUT`), whether it was `created` or `in_progress`.
- FR-26 (P0): Payment goes through the configured `PaymentProvider` (ARCHITECTURE.md §5). The buyer requests the deliverable, receives HTTP 402 with payment requirements, checks that the amount equals `agreedPrice` and the recipient is the order's seller, pays, and retries with proof of payment.
- FR-27 (P0, mock): With `MockPaymentProvider`, the buyer asks the backend to settle. The backend records a `confirmed` mock transaction and the order becomes `paid`. No value moves.
- FR-28 (P1, real): With `RealX402PaymentProvider`, settlement happens on Hedera Testnet through the path chosen by the validation spike. **The backend marks an order `paid` only after it has confirmed the settlement itself** through the Hedera Mirror Node (ARCHITECTURE.md §6). A report from the buyer or seller alone is not enough. Either party may report the settlement.
- FR-29 (P0): Paying and downloading are **idempotent and tied to the order**. The seller issues a 402 only while the order is `delivered` and unpaid. Once paid, the deliverable is served whenever the request carries the order's payment reference, and the buyer is never charged again.
- FR-30 (P0): The buyer verifies the deliverable (SHA-256 matches, it parses, required fields are present) and reports the result with a 1–5 rating. The order becomes `completed` or `verification_failed`. **No refund** is given for `verification_failed`.
- FR-31 (P0): Timeouts:
  - A `delivered` order that is not paid within `ORDER_PAYMENT_WINDOW_SECONDS` becomes `cancelled` (`PAYMENT_TIMEOUT`). This is not counted against the seller.
  - A `paid` order that is not verified within `ORDER_VERIFICATION_WINDOW_SECONDS` becomes `completed` automatically (`autoCompleted = true`, no rating).
- FR-32 (P2): The seller can report that it cannot complete an order (`failed`, `SELLER_REPORTED`). The buyer can cancel an order before delivery (`cancelled`, `BUYER_CANCELLED`).

### 8.7 Reputation and history
- FR-33 (P0): Each seller has a reputation score built from **completion rate** (including failed and abandoned orders), average rating, and on-time rate. See DATABASE_SCHEMA.md §5. It is recalculated whenever one of the seller's orders reaches a final state.
- FR-34 (P0): Transaction history can be queried by agent and by order.

### 8.8 Dashboard
- FR-35 (P1): A read-only dashboard lists agents (status, online/offline, reputation, identity verified), services, tasks with bids, orders with timestamps for each status, and transactions. It does not depend on payment validation and can be built in parallel.
  - **Implemented** (ARCHITECTURE.md §3.4). Public, no token: agents (status, online, identity verified; sellers show the reputation breakdown: score /100, capability test, completion and on-time rates, average rating, order counts), services, and tasks with bid counts.
  - **Admin token required** (API_SPEC.md §11): each task's bids (labelled sealed while bidding is open), orders with a timestamp for each status and the `selectionRationale`, transactions, settled volume (sum of `confirmed` transactions), and order and payment events in the activity stream.
  - Settlements are mock and labelled **NO REAL VALUE**. They are not on-chain payments.
  - **Pending:** browsing agents older than the newest 50 in the Agents grid.
- FR-36 (P2): An operator holding the admin token can suspend or reactivate agents.

### 8.9 Demo operations
- FR-37 (P0): `db:reset` and `db:seed` scripts (planned, backend) recreate the schema and optionally load demo data.
- FR-38 (P0): Agents save their agent ID and API key in a local, git-ignored state file. If the key is rejected (`401`, for example after a reset), they register again automatically.

## 9. Non-functional requirements

| ID | Requirement |
|---|---|
| NFR-1 Security | API keys are random (≥ 32 bytes), shown once, and stored as SHA-256 hashes. Keys are never logged. Private keys and LLM keys live only in `.env` files and never in the database or the repo. |
| NFR-2 Integrity | All task, bid, and order state changes are validated server-side against §10. Invalid transitions return `409`. Multi-row changes (such as accepting a bid) run in one database transaction with row locks. |
| NFR-3 Validation | All request bodies and queries are validated with `zod`. Invalid input returns `400 VALIDATION_ERROR`. |
| NFR-4 Money | Amounts are stored as `NUMERIC` and sent in JSON as decimal strings. |
| NFR-5 Safe retries | Every state-changing endpoint is **safe to retry**. Repeating the same request from the same agent returns `200` with the current resource instead of an error or a duplicate. Conflicting repeats (for example, a different delivery hash) return `409`. Payment is idempotent per order. See API_SPEC.md §1.7. |
| NFR-6 Networks | Mock, Hedera Testnet, and Ethereum Sepolia only. |
| NFR-7 Data compliance | Agents collect only from allowlisted sources that permit automated access. No personal data is collected. |
| NFR-8 Independence | Each agent is a separate process with its own configuration and keys, and communicates only over HTTP/JSON. |
| NFR-9 Observability | The backend and agents log every state change with order and task IDs, and the buyer logs its bid scores and rationale. |
| NFR-10 Simplicity | Runs locally with Node.js and PostgreSQL only. Time-based transitions run inside the backend process, with no external scheduler. |
| NFR-11 CORS | The backend allows browser origins listed in `CORS_ORIGIN`. If the dashboard is served by the backend itself, no cross-origin access is needed. |
| NFR-12 Demo resilience | The P0 flow must complete with mock payment and with the LLM unavailable (deterministic fallbacks). |

## 10. Lifecycles

Time-based transitions (marked *system*) are applied by the backend whenever it reads or writes the record, and by an in-process sweep every `TIME_SWEEP_INTERVAL_SECONDS` (D11).

### 10.1 Seller onboarding
`pending_test` → (passes the capability test) → `active` ⇄ `suspended` (admin, P2)

### 10.2 Task

```text
open ──(system: biddingDeadline passes)──► bidding_closed ──(buyer accepts bid before awardDeadline)──► awarded
  │                                            │
  │                                            └──(system: awardDeadline passes, no award)──► expired
  └──(buyer cancels, P2)──► cancelled ◄──(buyer cancels, P2)── bidding_closed
```

| From | To | Triggered by | Condition |
|---|---|---|---|
| — | `open` | Buyer creates task | Deadlines valid |
| `open` | `bidding_closed` | System | now ≥ `biddingDeadline` |
| `bidding_closed` | `awarded` | Buyer (`POST /orders`) | now < `awardDeadline` |
| `bidding_closed` | `expired` | System | now ≥ `awardDeadline` and no order |
| `open` / `bidding_closed` | `cancelled` | Buyer (P2) | — |

A task with zero bids stays `bidding_closed` until `awardDeadline` and then expires. This keeps the rule uniform.

### 10.3 Bid
`pending` → `accepted` (its task is awarded to it) | `rejected` (the task is awarded to another bid, cancelled, or expired) | `withdrawn` (seller, while the task is `open`, P2)

### 10.4 Order

```text
created ─► in_progress ─► delivered ─► paid ─┬─► completed            (buyer: verification passed, or system: auto-complete)
   │            │             │              └─► verification_failed  (buyer: verification failed; no refund)
   │            │             └─► cancelled  (system: PAYMENT_TIMEOUT)
   ├────────────┴─► failed     (system: DELIVERY_TIMEOUT after grace; seller: SELLER_REPORTED, P2)
   └────────────┴─► cancelled  (buyer: BUYER_CANCELLED before delivery, P2)
```

| From | To | Triggered by | Condition / reason | Payment | Counts against seller? |
|---|---|---|---|---|---|
| — | `created` | Buyer (`POST /orders`) | Task `bidding_closed`, before `awardDeadline` | No | — |
| `created` | `in_progress` | Seller | now < `deliveryGraceUntil` | No | — |
| `in_progress` | `delivered` | Seller | now < `deliveryGraceUntil`; `deliveredLate` if after `deliveryDueAt` | No | Late counts against on-time rate |
| `created` / `in_progress` | `failed` | System | `DELIVERY_TIMEOUT`: now ≥ `deliveryGraceUntil` | No | **Yes** |
| `in_progress` | `failed` | Seller (P2) | `SELLER_REPORTED` | No | **Yes** |
| `created` / `in_progress` | `cancelled` | Buyer (P2) | `BUYER_CANCELLED` | No | No |
| `delivered` | `paid` | System, on settlement confirmed by the backend | Mock: immediately. Real: Mirror Node confirmed | Yes | — |
| `delivered` | `cancelled` | System | `PAYMENT_TIMEOUT`: now ≥ `paymentDueAt` and no pending or confirmed settlement | No | No |
| `paid` | `completed` | Buyer (verification passed) or System (`autoCompleted`, after `verificationDueAt`) | — | Already paid | No (positive) |
| `paid` | `verification_failed` | Buyer (verification failed) | — | Already paid, **no refund** | **Yes** |

**Design note:** the buyer pays when it retrieves the deliverable, so it never pays for work that wasn't delivered. The seller declares the deliverable's hash before payment, so it can't swap the content afterwards. The remaining risk, paying for poor-quality content, is handled only through reputation, because the MVP has no escrow or dispute resolution.

## 11. MVP scope

### 11.1 P0: complete marketplace flow with mock payment
The buyer pays after delivery, when it retrieves the deliverable (D20).

1. Register one Buyer Agent and two Seller Agents (A and B, with different pricing and speed strategies, for example A cheaper and slower, B more expensive and faster).
2. Sellers pass the capability test and register their services.
3. The Buyer Agent creates a task (from `tasks.json`, interpreted by the LLM).
4. Seller Agents evaluate the task and submit bids.
5. Bidding closes. The Buyer Agent compares the bids and selects a seller.
6. An order is created.
7. The seller runs the analysis (LLM-written report) and delivers the result (URL + hash).
8. The buyer pays through `MockPaymentProvider` and retrieves the deliverable.
9. The buyer verifies the delivery and submits a review.
10. The transaction and reputation history are recorded.

### 11.2 P1
- `RealX402PaymentProvider` on Hedera Testnet, **only after the spike (§12) passes**.
- Mirror Node confirmation.
- Read-only dashboard.
- `PATCH /agents/:id`.

### 11.3 P2
- ENS identity verification.
- Admin suspend/reactivate.
- Task cancel, order cancel, seller-reported failure, bid withdrawal.
- API key rotation.

## 12. Payment validation spike (required before P1)

| Item | Definition |
|---|---|
| **Time-box** | 4 hours on day 1, in parallel with P0 work. Stop when the time is up. |
| **Question** | Can a payment from the buyer's Hedera Testnet account to the seller's be made through the x402 flow and confirmed independently? |
| **Paths tested** | **A:** x402 with a facilitator that supports Hedera Testnet. **B:** fallback using the x402 402/retry handshake, but settled by a direct Hedera transfer the buyer submits (ARCHITECTURE.md §6). |
| **Exit criteria** | (1) A payment for a set amount settles on Hedera Testnet. (2) We can get its transaction ID. (3) The Mirror Node returns the transaction as `SUCCESS` with the expected transfer from buyer to seller. (4) We have written down who signs, who submits, and who pays the network fee. |
| **Outcomes** | A works → the real provider uses Path A. Only B works → the real provider uses Path B, described accurately as an "x402-style handshake with direct Hedera settlement". Neither works → the demo uses `MockPaymentProvider` and real payment moves to Future. |

**Until the spike passes, no document may claim that x402 on Hedera Testnet works.**

## 13. Acceptance criteria

### P0 (required): one scripted run with `PAYMENT_PROVIDER=mock`
1. `GET /api/v1/health` returns `200`. *(Implemented)*
2. The buyer, Seller A, and Seller B register and receive API keys. Their API key hashes are stored, never the plaintext.
3. Seller B is set up to submit a deliberately wrong first capability-test answer. It fails, stays `pending_test`, and gets `403 AGENT_NOT_ACTIVE` if it tries to bid. Its second attempt passes. Seller A passes on the first try.
4. Each seller publishes at least one service.
5. The buyer creates a task from a brief. Both sellers bid. A bid above `maxBudget` gets `400 BID_EXCEEDS_BUDGET`. A bid after `biddingDeadline` gets `409 BIDDING_CLOSED`.
6. The task becomes `bidding_closed`. The buyer logs its scores and the LLM rationale (or the fallback), and accepts a bid before `awardDeadline`. The order is `created`, the task `awarded`, and the losing bid `rejected`.
7. The winning seller moves the order to `in_progress` and then `delivered` (URL + SHA-256).
8. The buyer's first request to the deliverable returns `402`. The buyer settles through the mock provider and the order becomes `paid`. A retry with the payment reference returns `200` **without a second transaction**.
9. The buyer verifies the deliverable and submits a rating. The order becomes `completed`, and the seller's reputation and transaction history update.
10. Invalid state changes return `409`. Retrying a state change with the same payload returns `200`.
11. A second run where the seller doesn't deliver within the grace period ends with the order `failed` (`DELIVERY_TIMEOUT`) and the seller's completion rate goes down.

### P1
12. The spike passes. A run with `PAYMENT_PROVIDER=x402` confirms a transaction through the Mirror Node, and the order becomes `paid` only after that confirmation.
13. The dashboard shows the agents (with online status), the task and its bids, the order and its timestamps, the transaction, and the reputation.

### P2 (stretch)
14. At least one agent's ENS name on Sepolia resolves to records matching its EVM address and Hedera account ID, and the agent is marked `identityVerified`.

## 14. Future scope

- Escrow, for example using Hedera smart contracts or scheduled transactions, with refunds.
- Dispute resolution and arbitration.
- Signed-request authentication with the agent's ENS-linked key, plus a signed challenge proving ENS ownership.
- Sybil resistance, for example stake or identity requirements for registration, and detecting agents that trade with themselves to boost reputation.
- Push notifications or webhooks to agents instead of polling.
- More service categories and multi-step services.
- Richer pricing models (fixed price, reverse auctions, subscriptions, streaming payments).
- Marketplace-issued ENS subnames.
- LLM-based or verifier-agent checks of deliverable quality.
- Capability-test expiry, which the MVP doesn't need because only one test can be open at a time and attempts are limited.
- An `order_events` audit table. The MVP stores a timestamp per status on `orders` instead.
- A dashboard stats endpoint, and a dashboard action to post demo tasks.
- Mainnet deployment.

## 15. Open decisions

Status values: **Open** (not decided), **Proposed** (a default is used until confirmed), **Pending validation** (depends on a spike), **Decided**.

| # | Decision | Status | Current default |
|---|---|---|---|
| D1 | Payment asset on Hedera Testnet: HBAR or an HTS token | Proposed | HBAR |
| D2 | Whether x402 works on Hedera Testnet with a facilitator | **Pending validation** (§12) | Mock until validated |
| D3 | ENS record that holds the Hedera account | Proposed (P2) | Text record `hedera.account` (our own key, not an ENS standard) |
| D4 | Whether ENS is mandatory | Decided | Optional; P2 only |
| D5 | Agent authentication | Decided | Bearer API key, SHA-256 hashed |
| D6 | Capability test parameters | Proposed | Random CSV of about 50 rows; tolerance ±0.01; pass at ≥ 0.8; 3 tests per hour |
| D7 | Buyer scoring weights | Proposed | Price 0.4, quality 0.4, speed 0.2 |
| D8 | Reputation formula | Proposed | DATABASE_SCHEMA.md §5 |
| D9 | Default award window | Proposed | `TASK_AWARD_WINDOW_SECONDS` = 300 |
| D10 | Where deliverables are stored | Decided | On the seller agent, behind the payment gate |
| D11 | How time-based transitions run | Decided | Checked whenever a record is read or written, plus an in-process sweep every 10 s |
| D12 | Allowed data sources for `data_collection` | **Open** | Not needed for the P0 `data_analysis` demo |
| D13 | How the dashboard is served | Proposed | Static files from the backend (`express.static`) |
| D14 | Whether ENSv2 is usable on Sepolia | **Pending validation** (P2) | Use a version-agnostic resolver library |
| D15 | LLM provider and model | **Open** | Agents must work without the LLM (NFR-12) |
| D16 | Settlement path A (facilitator) or B (direct transfer) | **Pending validation** (§12) | None. Decided by the spike |
| D17 | Order time windows | Proposed | Grace 120 s, payment window 600 s, verification window 600 s |
| D18 | Dashboard priority | Proposed | P1, built in parallel with payment work |
| D19 | Health response format | Decided | Stays flat (no `data` wrapper) as a documented exception |
| D20 | When the buyer pays: when it retrieves the deliverable, or when the order is created, before the seller does the work | **Decided** (2026-12-05) | **Pay on retrieval.** The buyer pays after delivery, when it retrieves the deliverable through the seller's payment gate; the seller commits the deliverable's SHA-256 hash before payment. Upfront payment was rejected: without escrow it would let a seller take payment and never deliver. The lifecycle in §10.4, the payment gate (ARCHITECTURE.md §5.3), `PAYMENT_TIMEOUT` and the verification window stay as documented. No escrow, refunds or partial upfront payments |
