/**
 * One scheduler tick. Called every 10 minutes by GitHub Actions (POST /internal/teamvoice/tick)
 * because Render free instances sleep and in-process cron would silently stop.
 *
 * Every step is idempotent and safe under concurrent ticks:
 *  - periodic jobs are claimed once per period in tv_job_runs (INSERT ... ON CONFLICT DO NOTHING)
 *  - drafts, posts, comments and pings are claimed with atomic UPDATE ... SKIP LOCKED
 * A failing step is logged and the remaining steps still run.
 */
import { pool } from "../../lib/db";
import { TOKEN_REMINDER_DAYS_BEFORE_EXPIRY } from "../constants";
import { tvConfig } from "../config";
import { claimJobRun, isGloballyPaused, now } from "../db";
import { isoWeekKey, localDateString, localParts } from "../scheduler";
import { runWeeklyReport, sendWeeklyMetricsPrompts } from "./analytics";
import { sendDuePings } from "./engagement";
import { generatePendingDrafts, planDay, planTargetDate } from "./generator";
import { isAutopilot } from "./autopilot";
import { createInviteLink } from "./linkedinAuth";
import { dmMember } from "./notify";
import { sendQuarterlyKitReminders } from "./profileKit";
import { postDueFirstComments, publishDuePosts } from "./publisher";

/** Day-50 re-auth reminder and expiry notice. Each fires once per token. */
export async function sendTokenReminders(): Promise<number> {
  const at = now();
  const soon = new Date(at.getTime() + TOKEN_REMINDER_DAYS_BEFORE_EXPIRY * 86_400_000);
  let sent = 0;
  const expiring = (
    await pool.query(
      `UPDATE tv_linkedin_tokens SET reminder_sent_at = $1
        WHERE reminder_sent_at IS NULL AND invalid_at IS NULL AND expires_at > $1 AND expires_at <= $2
        RETURNING member_id, expires_at`,
      [at, soon]
    )
  ).rows;
  for (const t of expiring) {
    const days = Math.max(1, Math.ceil((new Date(t.expires_at).getTime() - at.getTime()) / 86_400_000));
    const url = await createInviteLink(t.member_id);
    if (await dmMember(t.member_id, `Your LinkedIn connection for Team Voice expires in ${days} days. LinkedIn does not let us refresh it automatically, so please tap the button once to reconnect. That's all.`, { text: "Reconnect LinkedIn", url })) sent++;
  }
  const expired = (
    await pool.query(
      `UPDATE tv_linkedin_tokens SET expired_notice_sent_at = $1
        WHERE expired_notice_sent_at IS NULL AND (expires_at <= $1 OR invalid_at IS NOT NULL)
        RETURNING member_id`,
      [at]
    )
  ).rows;
  for (const t of expired) {
    const url = await createInviteLink(t.member_id);
    if (await dmMember(t.member_id, "Your LinkedIn connection for Team Voice has expired, so nothing will post for you until you reconnect. One tap does it.", { text: "Reconnect LinkedIn", url })) sent++;
  }
  return sent;
}

export interface TickResult {
  paused: boolean;
  steps: Record<string, unknown>;
  errors: Record<string, string>;
}

export async function runTick(): Promise<TickResult> {
  const result: TickResult = { paused: false, steps: {}, errors: {} };
  if (await isGloballyPaused()) {
    result.paused = true;
    return result;
  }
  const cfg = tvConfig();
  const at = now();
  const tz = cfg.schedule.timezone;
  const local = localParts(at, tz);
  const today = localDateString(at, tz);
  const week = isoWeekKey(today);

  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      result.steps[name] = await fn();
    } catch (err) {
      result.errors[name] = (err as Error).message;
      console.error(`[teamvoice] tick step ${name} failed:`, (err as Error).message);
    }
  };

  await step("publish", publishDuePosts);
  await step("firstComments", () => postDueFirstComments());
  await step("engagementPings", () => sendDuePings());
  await step("plan", async () => {
    const target = planTargetDate(at);
    return target ? { date: target, ...(await planDay(target)) } : { date: null };
  });
  await step("generate", () => generatePendingDrafts());
  await step("tokenReminders", async () => ((await claimJobRun("token-reminders", `${today}:${local.hour}`)) ? sendTokenReminders() : "already ran"));
  // Autopilot asks nothing of members beyond connecting: no numbers form, no kit reminders.
  const autopilot = await isAutopilot();
  await step("metricsPrompts", async () =>
    autopilot ? "off (autopilot)" : local.weekday === cfg.schedule.metricsFormWeekday && local.hour >= 16 && (await claimJobRun("metrics-form", week)) ? sendWeeklyMetricsPrompts() : "not due"
  );
  await step("weeklyReport", async () =>
    local.weekday === cfg.schedule.reportWeekday && local.hour >= 10 && (await claimJobRun("weekly-report", week)) ? (await runWeeklyReport()).posts : "not due"
  );
  await step("kitReminders", async () => {
    const quarter = `${local.year}-Q${Math.floor((local.month - 1) / 3) + 1}`;
    if (autopilot) return "off (autopilot)";
    return local.day <= 7 && local.hour >= 11 && (await claimJobRun("kit-refresh", quarter)) ? sendQuarterlyKitReminders() : "not due";
  });
  return result;
}
