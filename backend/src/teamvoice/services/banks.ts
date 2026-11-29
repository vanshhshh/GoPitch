/** Admin-maintained fact bank and topic bank. The fact bank is the only source of claims. */
import { z } from "zod";
import { pool } from "../../lib/db";
import { FACT_CATEGORIES, POST_FORMATS } from "../constants";
import { audit, now } from "../db";
import { checkStyle } from "../safety/rules";

export const factSchema = z.object({
  category: z.enum(FACT_CATEGORIES),
  text: z.string().trim().min(10).max(600),
  source_note: z.string().trim().max(500).default(""),
  expires_at: z.coerce.date().nullable().optional(),
  active: z.boolean().default(true),
  is_placeholder: z.boolean().default(false),
});
export type FactInput = z.infer<typeof factSchema>;

export class BankError extends Error {}

export async function listFacts() {
  return (await pool.query("SELECT * FROM tv_fact_bank ORDER BY active DESC, created_at DESC")).rows;
}

export async function createFact(input: FactInput, actor: string) {
  const f = factSchema.parse(input);
  if (checkStyle(f.text).some((v) => v.code === "em_dash")) throw new BankError("Facts are quoted into posts, so they cannot contain em dashes.");
  const row = (
    await pool.query(
      `INSERT INTO tv_fact_bank (category, text, source_note, approved_by, expires_at, active, is_placeholder, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [f.category, f.text, f.source_note, actor, f.expires_at ?? null, f.active, f.is_placeholder, now()]
    )
  ).rows[0];
  await audit(actor, "fact_created", "fact", row.id);
  return row;
}

export async function updateFact(id: string, input: Partial<FactInput>, actor: string) {
  const f = factSchema.partial().parse(input);
  if (f.text && checkStyle(f.text).some((v) => v.code === "em_dash")) throw new BankError("Facts cannot contain em dashes.");
  const entries = Object.entries(f).filter(([, v]) => v !== undefined);
  if (!entries.length) return (await pool.query("SELECT * FROM tv_fact_bank WHERE id = $1", [id])).rows[0] ?? null;
  // Editing a fact re-approves it under the editor's name.
  const sets = [...entries.map(([k], i) => `${k} = $${i + 2}`), `approved_by = $${entries.length + 2}`].join(", ");
  const row = (await pool.query(`UPDATE tv_fact_bank SET ${sets} WHERE id = $1 RETURNING *`, [id, ...entries.map(([, v]) => v), actor])).rows[0];
  if (row) await audit(actor, "fact_updated", "fact", id, { fields: entries.map(([k]) => k) });
  return row ?? null;
}

export async function deleteFact(id: string, actor: string) {
  // Soft delete: posts keep their fact_ids for the audit trail.
  const row = (await pool.query("UPDATE tv_fact_bank SET active = false WHERE id = $1 RETURNING id", [id])).rows[0];
  if (row) await audit(actor, "fact_deactivated", "fact", id);
  return !!row;
}

export const topicSchema = z.object({
  theme: z.string().trim().min(3).max(200),
  angle: z.string().trim().min(3).max(500),
  format: z.enum(POST_FORMATS),
  active: z.boolean().default(true),
});
export type TopicInput = z.infer<typeof topicSchema>;

export async function listTopics() {
  return (await pool.query("SELECT * FROM tv_topics ORDER BY active DESC, format, created_at")).rows;
}

export async function createTopic(input: TopicInput, actor: string) {
  const t = topicSchema.parse(input);
  const row = (await pool.query("INSERT INTO tv_topics (theme, angle, format, active, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING *", [t.theme, t.angle, t.format, t.active, now()])).rows[0];
  await audit(actor, "topic_created", "topic", row.id);
  return row;
}

export async function updateTopic(id: string, input: Partial<TopicInput>, actor: string) {
  const t = topicSchema.partial().parse(input);
  const entries = Object.entries(t).filter(([, v]) => v !== undefined);
  if (!entries.length) return (await pool.query("SELECT * FROM tv_topics WHERE id = $1", [id])).rows[0] ?? null;
  const sets = entries.map(([k], i) => `${k} = $${i + 2}`).join(", ");
  const row = (await pool.query(`UPDATE tv_topics SET ${sets} WHERE id = $1 RETURNING *`, [id, ...entries.map(([, v]) => v)])).rows[0];
  if (row) await audit(actor, "topic_updated", "topic", id);
  return row ?? null;
}

export async function deleteTopic(id: string, actor: string) {
  const row = (await pool.query("UPDATE tv_topics SET active = false WHERE id = $1 RETURNING id", [id])).rows[0];
  if (row) await audit(actor, "topic_deactivated", "topic", id);
  return !!row;
}

export async function listAudit(limit = 100, before?: string) {
  return (
    await pool.query(`SELECT * FROM tv_audit_log WHERE ($2::bigint IS NULL OR id < $2) ORDER BY id DESC LIMIT $1`, [Math.min(limit, 500), before ?? null])
  ).rows;
}

const POST_COLUMNS = `p.id, p.member_id, p.format, p.body, p.first_comment, p.image_asset_id, p.status, p.scheduled_for, p.published_at,
  p.linkedin_post_urn, p.similarity_score, p.violations, p.error, p.attempts, p.next_attempt_at, p.first_comment_urn, p.first_comment_error,
  p.approved_by, p.created_at, p.updated_at, m.name AS member_name`;

export async function listPosts(filter: { memberId?: string; statuses?: string[]; limit?: number }) {
  return (
    await pool.query(
      `SELECT ${POST_COLUMNS} FROM tv_posts p JOIN tv_members m ON m.id = p.member_id
        WHERE ($1::text IS NULL OR p.member_id = $1) AND ($2::text[] IS NULL OR p.status = ANY($2))
        ORDER BY p.scheduled_for DESC LIMIT $3`,
      [filter.memberId ?? null, filter.statuses?.length ? filter.statuses : null, Math.min(filter.limit ?? 50, 200)]
    )
  ).rows;
}
