-- 001_init.sql
-- Runs as app_owner (table owner). The MCP server connects as app_runtime, which is
-- not the owner, so row-level security and column grants apply to it.

CREATE SCHEMA app;

-- ---------------------------------------------------------------------------
-- Reference data (read-only for the runtime role)
-- ---------------------------------------------------------------------------

CREATE TABLE app.nonprofits (
  id   text PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE app.staff (
  id           text PRIMARY KEY,
  nonprofit_id text NOT NULL REFERENCES app.nonprofits (id),
  display_name text NOT NULL,
  role         text NOT NULL CHECK (role IN ('CASE_WORKER', 'PROGRAM_MANAGER', 'FINANCE')),
  active       boolean NOT NULL DEFAULT true,
  UNIQUE (nonprofit_id, id)
);

CREATE TABLE app.participants (
  id           text PRIMARY KEY,
  nonprofit_id text NOT NULL REFERENCES app.nonprofits (id),
  first_name   text NOT NULL,
  last_name    text NOT NULL,
  status       text NOT NULL CHECK (status IN ('ACTIVE', 'INACTIVE')),
  UNIQUE (nonprofit_id, id)
);

CREATE TABLE app.funds (
  id               text PRIMARY KEY,
  nonprofit_id     text NOT NULL REFERENCES app.nonprofits (id),
  name             text NOT NULL,
  -- Exact money: integer cents, never floating point.
  allocation_cents bigint NOT NULL CHECK (allocation_cents >= 0),
  currency         text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (nonprofit_id, id)
);

-- ---------------------------------------------------------------------------
-- Transactional data
-- ---------------------------------------------------------------------------

CREATE TABLE app.assistance_requests (
  id              text PRIMARY KEY,
  -- Monotonic ordering key for stable keyset pagination.
  seq             bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  nonprofit_id    text NOT NULL REFERENCES app.nonprofits (id),
  participant_id  text NOT NULL,
  fund_id         text NOT NULL,
  category        text NOT NULL CHECK (category IN ('RENT', 'UTILITIES', 'TRANSPORTATION', 'OTHER')),
  purpose         text NOT NULL CHECK (char_length(purpose) BETWEEN 1 AND 500),
  amount_cents    bigint NOT NULL CHECK (amount_cents > 0),
  currency        text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  status          text NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'PAID')),
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  decided_by      text,
  decided_at      timestamptz,
  decision_note   text,
  paid_at         timestamptz,

  UNIQUE (nonprofit_id, id),
  -- REQ-IDEM-01: a retried create with the same key cannot insert a second row.
  UNIQUE (nonprofit_id, created_by, idempotency_key),

  -- REQ-TEN-03: composite keys make cross-nonprofit references impossible.
  FOREIGN KEY (nonprofit_id, participant_id) REFERENCES app.participants (nonprofit_id, id),
  FOREIGN KEY (nonprofit_id, fund_id)        REFERENCES app.funds (nonprofit_id, id),
  FOREIGN KEY (nonprofit_id, created_by)     REFERENCES app.staff (nonprofit_id, id),
  FOREIGN KEY (nonprofit_id, decided_by)     REFERENCES app.staff (nonprofit_id, id),

  CONSTRAINT decision_fields_match_status CHECK (
    (status = 'PENDING' AND decided_by IS NULL AND decided_at IS NULL)
    OR (status <> 'PENDING' AND decided_by IS NOT NULL AND decided_at IS NOT NULL)
  ),
  CONSTRAINT rejection_has_reason CHECK (status <> 'REJECTED' OR decision_note IS NOT NULL),
  CONSTRAINT paid_at_matches_status CHECK ((status = 'PAID') = (paid_at IS NOT NULL))
);

CREATE INDEX assistance_requests_fund_status_idx
  ON app.assistance_requests (nonprofit_id, fund_id, status);

CREATE TABLE app.payments (
  id              text PRIMARY KEY,
  nonprofit_id    text NOT NULL REFERENCES app.nonprofits (id),
  request_id      text NOT NULL,
  amount_cents    bigint NOT NULL CHECK (amount_cents > 0),
  currency        text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  reference       text NOT NULL UNIQUE,
  recorded_by     text NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  idempotency_key text NOT NULL,

  -- REQ-PAY-01: at most one payment per request, enforced by the database.
  UNIQUE (request_id),
  -- REQ-IDEM-03: retried payment with the same key cannot insert a second row.
  UNIQUE (nonprofit_id, recorded_by, idempotency_key),

  FOREIGN KEY (nonprofit_id, request_id)  REFERENCES app.assistance_requests (nonprofit_id, id),
  FOREIGN KEY (nonprofit_id, recorded_by) REFERENCES app.staff (nonprofit_id, id)
);

-- Append-only history of successful business actions.
CREATE TABLE app.audit_events (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  nonprofit_id   text NOT NULL REFERENCES app.nonprofits (id),
  request_id     text NOT NULL,
  actor_staff_id text NOT NULL,
  action         text NOT NULL CHECK (action IN
                   ('REQUEST_CREATED', 'REQUEST_APPROVED', 'REQUEST_REJECTED', 'PAYMENT_RECORDED')),
  from_status    text,
  to_status      text NOT NULL,
  amount_cents   bigint NOT NULL,
  note           text,
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (nonprofit_id, request_id)     REFERENCES app.assistance_requests (nonprofit_id, id),
  FOREIGN KEY (nonprofit_id, actor_staff_id) REFERENCES app.staff (nonprofit_id, id)
);

CREATE INDEX audit_events_request_idx ON app.audit_events (nonprofit_id, request_id, id);

-- ---------------------------------------------------------------------------
-- REQ-REQ-03 / REQ-ST-01: database-level guard. Business fields are immutable
-- after submission and only the permitted status transitions can be written.
-- (Defence in depth: the service layer enforces the same rules first.)
-- ---------------------------------------------------------------------------

CREATE FUNCTION app.guard_request_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id              IS DISTINCT FROM OLD.id
  OR NEW.seq             IS DISTINCT FROM OLD.seq
  OR NEW.nonprofit_id    IS DISTINCT FROM OLD.nonprofit_id
  OR NEW.participant_id  IS DISTINCT FROM OLD.participant_id
  OR NEW.fund_id         IS DISTINCT FROM OLD.fund_id
  OR NEW.category        IS DISTINCT FROM OLD.category
  OR NEW.purpose         IS DISTINCT FROM OLD.purpose
  OR NEW.amount_cents    IS DISTINCT FROM OLD.amount_cents
  OR NEW.currency        IS DISTINCT FROM OLD.currency
  OR NEW.created_by      IS DISTINCT FROM OLD.created_by
  OR NEW.created_at      IS DISTINCT FROM OLD.created_at
  OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
  OR NEW.request_hash    IS DISTINCT FROM OLD.request_hash THEN
    RAISE EXCEPTION 'assistance request % cannot be edited after submission', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT (
       (OLD.status = 'PENDING'  AND NEW.status IN ('APPROVED', 'REJECTED'))
    OR (OLD.status = 'APPROVED' AND NEW.status = 'PAID')
  ) THEN
    RAISE EXCEPTION 'illegal status transition % -> % for request %', OLD.status, NEW.status, OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status <> 'PENDING' AND (
       NEW.decided_by    IS DISTINCT FROM OLD.decided_by
    OR NEW.decided_at    IS DISTINCT FROM OLD.decided_at
    OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
  ) THEN
    RAISE EXCEPTION 'decision on request % is already recorded', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER assistance_requests_guard_update
  BEFORE UPDATE ON app.assistance_requests
  FOR EACH ROW EXECUTE FUNCTION app.guard_request_update();

-- ---------------------------------------------------------------------------
-- REQ-TEN-03: row-level security. Every runtime transaction sets
-- app.nonprofit_id (transaction-local); rows of other nonprofits are invisible.
-- When the setting is absent, current_setting(..., true) is NULL => no rows.
-- ---------------------------------------------------------------------------

ALTER TABLE app.nonprofits          ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.staff               ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.participants        ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.funds               ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.assistance_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.payments            ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.audit_events        ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON app.nonprofits
  USING (id = current_setting('app.nonprofit_id', true))
  WITH CHECK (id = current_setting('app.nonprofit_id', true));

CREATE POLICY tenant_isolation ON app.staff
  USING (nonprofit_id = current_setting('app.nonprofit_id', true))
  WITH CHECK (nonprofit_id = current_setting('app.nonprofit_id', true));

CREATE POLICY tenant_isolation ON app.participants
  USING (nonprofit_id = current_setting('app.nonprofit_id', true))
  WITH CHECK (nonprofit_id = current_setting('app.nonprofit_id', true));

CREATE POLICY tenant_isolation ON app.funds
  USING (nonprofit_id = current_setting('app.nonprofit_id', true))
  WITH CHECK (nonprofit_id = current_setting('app.nonprofit_id', true));

CREATE POLICY tenant_isolation ON app.assistance_requests
  USING (nonprofit_id = current_setting('app.nonprofit_id', true))
  WITH CHECK (nonprofit_id = current_setting('app.nonprofit_id', true));

CREATE POLICY tenant_isolation ON app.payments
  USING (nonprofit_id = current_setting('app.nonprofit_id', true))
  WITH CHECK (nonprofit_id = current_setting('app.nonprofit_id', true));

CREATE POLICY tenant_isolation ON app.audit_events
  USING (nonprofit_id = current_setting('app.nonprofit_id', true))
  WITH CHECK (nonprofit_id = current_setting('app.nonprofit_id', true));

-- ---------------------------------------------------------------------------
-- Identity resolution happens before the caller's nonprofit is known, so RLS
-- would hide the staff row. This narrow SECURITY DEFINER function runs as the
-- owner and returns only the one staff record asked for.
-- ---------------------------------------------------------------------------

CREATE FUNCTION app.resolve_staff(p_staff_id text)
RETURNS TABLE (
  staff_id       text,
  nonprofit_id   text,
  nonprofit_name text,
  display_name   text,
  role           text,
  active         boolean
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = app, pg_temp
AS $$
  SELECT s.id, s.nonprofit_id, n.name, s.display_name, s.role, s.active
  FROM app.staff s
  JOIN app.nonprofits n ON n.id = s.nonprofit_id
  WHERE s.id = p_staff_id
$$;

-- ---------------------------------------------------------------------------
-- Least-privilege grants for the runtime role.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION app.resolve_staff(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_staff(text) TO app_runtime;

GRANT USAGE ON SCHEMA app TO app_runtime;
GRANT SELECT ON app.nonprofits, app.staff, app.participants, app.funds TO app_runtime;
-- PostgreSQL requires UPDATE privilege on at least one column to take a row
-- lock (SELECT ... FOR UPDATE). updated_at is the only fund column the runtime
-- may touch; allocation_cents stays immutable to it.
GRANT UPDATE (updated_at) ON app.funds TO app_runtime;
GRANT SELECT, INSERT ON app.assistance_requests, app.payments, app.audit_events TO app_runtime;
-- REQ-REQ-03: only lifecycle columns are writable; amount, fund, participant
-- and purpose cannot be changed by the runtime role at all.
GRANT UPDATE (status, decided_by, decided_at, decision_note, paid_at)
  ON app.assistance_requests TO app_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA app TO app_runtime;
