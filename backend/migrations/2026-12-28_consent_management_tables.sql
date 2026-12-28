-- Consent Management + Lead Manager + Landing Page tables
--   Extracted from server.js runtime DDL so Supabase has the full schema
--   (previously only created on first boot via CREATE TABLE IF NOT EXISTS).
--   All statements here are idempotent — safe to re-run.
-- ═════════════════════════════════════════════════════════════════════════════

-- ── Consent webhook events (the Consent Management log) ──────────────────────
CREATE TABLE IF NOT EXISTS consent_webhook_events (
  id                       BIGSERIAL PRIMARY KEY,
  data_fiduciary_id        TEXT,
  data_principal_id        TEXT,
  notice_id                TEXT,
  reference_id             TEXT,
  business_process_name    TEXT,
  business_process_code    TEXT,
  business_process_version INTEGER,
  status                   TEXT,
  consent_status           TEXT,
  selected_language        TEXT,
  resource_type            TEXT,
  submitted_consents       JSONB NOT NULL DEFAULT '[]',
  dprm_link                TEXT,
  inserted_at_src          TIMESTAMPTZ,
  updated_at_src           TIMESTAMPTZ,
  raw_payload              JSONB NOT NULL DEFAULT '{}',
  received_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE consent_webhook_events ADD COLUMN IF NOT EXISTS business_processes TEXT;
ALTER TABLE consent_webhook_events ADD COLUMN IF NOT EXISTS lead_origin        TEXT;
ALTER TABLE consent_webhook_events ADD COLUMN IF NOT EXISTS payload_history    TEXT;
CREATE INDEX IF NOT EXISTS idx_cwe_reference_id ON consent_webhook_events(reference_id);
CREATE INDEX IF NOT EXISTS idx_cwe_received_at  ON consent_webhook_events(received_at DESC);

-- Legacy IDfy-only event table — kept for back-compat
CREATE TABLE IF NOT EXISTS idfy_consent_events (
  id             BIGSERIAL PRIMARY KEY,
  event_type     TEXT,
  lead_ref       TEXT,
  notice_id      TEXT,
  consent_status TEXT,
  raw_payload    JSONB NOT NULL DEFAULT '{}',
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Leads (the Lead Manager table) ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS leads (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT,
  phone         TEXT,
  country_code  TEXT,
  state         TEXT,
  city          TEXT,
  source        TEXT,
  form_interest TEXT,
  remarks       TEXT,
  stage         TEXT DEFAULT 'New',
  owner         TEXT DEFAULT 'Unassigned',
  score         INTEGER DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE leads ADD COLUMN IF NOT EXISTS reference_id TEXT;
CREATE INDEX IF NOT EXISTS idx_leads_phone        ON leads(phone);
CREATE INDEX IF NOT EXISTS idx_leads_email        ON leads(email);
CREATE INDEX IF NOT EXISTS idx_leads_reference_id ON leads(reference_id);
CREATE INDEX IF NOT EXISTS idx_leads_created_at   ON leads(created_at DESC);

-- ── Consent Fields catalogue (configured under Extension → IDfy) ─────────────
CREATE TABLE IF NOT EXISTS consent_fields (
  id          TEXT PRIMARY KEY,
  key         TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  type        TEXT NOT NULL DEFAULT 'text',
  required    BOOLEAN NOT NULL DEFAULT false,
  active      BOOLEAN NOT NULL DEFAULT true,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Extension / vendor configuration (IDfy + custom partners) ────────────────
--   extra JSONB carries V2 multi-notice fields (version, multiNotices[], metadata)
CREATE TABLE IF NOT EXISTS ext_vendor_config (
  vendor_key           TEXT PRIMARY KEY,
  account_id           TEXT NOT NULL DEFAULT '',
  api_key              TEXT NOT NULL DEFAULT '',
  notice_id            TEXT NOT NULL DEFAULT '',
  data_principal_field TEXT NOT NULL DEFAULT '',
  business_processes   JSONB NOT NULL DEFAULT '[]',
  logic_rules          JSONB NOT NULL DEFAULT '[]',
  extra                JSONB NOT NULL DEFAULT '{}',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Limited-View field mappings (per-username column allow-lists) ────────────
CREATE TABLE IF NOT EXISTS limited_view_mappings (
  id          SERIAL PRIMARY KEY,
  username    TEXT NOT NULL,
  section     TEXT NOT NULL CHECK (section IN ('am', 'lm')),
  fields      JSONB NOT NULL DEFAULT '[]',
  active      BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(username, section)
);
