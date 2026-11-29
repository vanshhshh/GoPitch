-- Team Voice: internal LinkedIn posting assistant for the GoPitch growth team.
-- Additive and idempotent. Touches only tv_* tables; no customer table is altered.
--
-- HARD RULES (see docs/teamvoice/SAFETY.md): official LinkedIn API with each member's own
-- OAuth consent only; every post approved by its author (or a revocable admin-granted
-- trusted flag); no automated engagement of any kind; claims only from tv_fact_bank.

CREATE TABLE IF NOT EXISTS tv_members (
  id                    TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name                  TEXT NOT NULL,
  email                 TEXT UNIQUE NOT NULL,
  linkedin_person_urn   TEXT UNIQUE,
  linkedin_name         TEXT,
  slack_user_id         TEXT UNIQUE,
  role_title            TEXT NOT NULL,           -- must be her real role at GoPitch
  timezone              TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  active                BOOLEAN NOT NULL DEFAULT true,
  paused                BOOLEAN NOT NULL DEFAULT false,
  trusted_autopost      BOOLEAN NOT NULL DEFAULT false, -- admin-only; auto-disabled on any rejection/error
  posts_per_week_target INTEGER NOT NULL DEFAULT 3 CHECK (posts_per_week_target BETWEEN 0 AND 10),
  max_posts_per_day     INTEGER NOT NULL DEFAULT 1 CHECK (max_posts_per_day BETWEEN 1 AND 2), -- hard cap 2 also enforced in code
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tv_linkedin_tokens (
  member_id             TEXT PRIMARY KEY REFERENCES tv_members(id) ON DELETE CASCADE,
  access_token_enc      TEXT NOT NULL,           -- AES-256-GCM, never logged
  expires_at            TIMESTAMPTZ NOT NULL,
  scopes                TEXT NOT NULL,
  connected_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  invalid_at            TIMESTAMPTZ,             -- set when LinkedIn answers 401
  reminder_sent_at      TIMESTAMPTZ,             -- day-50 re-auth DM
  expired_notice_sent_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS tv_oauth_states (
  state                 TEXT PRIMARY KEY,
  member_id             TEXT NOT NULL REFERENCES tv_members(id) ON DELETE CASCADE,
  csrf_hash             TEXT NOT NULL,
  expires_at            TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS tv_voice_profiles (
  member_id             TEXT PRIMARY KEY REFERENCES tv_members(id) ON DELETE CASCADE,
  persona_name          TEXT NOT NULL DEFAULT '',
  tone_description      TEXT NOT NULL DEFAULT '',
  favorite_words        TEXT[] NOT NULL DEFAULT '{}',
  emoji_habits          TEXT NOT NULL DEFAULT '',
  sentence_length       TEXT NOT NULL DEFAULT 'mixed' CHECK (sentence_length IN ('short','mixed','long')),
  never_say             TEXT[] NOT NULL DEFAULT '{}',
  signature_formats     TEXT[] NOT NULL DEFAULT '{}',
  sample_posts          TEXT[] NOT NULL DEFAULT '{}',
  confirmed             BOOLEAN NOT NULL DEFAULT false,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tv_fact_bank (
  id                    TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  category              TEXT NOT NULL CHECK (category IN ('customer_win','stat','product_update','lesson','story')),
  text                  TEXT NOT NULL,
  source_note           TEXT NOT NULL DEFAULT '',
  approved_by           TEXT NOT NULL,
  is_placeholder        BOOLEAN NOT NULL DEFAULT false,
  expires_at            TIMESTAMPTZ,
  active                BOOLEAN NOT NULL DEFAULT true,
  last_used_at          TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tv_topics (
  id                    TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  theme                 TEXT NOT NULL,
  angle                 TEXT NOT NULL,
  format                TEXT NOT NULL CHECK (format IN ('cold_email_autopsy','rating','behind_the_scenes','hot_take','poll','story','before_after')),
  active                BOOLEAN NOT NULL DEFAULT true,
  last_used_at          TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tv_image_assets (
  id                    TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  template              TEXT NOT NULL,
  png                   BYTEA NOT NULL,
  width                 INTEGER NOT NULL,
  height                INTEGER NOT NULL,
  alt_text              TEXT NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tv_posts (
  id                    TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  member_id             TEXT NOT NULL REFERENCES tv_members(id) ON DELETE CASCADE,
  topic_id              TEXT REFERENCES tv_topics(id) ON DELETE SET NULL,
  format                TEXT NOT NULL,
  fact_ids              TEXT[] NOT NULL DEFAULT '{}',
  body                  TEXT NOT NULL DEFAULT '',
  first_comment         TEXT NOT NULL DEFAULT '',
  image_asset_id        TEXT REFERENCES tv_image_assets(id) ON DELETE SET NULL,
  status                TEXT NOT NULL DEFAULT 'draft' CHECK (status IN
                          ('draft','needs_human','pending_approval','approved','scheduled','publishing','published','skipped','failed','rejected')),
  slot_date             DATE NOT NULL,           -- local posting day the slot belongs to
  slot_index            INTEGER NOT NULL DEFAULT 0,
  scheduled_for         TIMESTAMPTZ NOT NULL,
  approved_by           TEXT,
  approved_at           TIMESTAMPTZ,
  published_at          TIMESTAMPTZ,
  linkedin_post_urn     TEXT,
  idempotency_key       TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  claim_token           TEXT,
  claimed_at            TIMESTAMPTZ,
  attempts              INTEGER NOT NULL DEFAULT 0,
  next_attempt_at       TIMESTAMPTZ,
  generation_attempts   INTEGER NOT NULL DEFAULT 0,
  violations            JSONB NOT NULL DEFAULT '[]',
  first_comment_due_at  TIMESTAMPTZ,
  first_comment_urn     TEXT,
  first_comment_error   TEXT,
  first_comment_attempts INTEGER NOT NULL DEFAULT 0,
  approval_message_ts   TEXT,
  approval_channel      TEXT,
  similarity_score      REAL,
  error                 TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (member_id, slot_date, slot_index)
);
CREATE INDEX IF NOT EXISTS idx_tv_posts_status_due ON tv_posts(status, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_tv_posts_created ON tv_posts(created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tv_posts_linkedin_urn ON tv_posts(linkedin_post_urn) WHERE linkedin_post_urn IS NOT NULL;

CREATE TABLE IF NOT EXISTS tv_post_metrics (
  id                    TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  post_id               TEXT NOT NULL REFERENCES tv_posts(id) ON DELETE CASCADE,
  captured_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  impressions           INTEGER,
  reactions             INTEGER,
  comments              INTEGER,
  reposts               INTEGER,
  source                TEXT NOT NULL CHECK (source IN ('api','manual'))
);
CREATE INDEX IF NOT EXISTS idx_tv_post_metrics_post ON tv_post_metrics(post_id, captured_at DESC);

CREATE TABLE IF NOT EXISTS tv_engagement_pings (
  id                    TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  post_id               TEXT NOT NULL REFERENCES tv_posts(id) ON DELETE CASCADE,
  teammate_member_id    TEXT NOT NULL REFERENCES tv_members(id) ON DELETE CASCADE,
  suggested_comment     TEXT NOT NULL DEFAULT '',
  due_at                TIMESTAMPTZ NOT NULL,
  sent_at               TIMESTAMPTZ,
  status                TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','done','dismissed','failed')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (post_id, teammate_member_id)
);
CREATE INDEX IF NOT EXISTS idx_tv_pings_due ON tv_engagement_pings(status, due_at);

CREATE TABLE IF NOT EXISTS tv_profile_kits (
  member_id             TEXT PRIMARY KEY REFERENCES tv_members(id) ON DELETE CASCADE,
  headline              TEXT NOT NULL,
  about                 TEXT NOT NULL,
  featured_ideas        TEXT[] NOT NULL DEFAULT '{}',
  banner_concept        TEXT NOT NULL,
  experience_entry      TEXT NOT NULL,
  version               INTEGER NOT NULL DEFAULT 1,
  status                TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','completed')),
  completed_at          TIMESTAMPTZ,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tv_audit_log (
  id                    BIGSERIAL PRIMARY KEY,
  actor                 TEXT NOT NULL,
  action                TEXT NOT NULL,
  entity                TEXT NOT NULL,
  entity_id             TEXT,
  meta                  JSONB NOT NULL DEFAULT '{}',
  at                    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tv_audit_at ON tv_audit_log(at DESC);

CREATE TABLE IF NOT EXISTS tv_settings (
  key                   TEXT PRIMARY KEY,
  value                 JSONB NOT NULL,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tv_job_runs (
  job                   TEXT NOT NULL,
  run_key               TEXT NOT NULL,
  started_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (job, run_key)
);

CREATE TABLE IF NOT EXISTS tv_llm_usage (
  day                   DATE PRIMARY KEY,
  calls                 INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS tv_format_weights (
  format                TEXT PRIMARY KEY,
  weight                REAL NOT NULL DEFAULT 1.0,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
