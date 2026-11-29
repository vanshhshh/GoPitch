/**
 * Autopilot: the admin-chosen mode where a member's only task is connecting LinkedIn.
 *
 * When autopilot is on:
 *  - connecting LinkedIn (from an admin-issued link) gives her a distinct auto persona if she
 *    has no confirmed voice profile, and turns on trusted auto-post for her account
 *  - drafts that pass every safety check publish at their slot without a click; she gets a
 *    Slack heads-up with Skip/Edit but does not have to act
 *  - member chores are off: teammate engagement nudges, the weekly numbers form and the
 *    quarterly profile-kit reminder
 *
 * Still true in autopilot (HARD RULES): official API with her own OAuth consent; fact-bank-only
 * claims; similarity, cadence, quiet-hour and style checks; drafts that fail checks never
 * publish; trusted auto-post still switches off after a publishing error or an explicit
 * rejection; nothing ever likes, comments or connects on anyone's behalf.
 */
import { pool } from "../../lib/db";
import { AUTO_PERSONAS } from "../autoPersonas";
import { audit, now } from "../db";
import { getConnection } from "./members";
import { getVoiceProfile, saveVoiceProfile } from "./voiceProfiles";

export async function isAutopilot(): Promise<boolean> {
  const row = (await pool.query("SELECT value FROM tv_settings WHERE key = 'autopilot'")).rows[0];
  return row?.value === true;
}

/** Gives her the least-used persona, unless she already has a confirmed profile. */
export async function ensureAutoVoiceProfile(memberId: string): Promise<void> {
  const existing = await getVoiceProfile(memberId);
  if (existing?.confirmed && existing.persona_name) return;
  const used = new Map<string, number>(
    (await pool.query("SELECT persona_name, count(*)::int AS n FROM tv_voice_profiles WHERE confirmed GROUP BY persona_name")).rows.map((r) => [r.persona_name, r.n])
  );
  const persona = [...AUTO_PERSONAS].sort((a, b) => (used.get(a.persona_name) ?? 0) - (used.get(b.persona_name) ?? 0))[0]!;
  await saveVoiceProfile(memberId, persona, { confirmed: true, actor: "system:autopilot" });
}

/** Makes one connected member fully automatic. */
export async function activateAutopilotFor(memberId: string): Promise<boolean> {
  if ((await getConnection(memberId)).status === "not_connected") return false;
  await ensureAutoVoiceProfile(memberId);
  const res = await pool.query("UPDATE tv_members SET trusted_autopost = true WHERE id = $1 AND active AND NOT trusted_autopost RETURNING id", [memberId]);
  if (res.rows.length) await audit("system:autopilot", "trusted_autopost_enabled", "member", memberId);
  return true;
}

/**
 * Creates a one-time connect link. The admin gets the link plus a ready-to-send message that
 * says plainly what connecting means (so connecting is informed consent) and sends it herself;
 * with `dm` the same message is also DM'd on Slack.
 */
export async function sendConnectInvite(memberId: string, actor: string, opts: { dm?: boolean } = {}): Promise<{ url: string; message: string; dmSent: boolean }> {
  const { createInviteLink } = await import("./linkedinAuth");
  const { dmMember } = await import("./notify");
  const member = (await pool.query("SELECT name, posts_per_week_target FROM tv_members WHERE id = $1", [memberId])).rows[0];
  if (!member) throw new Error("Member not found.");
  const url = await createInviteLink(memberId);
  const auto = await isAutopilot();
  const text = auto
    ? `Hi ${member.name.split(" ")[0]}! Connect your LinkedIn to Team Voice. After that you don't need to do anything else: it will publish posts about GoPitch on your LinkedIn automatically, about ${member.posts_per_week_target} a week, on weekdays between 8am and 8pm IST, using only approved facts. You'll get a Slack heads-up before each post with a Skip button, and you can ask an admin to pause you any time. The link works once and expires in 7 days.`
    : `Hi ${member.name.split(" ")[0]}! Connect your LinkedIn to Team Voice. It drafts posts about GoPitch in your voice and nothing is published until you approve it in Slack. The link works once and expires in 7 days.`;
  const dmSent = opts.dm ? await dmMember(memberId, text, { text: "Connect LinkedIn", url }) : false;
  await audit(actor, "connect_invite_created", "member", memberId, { dmSent });
  return { url, message: `${text}\n\n${url}`, dmSent };
}

export async function setAutopilot(enabled: boolean, actor: string): Promise<{ activated: number }> {
  await pool.query(
    `INSERT INTO tv_settings (key, value, updated_at) VALUES ('autopilot', $1::jsonb, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [JSON.stringify(enabled), now()]
  );
  await audit(actor, enabled ? "autopilot_on" : "autopilot_off", "settings", "autopilot");
  let activated = 0;
  if (enabled) {
    const members = (await pool.query("SELECT m.id FROM tv_members m JOIN tv_linkedin_tokens t ON t.member_id = m.id WHERE m.active")).rows;
    for (const m of members) if (await activateAutopilotFor(m.id)) activated++;
  } else {
    // Off means every post needs its author's approval again.
    const rows = (await pool.query("UPDATE tv_members SET trusted_autopost = false WHERE trusted_autopost RETURNING id")).rows;
    for (const r of rows) await audit(actor, "trusted_autopost_disabled", "member", r.id, { reason: "autopilot turned off" });
  }
  return { activated };
}
