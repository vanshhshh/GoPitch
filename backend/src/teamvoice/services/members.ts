/** Members, their LinkedIn connection status, tokens and the trusted auto-post flag. */
import { pool, Queryable } from "../../lib/db";
import { TOKEN_REMINDER_DAYS_BEFORE_EXPIRY } from "../constants";
import { decryptSecret } from "../crypto";
import { audit, now } from "../db";

export interface Member {
  id: string;
  name: string;
  email: string;
  linkedin_person_urn: string | null;
  linkedin_name: string | null;
  slack_user_id: string | null;
  role_title: string;
  timezone: string;
  active: boolean;
  paused: boolean;
  trusted_autopost: boolean;
  posts_per_week_target: number;
  max_posts_per_day: number;
  created_at: Date;
}

export type ConnectionStatus = "not_connected" | "connected" | "expiring" | "expired" | "invalid";

export interface ConnectionInfo {
  status: ConnectionStatus;
  expiresAt: Date | null;
  daysLeft: number | null;
  connectedAt: Date | null;
}

export function connectionInfo(token: { expires_at: Date; invalid_at: Date | null; connected_at: Date } | null, at = now()): ConnectionInfo {
  if (!token) return { status: "not_connected", expiresAt: null, daysLeft: null, connectedAt: null };
  const msLeft = new Date(token.expires_at).getTime() - at.getTime();
  const daysLeft = Math.floor(msLeft / 86_400_000);
  let status: ConnectionStatus = "connected";
  if (token.invalid_at) status = "invalid";
  else if (msLeft <= 0) status = "expired";
  else if (daysLeft < TOKEN_REMINDER_DAYS_BEFORE_EXPIRY) status = "expiring";
  return { status, expiresAt: new Date(token.expires_at), daysLeft: Math.max(0, daysLeft), connectedAt: new Date(token.connected_at) };
}

export async function getMember(id: string, db: Queryable = pool): Promise<Member | null> {
  return (await db.query("SELECT * FROM tv_members WHERE id = $1", [id])).rows[0] ?? null;
}

export async function getMemberByEmail(email: string): Promise<Member | null> {
  return (await pool.query("SELECT * FROM tv_members WHERE lower(email) = lower($1)", [email])).rows[0] ?? null;
}

export async function getMemberBySlackId(slackUserId: string): Promise<Member | null> {
  return (await pool.query("SELECT * FROM tv_members WHERE slack_user_id = $1", [slackUserId])).rows[0] ?? null;
}

export async function getConnection(memberId: string): Promise<ConnectionInfo> {
  const token = (await pool.query("SELECT expires_at, invalid_at, connected_at FROM tv_linkedin_tokens WHERE member_id = $1", [memberId])).rows[0];
  return connectionInfo(token ?? null);
}

export async function listMembersWithStatus() {
  const rows = (
    await pool.query(
      `SELECT m.*, t.expires_at, t.invalid_at, t.connected_at,
              (SELECT count(*)::int FROM tv_posts p WHERE p.member_id = m.id AND p.status IN ('pending_approval','needs_human')) AS awaiting_approval,
              (SELECT count(*)::int FROM tv_posts p WHERE p.member_id = m.id AND p.status IN ('approved','scheduled')) AS queued,
              (SELECT count(*)::int FROM tv_posts p WHERE p.member_id = m.id AND p.status = 'failed') AS failed
         FROM tv_members m LEFT JOIN tv_linkedin_tokens t ON t.member_id = m.id
        ORDER BY m.name`
    )
  ).rows;
  return rows.map((r) => {
    const { expires_at, invalid_at, connected_at, ...member } = r;
    return { ...member, connection: connectionInfo(expires_at ? { expires_at, invalid_at, connected_at } : null) };
  });
}

export class TokenUnavailableError extends Error {}

/** Decrypted access token for publishing. Never log the return value. */
export async function getAccessToken(memberId: string): Promise<string> {
  const row = (await pool.query("SELECT access_token_enc, expires_at, invalid_at, connected_at FROM tv_linkedin_tokens WHERE member_id = $1", [memberId])).rows[0];
  const info = connectionInfo(row ?? null);
  if (!row || info.status === "expired" || info.status === "invalid") {
    throw new TokenUnavailableError(`LinkedIn is ${info.status.replace("_", " ")} for this member. Reconnect LinkedIn.`);
  }
  return decryptSecret(row.access_token_enc);
}

export async function markTokenInvalid(memberId: string) {
  await pool.query("UPDATE tv_linkedin_tokens SET invalid_at = $2 WHERE member_id = $1 AND invalid_at IS NULL", [memberId, now()]);
}

/**
 * HARD RULE: trusted auto-post turns itself off after any rejection or publishing error, so
 * an account never keeps auto-posting after something went wrong.
 */
export async function disableTrusted(memberId: string, reason: string) {
  const res = await pool.query("UPDATE tv_members SET trusted_autopost = false WHERE id = $1 AND trusted_autopost = true RETURNING id", [memberId]);
  if (res.rows.length) await audit("system", "trusted_autopost_disabled", "member", memberId, { reason });
}

export interface MemberInput {
  name: string;
  email: string;
  role_title: string;
  slack_user_id?: string | null;
  timezone?: string;
  posts_per_week_target?: number;
  max_posts_per_day?: number;
}

export async function createMember(input: MemberInput, actor: string): Promise<Member> {
  const row = (
    await pool.query(
      `INSERT INTO tv_members (name, email, role_title, slack_user_id, timezone, posts_per_week_target, max_posts_per_day, created_at)
       VALUES ($1, lower($2), $3, $4, $5, $6, $7, $8) RETURNING *`,
      [input.name, input.email, input.role_title, input.slack_user_id || null, input.timezone || "Asia/Kolkata", input.posts_per_week_target ?? 3, input.max_posts_per_day ?? 1, now()]
    )
  ).rows[0];
  await pool.query("INSERT INTO tv_voice_profiles (member_id) VALUES ($1) ON CONFLICT DO NOTHING", [row.id]);
  await audit(actor, "member_created", "member", row.id, { email: input.email });
  return row;
}

const EDITABLE = ["name", "role_title", "slack_user_id", "timezone", "active", "paused", "posts_per_week_target", "max_posts_per_day"] as const;
export type MemberPatch = Partial<Pick<Member, (typeof EDITABLE)[number]>>;

export async function updateMember(id: string, patch: MemberPatch, actor: string): Promise<Member | null> {
  const entries = Object.entries(patch).filter(([k, v]) => (EDITABLE as readonly string[]).includes(k) && v !== undefined);
  if (entries.length === 0) return getMember(id);
  const sets = entries.map(([k], i) => `${k} = $${i + 2}`).join(", ");
  const row = (await pool.query(`UPDATE tv_members SET ${sets} WHERE id = $1 RETURNING *`, [id, ...entries.map(([, v]) => v)])).rows[0];
  if (row) await audit(actor, "member_updated", "member", id, Object.fromEntries(entries));
  return row ?? null;
}

/** Admin-only (enforced by the route). Requires a connected account. */
export async function setTrusted(id: string, trusted: boolean, actor: string): Promise<Member | null> {
  const row = (await pool.query("UPDATE tv_members SET trusted_autopost = $2 WHERE id = $1 RETURNING *", [id, trusted])).rows[0];
  if (row) await audit(actor, trusted ? "trusted_autopost_enabled" : "trusted_autopost_disabled", "member", id);
  return row ?? null;
}
