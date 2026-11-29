-- Team Voice autopilot: admin-issued LinkedIn connect links (members need no GoPitch login).
-- Additive and idempotent.
ALTER TABLE tv_oauth_states ADD COLUMN IF NOT EXISTS via_invite BOOLEAN NOT NULL DEFAULT false;
