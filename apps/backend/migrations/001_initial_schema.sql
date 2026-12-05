-- 001_initial_schema.sql
-- Initial application schema. Source of truth: docs/DATABASE_SCHEMA.md §3 (tables) and §6 (indexes).
-- The migration runner wraps this file in a transaction; do not add BEGIN/COMMIT here.
-- Never edit this file after it has been applied; add a new numbered migration instead.

-- 3.1 agents ------------------------------------------------------------------
CREATE TABLE agents (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 VARCHAR(100) NOT NULL,
  role                 VARCHAR(10)  NOT NULL,
  status               VARCHAR(20)  NOT NULL,
  status_reason        TEXT,
  endpoint_url         TEXT,
  hedera_account_id    VARCHAR(30),
  ens_name             VARCHAR(255),
  evm_address          VARCHAR(42),
  identity_verified    BOOLEAN      NOT NULL DEFAULT false,
  identity_verified_at TIMESTAMPTZ,
  api_key_hash         CHAR(64)     NOT NULL,
  api_key_prefix       VARCHAR(12)  NOT NULL,
  last_seen_at         TIMESTAMPTZ,
  reputation_score     NUMERIC(5,2),
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT agents_role_check CHECK (role IN ('buyer', 'seller')),
  CONSTRAINT agents_status_check CHECK (status IN ('pending_test', 'active', 'suspended')),
  CONSTRAINT agents_seller_endpoint_check CHECK (role <> 'seller' OR endpoint_url IS NOT NULL),
  CONSTRAINT agents_reputation_score_check CHECK (reputation_score BETWEEN 0 AND 100),
  CONSTRAINT agents_ens_name_key UNIQUE (ens_name),
  CONSTRAINT agents_api_key_hash_key UNIQUE (api_key_hash)
);

-- 3.2 capability_tests --------------------------------------------------------
CREATE TABLE capability_tests (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id         UUID         NOT NULL,
  service_type     VARCHAR(30)  NOT NULL,
  challenge        JSONB        NOT NULL,
  expected_result  JSONB        NOT NULL,
  tolerance        NUMERIC(6,4) NOT NULL DEFAULT 0.01,
  pass_threshold   NUMERIC(4,3) NOT NULL DEFAULT 0.8,
  submitted_result JSONB,
  score            NUMERIC(4,3),
  passed           BOOLEAN,
  status           VARCHAR(20)  NOT NULL DEFAULT 'issued',
  issued_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  graded_at        TIMESTAMPTZ,
  CONSTRAINT capability_tests_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES agents (id) ON DELETE RESTRICT,
  CONSTRAINT capability_tests_score_check CHECK (score BETWEEN 0 AND 1),
  CONSTRAINT capability_tests_status_check CHECK (status IN ('issued', 'graded'))
);

-- One open (ungraded) test per seller.
CREATE UNIQUE INDEX capability_tests_one_open_per_agent ON capability_tests (agent_id) WHERE status = 'issued';

-- 3.3 services ----------------------------------------------------------------
CREATE TABLE services (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id            UUID          NOT NULL,
  service_type         VARCHAR(30)   NOT NULL,
  title                VARCHAR(150)  NOT NULL,
  description          TEXT,
  base_price           NUMERIC(20,8) NOT NULL,
  currency             VARCHAR(10)   NOT NULL,
  est_delivery_seconds INTEGER       NOT NULL,
  is_active            BOOLEAN       NOT NULL DEFAULT true,
  created_at           TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT services_seller_id_fkey FOREIGN KEY (seller_id) REFERENCES agents (id) ON DELETE RESTRICT,
  CONSTRAINT services_service_type_check CHECK (service_type IN
    ('data_collection', 'data_cleaning', 'data_analysis', 'data_comparison', 'report_generation')),
  CONSTRAINT services_base_price_check CHECK (base_price > 0),
  CONSTRAINT services_est_delivery_seconds_check CHECK (est_delivery_seconds > 0)
);

-- 3.4 tasks -------------------------------------------------------------------
CREATE TABLE tasks (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  buyer_id          UUID          NOT NULL,
  client_reference  VARCHAR(100),
  service_type      VARCHAR(30)   NOT NULL,
  title             VARCHAR(150)  NOT NULL,
  description       TEXT,
  input_spec        JSONB         NOT NULL DEFAULT '{}',
  max_budget        NUMERIC(20,8) NOT NULL,
  currency          VARCHAR(10)   NOT NULL,
  bidding_deadline  TIMESTAMPTZ   NOT NULL,
  award_deadline    TIMESTAMPTZ   NOT NULL,
  delivery_deadline TIMESTAMPTZ   NOT NULL,
  status            VARCHAR(20)   NOT NULL DEFAULT 'open',
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT tasks_buyer_id_fkey FOREIGN KEY (buyer_id) REFERENCES agents (id) ON DELETE RESTRICT,
  CONSTRAINT tasks_service_type_check CHECK (service_type IN
    ('data_collection', 'data_cleaning', 'data_analysis', 'data_comparison', 'report_generation')),
  CONSTRAINT tasks_max_budget_check CHECK (max_budget > 0),
  CONSTRAINT tasks_status_check CHECK (status IN ('open', 'bidding_closed', 'awarded', 'expired', 'cancelled')),
  CONSTRAINT tasks_deadlines_check CHECK (bidding_deadline < award_deadline AND award_deadline < delivery_deadline),
  -- NULL client_reference values never conflict.
  CONSTRAINT tasks_buyer_client_reference_key UNIQUE (buyer_id, client_reference)
);

-- 3.5 bids --------------------------------------------------------------------
CREATE TABLE bids (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id              UUID          NOT NULL,
  seller_id            UUID          NOT NULL,
  service_id           UUID,
  price                NUMERIC(20,8) NOT NULL,
  currency             VARCHAR(10)   NOT NULL,
  est_delivery_seconds INTEGER       NOT NULL,
  message              TEXT,
  status               VARCHAR(20)   NOT NULL DEFAULT 'pending',
  created_at           TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT bids_task_id_fkey FOREIGN KEY (task_id) REFERENCES tasks (id) ON DELETE RESTRICT,
  CONSTRAINT bids_seller_id_fkey FOREIGN KEY (seller_id) REFERENCES agents (id) ON DELETE RESTRICT,
  CONSTRAINT bids_service_id_fkey FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE RESTRICT,
  CONSTRAINT bids_price_check CHECK (price > 0),
  CONSTRAINT bids_est_delivery_seconds_check CHECK (est_delivery_seconds > 0),
  CONSTRAINT bids_status_check CHECK (status IN ('pending', 'accepted', 'rejected', 'withdrawn'))
);

-- One live bid per seller per task; a seller may bid again after withdrawing.
CREATE UNIQUE INDEX bids_one_live_per_seller_task ON bids (task_id, seller_id) WHERE status <> 'withdrawn';

-- 3.6 orders ------------------------------------------------------------------
CREATE TABLE orders (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id              UUID          NOT NULL,
  bid_id               UUID          NOT NULL,
  buyer_id             UUID          NOT NULL,
  seller_id            UUID          NOT NULL,
  agreed_price         NUMERIC(20,8) NOT NULL,
  currency             VARCHAR(10)   NOT NULL,
  status               VARCHAR(20)   NOT NULL DEFAULT 'created',
  selection_rationale  TEXT,
  delivery_due_at      TIMESTAMPTZ   NOT NULL,
  delivery_grace_until TIMESTAMPTZ   NOT NULL,
  started_at           TIMESTAMPTZ,
  deliverable_url      TEXT,
  deliverable_hash     VARCHAR(80),
  delivered_at         TIMESTAMPTZ,
  delivered_late       BOOLEAN       NOT NULL DEFAULT false,
  payment_due_at       TIMESTAMPTZ,
  paid_at              TIMESTAMPTZ,
  verification_due_at  TIMESTAMPTZ,
  verification_passed  BOOLEAN,
  verification_details JSONB,
  verified_at          TIMESTAMPTZ,
  auto_completed       BOOLEAN       NOT NULL DEFAULT false,
  completed_at         TIMESTAMPTZ,
  failure_reason       VARCHAR(30),
  failed_at            TIMESTAMPTZ,
  cancelled_at         TIMESTAMPTZ,
  created_at           TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT orders_task_id_fkey FOREIGN KEY (task_id) REFERENCES tasks (id) ON DELETE RESTRICT,
  CONSTRAINT orders_bid_id_fkey FOREIGN KEY (bid_id) REFERENCES bids (id) ON DELETE RESTRICT,
  CONSTRAINT orders_buyer_id_fkey FOREIGN KEY (buyer_id) REFERENCES agents (id) ON DELETE RESTRICT,
  CONSTRAINT orders_seller_id_fkey FOREIGN KEY (seller_id) REFERENCES agents (id) ON DELETE RESTRICT,
  CONSTRAINT orders_task_id_key UNIQUE (task_id),
  CONSTRAINT orders_bid_id_key UNIQUE (bid_id),
  CONSTRAINT orders_status_check CHECK (status IN
    ('created', 'in_progress', 'delivered', 'paid', 'completed', 'verification_failed', 'failed', 'cancelled')),
  CONSTRAINT orders_failure_reason_check CHECK (failure_reason IN
    ('DELIVERY_TIMEOUT', 'SELLER_REPORTED', 'BUYER_CANCELLED', 'PAYMENT_TIMEOUT'))
);

-- 3.7 transactions ------------------------------------------------------------
CREATE TABLE transactions (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id              UUID          NOT NULL,
  payer_id              UUID          NOT NULL,
  payee_id              UUID          NOT NULL,
  reported_by           UUID,
  amount                NUMERIC(20,8) NOT NULL,
  currency              VARCHAR(10)   NOT NULL,
  provider              VARCHAR(10)   NOT NULL,
  network               VARCHAR(30)   NOT NULL,
  payment_reference     VARCHAR(120)  NOT NULL,
  hedera_transaction_id VARCHAR(100),
  x402_payload          JSONB,
  status                VARCHAR(20)   NOT NULL DEFAULT 'pending',
  failure_reason        TEXT,
  confirmation_attempts INTEGER       NOT NULL DEFAULT 0,
  last_checked_at       TIMESTAMPTZ,
  confirmed_at          TIMESTAMPTZ,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT transactions_order_id_fkey FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT,
  CONSTRAINT transactions_payer_id_fkey FOREIGN KEY (payer_id) REFERENCES agents (id) ON DELETE RESTRICT,
  CONSTRAINT transactions_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES agents (id) ON DELETE RESTRICT,
  CONSTRAINT transactions_reported_by_fkey FOREIGN KEY (reported_by) REFERENCES agents (id) ON DELETE RESTRICT,
  CONSTRAINT transactions_amount_check CHECK (amount > 0),
  CONSTRAINT transactions_provider_check CHECK (provider IN ('mock', 'x402')),
  CONSTRAINT transactions_network_check CHECK (network IN ('mock', 'hedera-testnet')),
  CONSTRAINT transactions_status_check CHECK (status IN ('pending', 'confirmed', 'failed')),
  CONSTRAINT transactions_payment_reference_key UNIQUE (payment_reference),
  CONSTRAINT transactions_hedera_transaction_id_key UNIQUE (hedera_transaction_id)
);

-- At most one live (pending or confirmed) settlement per order.
CREATE UNIQUE INDEX transactions_one_live_per_order ON transactions (order_id) WHERE status IN ('pending', 'confirmed');

-- 3.8 reviews -----------------------------------------------------------------
CREATE TABLE reviews (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID        NOT NULL,
  reviewer_id UUID        NOT NULL,
  reviewee_id UUID        NOT NULL,
  rating      SMALLINT    NOT NULL,
  comment     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT reviews_order_id_fkey FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT,
  CONSTRAINT reviews_reviewer_id_fkey FOREIGN KEY (reviewer_id) REFERENCES agents (id) ON DELETE RESTRICT,
  CONSTRAINT reviews_reviewee_id_fkey FOREIGN KEY (reviewee_id) REFERENCES agents (id) ON DELETE RESTRICT,
  CONSTRAINT reviews_order_id_key UNIQUE (order_id),
  CONSTRAINT reviews_rating_check CHECK (rating BETWEEN 1 AND 5)
);

-- §6 indexes ------------------------------------------------------------------
CREATE INDEX agents_role_status_idx            ON agents (role, status);
CREATE INDEX agents_reputation_score_idx       ON agents (reputation_score);

CREATE INDEX services_service_type_active_idx  ON services (service_type, is_active);
CREATE INDEX services_seller_id_idx            ON services (seller_id);

CREATE INDEX tasks_status_bidding_deadline_idx ON tasks (status, bidding_deadline);
CREATE INDEX tasks_status_award_deadline_idx   ON tasks (status, award_deadline);
CREATE INDEX tasks_buyer_id_idx                ON tasks (buyer_id);

CREATE INDEX bids_task_id_idx                  ON bids (task_id);
CREATE INDEX bids_seller_id_idx                ON bids (seller_id);

CREATE INDEX orders_seller_id_status_idx       ON orders (seller_id, status);
CREATE INDEX orders_buyer_id_status_idx        ON orders (buyer_id, status);
CREATE INDEX orders_status_grace_idx           ON orders (status, delivery_grace_until);
CREATE INDEX orders_status_payment_due_idx     ON orders (status, payment_due_at);
CREATE INDEX orders_status_verification_due_idx ON orders (status, verification_due_at);

CREATE INDEX transactions_order_id_idx         ON transactions (order_id);
CREATE INDEX transactions_payer_id_idx         ON transactions (payer_id);
CREATE INDEX transactions_payee_id_idx         ON transactions (payee_id);
CREATE INDEX transactions_pending_checked_idx  ON transactions (last_checked_at) WHERE status = 'pending';

CREATE INDEX reviews_reviewee_id_idx           ON reviews (reviewee_id);
