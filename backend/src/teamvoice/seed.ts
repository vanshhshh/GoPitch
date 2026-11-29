/** Applies SEED_* data idempotently. Used by scripts/teamvoiceSeed.ts and the tests. */
import { pool } from "../lib/db";
import { now } from "./db";
import { SEED_FACTS, SEED_MEMBERS, SEED_TOPICS } from "./seedData";
import { saveVoiceProfile } from "./services/voiceProfiles";

export async function seedTeamVoice(): Promise<{ members: number; facts: number; topics: number }> {
  let members = 0;
  for (const m of SEED_MEMBERS) {
    const row = (
      await pool.query(
        `INSERT INTO tv_members (name, email, role_title, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [m.name, m.email, m.role_title, now()]
      )
    ).rows[0];
    if (!row) continue;
    members++;
    await saveVoiceProfile(row.id, m.profile, { confirmed: true, actor: "seed" });
  }
  let facts = 0;
  for (const f of SEED_FACTS) {
    const res = await pool.query(
      `INSERT INTO tv_fact_bank (category, text, source_note, approved_by, is_placeholder, created_at)
       SELECT $1, $2, 'PLACEHOLDER: replace with a real, sourced fact before go-live', 'seed', true, $3
        WHERE NOT EXISTS (SELECT 1 FROM tv_fact_bank WHERE text = $2) RETURNING id`,
      [f.category, f.text, now()]
    );
    facts += res.rows.length;
  }
  let topics = 0;
  for (const t of SEED_TOPICS) {
    const res = await pool.query(
      `INSERT INTO tv_topics (theme, angle, format, created_at) SELECT $1, $2, $3, $4
        WHERE NOT EXISTS (SELECT 1 FROM tv_topics WHERE angle = $2) RETURNING id`,
      [t.theme, t.angle, t.format, now()]
    );
    topics += res.rows.length;
  }
  return { members, facts, topics };
}
