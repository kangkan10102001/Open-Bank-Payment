-- services/payment-service/migrations/001_initial.sql
-- Open Banking Payment Integration — Initial Schema
-- Run with: psql $DATABASE_URL -f 001_initial.sql

BEGIN;

-- ─── Clients ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS clients (
    id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name        TEXT NOT NULL,
    email       TEXT UNIQUE NOT NULL,
    client_key  TEXT UNIQUE NOT NULL,
    scopes      TEXT[] DEFAULT ARRAY['payments'],
    active      BOOLEAN DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ
);

-- ─── OAuth2 Consents ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS oauth_consents (
    id          BIGSERIAL PRIMARY KEY,
    state       TEXT UNIQUE NOT NULL,
    client_id   TEXT REFERENCES clients(id),
    token_hash  TEXT NOT NULL,
    scope       TEXT NOT NULL,
    expires_at  TIMESTAMPTZ NOT NULL,
    revoked_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_consents_client ON oauth_consents(client_id);
CREATE INDEX IF NOT EXISTS idx_consents_token  ON oauth_consents(token_hash);

-- ─── Payments ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS payments (
    id              TEXT PRIMARY KEY,
    client_id       TEXT NOT NULL REFERENCES clients(id),
    amount          BIGINT NOT NULL CHECK (amount > 0),      -- in minor units (pence)
    currency        CHAR(3) NOT NULL DEFAULT 'GBP',
    creditor_iban   TEXT NOT NULL,
    creditor_name   TEXT NOT NULL,
    reference       TEXT NOT NULL,
    end_to_end_ref  TEXT,
    bank_ref        TEXT,
    status          TEXT NOT NULL DEFAULT 'PENDING'
                      CHECK (status IN ('PENDING','PROCESSING','SETTLED','FAILED','CANCELLED')),
    failure_reason  TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_payments_client    ON payments(client_id);
CREATE INDEX IF NOT EXISTS idx_payments_status    ON payments(status);
CREATE INDEX IF NOT EXISTS idx_payments_created   ON payments(created_at DESC);

-- ─── Payouts ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS payouts (
    id              TEXT PRIMARY KEY,
    client_id       TEXT NOT NULL REFERENCES clients(id),
    batch_id        TEXT,
    amount          BIGINT NOT NULL CHECK (amount > 0),
    currency        CHAR(3) NOT NULL DEFAULT 'GBP',
    beneficiary_iban TEXT NOT NULL,
    beneficiary_name TEXT NOT NULL,
    reference       TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'PENDING'
                      CHECK (status IN ('PENDING','PROCESSING','PAID','FAILED','CANCELLED')),
    bank_ref        TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_payouts_client  ON payouts(client_id);
CREATE INDEX IF NOT EXISTS idx_payouts_batch   ON payouts(batch_id);

-- ─── Webhooks ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS webhooks (
    id          TEXT PRIMARY KEY,
    client_id   TEXT NOT NULL REFERENCES clients(id),
    url         TEXT NOT NULL,
    events      JSONB NOT NULL DEFAULT '[]',
    description TEXT,
    active      BOOLEAN DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id          TEXT PRIMARY KEY,
    webhook_id  TEXT NOT NULL REFERENCES webhooks(id),
    client_id   TEXT NOT NULL,
    event_id    TEXT NOT NULL,
    event       TEXT NOT NULL,
    url         TEXT NOT NULL,
    status_code INT,
    attempt     INT NOT NULL DEFAULT 1,
    success     BOOLEAN NOT NULL DEFAULT FALSE,
    error       TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_deliveries_webhook ON webhook_deliveries(webhook_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_event   ON webhook_deliveries(event_id);

-- ─── Audit Log (append-only) ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_log (
    id            BIGSERIAL PRIMARY KEY,
    actor         TEXT NOT NULL,
    action        TEXT NOT NULL,
    resource_type TEXT,
    resource_id   TEXT,
    metadata      JSONB DEFAULT '{}',
    result        TEXT,
    ip            INET,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Prevent updates and deletes — audit log is immutable
CREATE OR REPLACE RULE audit_log_no_update AS ON UPDATE TO audit_log DO INSTEAD NOTHING;
CREATE OR REPLACE RULE audit_log_no_delete AS ON DELETE TO audit_log DO INSTEAD NOTHING;

CREATE INDEX IF NOT EXISTS idx_audit_actor    ON audit_log(actor);
CREATE INDEX IF NOT EXISTS idx_audit_resource ON audit_log(resource_type, resource_id);
CREATE INDEX IF NOT EXISTS idx_audit_created  ON audit_log(created_at DESC);

COMMIT;
