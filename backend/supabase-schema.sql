-- Run this entire file in your Supabase SQL Editor (one paste, one run)

CREATE TABLE IF NOT EXISTS mets_pricing (
  field TEXT PRIMARY KEY,
  value TEXT DEFAULT '0'
);

CREATE TABLE IF NOT EXISTS mets_pools (
  pool  TEXT PRIMARY KEY,
  label TEXT,
  total DOUBLE PRECISION DEFAULT 0
);

CREATE TABLE IF NOT EXISTS mets_channels (
  pool    TEXT,
  channel TEXT,
  balance DOUBLE PRECISION DEFAULT 0,
  PRIMARY KEY (pool, channel)
);

CREATE TABLE IF NOT EXISTS mets_wa_region_balances (
  pool     TEXT NOT NULL,
  region   TEXT NOT NULL,
  category TEXT NOT NULL,
  balance  DOUBLE PRECISION DEFAULT 0,
  PRIMARY KEY (pool, region, category)
);

CREATE TABLE IF NOT EXISTS mets_sms_type_balances (
  pool     TEXT NOT NULL,
  sms_type TEXT NOT NULL,
  balance  DOUBLE PRECISION DEFAULT 0,
  PRIMARY KEY (pool, sms_type)
);

CREATE TABLE IF NOT EXISTS mets_audit_logs (
  id          BIGSERIAL PRIMARY KEY,
  ts          BIGINT DEFAULT extract(epoch from now())::bigint,
  action      TEXT,
  pool        TEXT,
  channel     TEXT,
  region      TEXT,
  category    TEXT,
  amount      DOUBLE PRECISION,
  reason      TEXT,
  notes       TEXT,
  details     TEXT,
  description TEXT,
  user_name   TEXT DEFAULT 'Hemant Bhadoria',
  department  TEXT DEFAULT 'Admin',
  ip          TEXT,
  status      TEXT DEFAULT 'Success'
);

CREATE TABLE IF NOT EXISTS mets_transit (
  id               BIGSERIAL PRIMARY KEY,
  job_id           TEXT UNIQUE NOT NULL,
  ts               BIGINT DEFAULT extract(epoch from now())::bigint,
  feature          TEXT,
  channel          TEXT,
  region           TEXT,
  category         TEXT,
  sms_type         TEXT,
  requested_amount DOUBLE PRECISION DEFAULT 0,
  held_amount      DOUBLE PRECISION DEFAULT 0,
  credits_held     DOUBLE PRECISION DEFAULT 0,
  source_breakdown JSONB DEFAULT '{}',
  status           TEXT DEFAULT 'held',
  pingback_ts      BIGINT,
  pingback_status  TEXT
);

CREATE TABLE IF NOT EXISTS mets_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '{}'
);

-- Generic key/value store backing the Admin Settings module (CRM, Account Setup,
-- Security, etc.) — one row per settings row-card, keyed by "<section>::<row name>".
CREATE TABLE IF NOT EXISTS admin_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- ── Day Planner: My Day tasks ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS dp_tasks (
  id                   TEXT PRIMARY KEY,             -- 'tk_...'
  title                TEXT NOT NULL,
  description          TEXT DEFAULT '',
  time                 TEXT DEFAULT '',               -- free-text 'HH:MM'
  start_date           DATE NOT NULL,
  expected_close_date  DATE,
  status               TEXT NOT NULL DEFAULT 'Me',    -- Me | At Product | In Dev | ... | Closed | custom
  closed_date          DATE,
  assignee             TEXT DEFAULT '',
  task_state           TEXT NOT NULL DEFAULT 'Open',  -- Open | Hold | Closed — separate from `status` (Task Owner)
  order_index          INTEGER,                        -- manual drag-and-drop priority among open tasks; NULL = unset, falls back to creation order
  notes                TEXT DEFAULT '',                 -- freeform ongoing notes, separate from the initial description
  comments              JSONB DEFAULT '[]',              -- [{id, ts, author, text}, ...]
  created_at           TIMESTAMPTZ DEFAULT now(),
  updated_at           TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE dp_tasks ADD COLUMN IF NOT EXISTS assignee TEXT DEFAULT '';
ALTER TABLE dp_tasks ADD COLUMN IF NOT EXISTS task_state TEXT NOT NULL DEFAULT 'Open';
ALTER TABLE dp_tasks ADD COLUMN IF NOT EXISTS order_index INTEGER;
ALTER TABLE dp_tasks ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT '';
ALTER TABLE dp_tasks ADD COLUMN IF NOT EXISTS comments JSONB DEFAULT '[]';

-- Custom statuses the user has added via the "+ Add new status…" option.
CREATE TABLE IF NOT EXISTS dp_custom_statuses (
  name TEXT PRIMARY KEY
);

-- Assignees the user has added via the "+ Add new assignee…" option (independent
-- of dp_custom_statuses — a separate, unrelated list).
CREATE TABLE IF NOT EXISTS dp_custom_assignees (
  name TEXT PRIMARY KEY
);

-- Audit log: one row per create/change/delete on a My Day task or Team Tracker
-- item, newest first. Mirrors wf_log's shape/replace-on-save pattern.
CREATE TABLE IF NOT EXISTS dp_audit_log (
  id      BIGSERIAL PRIMARY KEY,
  ts      BIGINT NOT NULL,      -- epoch millis
  action  TEXT NOT NULL,        -- short label, e.g. 'Task created'
  detail  TEXT NOT NULL         -- full human-readable sentence
);

-- ── Team Tracker: manually tracked external-team items ───────────────────────
CREATE TABLE IF NOT EXISTS dp_tracker_items (
  id         TEXT PRIMARY KEY,                       -- 'tr_...'
  title      TEXT NOT NULL,
  team       TEXT DEFAULT 'Other Team',
  status     TEXT NOT NULL DEFAULT 'Pending',         -- Pending | In Progress | Blocked | Done
  due_date   DATE,
  notes      TEXT DEFAULT '',
  assignee   TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE dp_tracker_items ADD COLUMN IF NOT EXISTS assignee TEXT DEFAULT '';

-- ── Workflow Builder: workflows ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wf_workflows (
  id         TEXT PRIMARY KEY,                       -- 'wf_...'
  name       TEXT NOT NULL,
  trigger    TEXT NOT NULL,                           -- Task Added | Task Status Changed | Task Closed | Task Moved to Team
  active     BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Ordered steps per workflow.
CREATE TABLE IF NOT EXISTS wf_steps (
  id          TEXT PRIMARY KEY,                       -- 'st_...'
  workflow_id TEXT NOT NULL REFERENCES wf_workflows(id) ON DELETE CASCADE,
  step_order  INTEGER NOT NULL,                        -- drives execution order + drag-drop position
  type        TEXT NOT NULL,                           -- Add Follow-up Task | Set Status To | Set Expected Closure (+days) | Wait (days) | Show Notification
  detail      TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_wf_steps_workflow ON wf_steps(workflow_id, step_order);

-- Automation activity log ("Show Notification" runs).
CREATE TABLE IF NOT EXISTS wf_log (
  id      BIGSERIAL PRIMARY KEY,
  ts      BIGINT NOT NULL,                             -- epoch millis
  message TEXT NOT NULL
);

-- Paused "Wait" runs awaiting resume.
CREATE TABLE IF NOT EXISTS wf_pending_runs (
  id              TEXT PRIMARY KEY,                    -- 'pend_...'
  workflow_id     TEXT NOT NULL REFERENCES wf_workflows(id) ON DELETE CASCADE,
  workflow_name   TEXT NOT NULL,                        -- snapshot, survives a rename/delete of the workflow
  task_id         TEXT,                                 -- dp_tasks.id that triggered the run, if any
  resume_at       DATE NOT NULL,
  next_step_index INTEGER NOT NULL
);

-- ── Manage Accounts / Account Setup ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS acct_accounts (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  account_manager TEXT DEFAULT '',
  vertical        TEXT DEFAULT '',
  package         TEXT DEFAULT '',
  plan            TEXT DEFAULT '',
  associate_spoc  TEXT DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'On-Boarded',   -- On-Boarded | In-Process | Churned | Deleted
  created_by      TEXT DEFAULT 'NA',
  data            JSONB NOT NULL DEFAULT '{}',           -- full ea_data blob: account details, limits, planOverrides, addons
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE SEQUENCE IF NOT EXISTS acct_id_seq START WITH 9000;

-- ── Webhooks / Manage Connector ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wh_webhooks (
  id         TEXT PRIMARY KEY,
  display_id TEXT NOT NULL,
  name       TEXT NOT NULL,
  module     TEXT DEFAULT '',
  vendor     TEXT DEFAULT '',
  triggers   TEXT[] NOT NULL DEFAULT '{}',
  active     BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT DEFAULT 'NA',
  data       JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE SEQUENCE IF NOT EXISTS wh_id_seq START WITH 1000;

-- ── Redacto Consent Management webhook events ────────────────────────────────
CREATE TABLE IF NOT EXISTS redacto_consent_events (
  id            BIGSERIAL PRIMARY KEY,
  event_type    TEXT NOT NULL,
  channel       TEXT,
  contact_ref   TEXT,
  consent_status TEXT,
  workspace_id  TEXT,
  raw_payload   JSONB NOT NULL DEFAULT '{}',
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Consent Management — Processing Logic rules ──────────────────────────────
CREATE TABLE IF NOT EXISTS consent_logic_rules (
  id         TEXT PRIMARY KEY,
  field_key  TEXT NOT NULL,
  operator   TEXT NOT NULL,
  value      TEXT NOT NULL DEFAULT '',
  active     BOOLEAN NOT NULL DEFAULT true,
  scope      JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Seed pools ────────────────────────────────────────────────────────────────
INSERT INTO mets_pools (pool, label, total) VALUES
  ('unallocated',   'Unallocated',   0),
  ('allocated',     'Allocated',     0),
  ('committed',     'Committed',     0),
  ('complementary', 'Complementary', 0),
  ('testing',       'Testing',       0)
ON CONFLICT (pool) DO NOTHING;

-- ── Seed default pricing ──────────────────────────────────────────────────────
INSERT INTO mets_pricing (field, value) VALUES
  ('Email (CPM)',                   '0'),
  ('SMS Domestic (CPS)',            '0'),
  ('SMS International (CPS)',       '0'),
  ('WhatsApp Service (CPS)',        '0'),
  ('WhatsApp Marketing (CPS)',      '0'),
  ('WhatsApp Utility (CPS)',        '0'),
  ('WhatsApp Authentication (CPS)', '0'),
  ('Niaa (CPS)',                    '0'),
  ('Mio AI Guide (CPS)',            '0'),
  ('Mio AI Voice Cost Per Pulse',   '0'),
  ('Mio AI Coach (CPS)',            '0')
ON CONFLICT (field) DO NOTHING;

-- ── Seed channels (4 pools × 7 channels) ─────────────────────────────────────
INSERT INTO mets_channels (pool, channel, balance)
SELECT p.pool, c.channel, 0
FROM (VALUES ('allocated'),('committed'),('complementary'),('testing')) AS p(pool)
CROSS JOIN (VALUES ('email'),('sms'),('whatsapp'),('niaa'),('guide'),('voice'),('coach')) AS c(channel)
ON CONFLICT (pool, channel) DO NOTHING;

-- ═════════════════════════════════════════════════════════════════════════════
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
