/**
 * Daily planning and draft generation.
 *
 * planDay(): once per local posting day (claimed in tv_job_runs), decide who posts, at what
 * staggered time and in which format (no two accounts share a format while formats remain),
 * and insert empty draft rows. The (member, slot_date, slot_index) unique key makes this
 * safe under concurrent ticks.
 *
 * generatePendingDrafts(): claims a few empty drafts per tick (SKIP LOCKED) and writes them.
 * Each draft goes through the safety pipeline; violations are fed back to the model for up
 * to TEAMVOICE_MAX_REGENERATIONS more attempts, otherwise the draft is parked as needs_human
 * for her to fix. Nothing generated here is ever published without approval.
 */
import * as crypto from "crypto";
import { pool } from "../../lib/db";
import { POST_FORMATS, PostFormat } from "../constants";
import { tvConfig } from "../config";
import { audit, claimJobRun, now } from "../db";
import { getLlm, LlmError, parseJsonReply } from "../llm";
import { loadRecentPosts, runSafetyChecks } from "../safety/pipeline";
import { FactLike } from "../safety/rules";
import {
  addDays,
  assignFormats,
  effectiveDailyCap,
  isPostingDay,
  localDateString,
  planSlots,
  seededRandom,
  shouldPostOn,
  weekStart,
  WindowConfig,
  zonedTimeToUtc,
} from "../scheduler";
import { assertTransition, PostStatus } from "../stateMachine";
import { createImageAsset, themeFor } from "./images";
import { isAutopilot } from "./autopilot";
import { notifyAdmins, sendOrRefreshApprovalCard } from "./notify";
import { FORMAT_FACT_CATEGORIES, generationPrompt, PromptFact } from "./prompts";
import { getVoiceProfile } from "./voiceProfiles";

const IMAGE_FORMATS: PostFormat[] = ["rating", "before_after", "hot_take"];
const GENERATION_LEASE_MS = 10 * 60 * 1000;

export function windowConfig(): WindowConfig {
  const s = tvConfig().schedule;
  return { timezone: s.timezone, quietStartHour: s.quietStartHour, quietEndHour: s.quietEndHour, allowWeekends: s.allowWeekends };
}

/** The posting day to plan right now: tomorrow after the plan hour, otherwise today (catch-up). */
export function planTargetDate(at: Date): string | null {
  const cfg = tvConfig().schedule;
  const win = windowConfig();
  const today = localDateString(at, cfg.timezone);
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: cfg.timezone, hour: "2-digit", hourCycle: "h23" }).format(at));
  if (hour >= cfg.planHour) {
    const tomorrow = addDays(today, 1);
    return isPostingDay(tomorrow, win) ? tomorrow : null;
  }
  return isPostingDay(today, win) && hour < cfg.quietEndHour - 1 ? today : null;
}

export async function planDay(dateStr: string, opts: { force?: boolean } = {}): Promise<{ planned: number; skipped: boolean }> {
  if (!opts.force && !(await claimJobRun("plan", dateStr))) return { planned: 0, skipped: true };
  const cfg = tvConfig();
  const win = windowConfig();
  const dayStart = new Date(`${dateStr}T00:00:00Z`);

  const members = (
    await pool.query(
      `SELECT m.id, m.posts_per_week_target, m.max_posts_per_day
         FROM tv_members m
         JOIN tv_linkedin_tokens t ON t.member_id = m.id AND t.invalid_at IS NULL AND t.expires_at > $1
         JOIN tv_voice_profiles v ON v.member_id = m.id AND v.confirmed = true
        WHERE m.active AND NOT m.paused`,
      [new Date(dayStart.getTime() + 86_400_000)]
    )
  ).rows as { id: string; posts_per_week_target: number; max_posts_per_day: number }[];

  const monday = weekStart(dateStr);
  const weekCounts = new Map<string, number>(
    (
      await pool.query(
        `SELECT member_id, count(*)::int AS n FROM tv_posts
          WHERE slot_date >= $1 AND slot_date < $2 AND status NOT IN ('skipped','rejected','failed')
          GROUP BY member_id`,
        [monday, dateStr]
      )
    ).rows.map((r) => [r.member_id, r.n])
  );

  const chosen = members.filter((m) =>
    shouldPostOn({ memberId: m.id, dateStr, weeklyTarget: m.posts_per_week_target, postsThisWeek: weekCounts.get(m.id) ?? 0, window: win, seed: "tv-cadence" })
  );
  if (chosen.length === 0) return { planned: 0, skipped: false };

  const slots = planSlots({ memberIds: chosen.map((m) => m.id), dateStr, window: win, maxJitterMinutes: cfg.schedule.maxJitterMinutes, seed: "tv-slots" });
  const weights = Object.fromEntries((await pool.query("SELECT format, weight FROM tv_format_weights")).rows.map((r) => [r.format, Number(r.weight)]));
  const lastFormats = Object.fromEntries(
    (
      await pool.query(
        `SELECT DISTINCT ON (member_id) member_id, format FROM tv_posts WHERE member_id = ANY($1) ORDER BY member_id, slot_date DESC, created_at DESC`,
        [chosen.map((m) => m.id)]
      )
    ).rows.map((r) => [r.member_id, r.format])
  );
  const formats = assignFormats({ memberIds: chosen.map((m) => m.id), weights, lastFormatByMember: lastFormats, seed: `tv-formats:${dateStr}` });

  let planned = 0;
  const halfWindowMs = ((win.quietEndHour - win.quietStartHour) * 3_600_000) / 2;
  const windowEnd = zonedTimeToUtc(dateStr, win.quietEndHour, 0, win.timezone).getTime();
  for (const m of chosen) {
    const first = slots.get(m.id)!.getTime();
    const remainingWeek = m.posts_per_week_target - (weekCounts.get(m.id) ?? 0);
    const count = Math.min(effectiveDailyCap(m.max_posts_per_day), Math.max(1, remainingWeek));
    for (let i = 0; i < count; i++) {
      // A second daily slot sits half a window after the first, or before it if that would
      // fall past the window's end.
      let at = new Date(first + i * halfWindowMs);
      if (at.getTime() >= windowEnd) at = new Date(first - halfWindowMs);
      const res = await pool.query(
        `INSERT INTO tv_posts (member_id, format, status, slot_date, slot_index, scheduled_for, created_at, updated_at)
         VALUES ($1, $2, 'draft', $3, $4, $5, $6, $6) ON CONFLICT (member_id, slot_date, slot_index) DO NOTHING RETURNING id`,
        [m.id, formats.get(m.id), dateStr, i, at, now()]
      );
      planned += res.rows.length;
    }
  }
  await audit("system", "day_planned", "plan", dateStr, { planned, members: chosen.length });
  return { planned, skipped: false };
}

/** Claims up to `limit` empty drafts (lease-based, SKIP LOCKED) and generates them. */
export async function generatePendingDrafts(limit = tvConfig().generation.perTick): Promise<{ generated: number; needsHuman: number }> {
  const token = crypto.randomUUID();
  const claimed = (
    await pool.query(
      `UPDATE tv_posts SET claim_token = $1, claimed_at = $2
        WHERE id IN (
          SELECT id FROM tv_posts
           WHERE status = 'draft' AND (claimed_at IS NULL OR claimed_at < $3)
           ORDER BY scheduled_for LIMIT $4 FOR UPDATE SKIP LOCKED)
          AND status = 'draft' AND (claimed_at IS NULL OR claimed_at < $3)
        RETURNING id`,
      [token, now(), new Date(now().getTime() - GENERATION_LEASE_MS), limit]
    )
  ).rows as { id: string }[];

  let generated = 0;
  let needsHuman = 0;
  for (const { id } of claimed) {
    try {
      const outcome = await generateForPost(id, { claimToken: token });
      if (outcome === "pending_approval") generated++;
      else if (outcome === "needs_human") needsHuman++;
    } catch (err) {
      // LLM outage or budget: release the lease so a later tick retries.
      await pool.query("UPDATE tv_posts SET claim_token = NULL, claimed_at = NULL WHERE id = $1 AND claim_token = $2", [id, token]);
      console.error(`[teamvoice] generation for ${id} deferred:`, (err as Error).message);
      if (err instanceof LlmError && err.kind === "budget_exhausted") break;
    }
  }
  return { generated, needsHuman };
}

async function pickTopic(format: PostFormat, seed: string) {
  const rows = (
    await pool.query(
      `SELECT * FROM tv_topics WHERE active ORDER BY (format = $1) DESC, last_used_at NULLS FIRST, created_at LIMIT 5`,
      [format]
    )
  ).rows;
  if (rows.length === 0) return null;
  const sameFormat = rows.filter((r) => r.format === format);
  const pool_ = sameFormat.length ? sameFormat : rows;
  return pool_[Math.floor(seededRandom(seed)() * Math.min(pool_.length, 3))];
}

async function pickFacts(format: PostFormat, allowPlaceholders: boolean): Promise<(PromptFact & FactLike)[]> {
  const rows = (
    await pool.query(
      `SELECT id, category, text, is_placeholder FROM tv_fact_bank
        WHERE active AND (expires_at IS NULL OR expires_at > $1) AND ($2 OR NOT is_placeholder)
        ORDER BY (category = ANY($3)) DESC, last_used_at NULLS FIRST, created_at
        LIMIT 3`,
      [now(), allowPlaceholders, FORMAT_FACT_CATEGORIES[format]]
    )
  ).rows;
  return rows;
}

interface GeneratedDraft {
  body?: string;
  first_comment?: string;
  fact_ids_used?: string[];
  image_title?: string;
}

export type GenerationOutcome = "pending_approval" | "needs_human" | "lost_claim";

/**
 * Writes the draft for one post. Used by the planner queue and by "Regenerate" (which first
 * moves the post back to draft). Returns the resulting status.
 */
export async function generateForPost(postId: string, opts: { claimToken?: string; humanHint?: string } = {}): Promise<GenerationOutcome> {
  const cfg = tvConfig();
  const post = (await pool.query("SELECT * FROM tv_posts WHERE id = $1", [postId])).rows[0];
  if (!post || post.status !== "draft") return "lost_claim";
  const member = (await pool.query("SELECT * FROM tv_members WHERE id = $1", [post.member_id])).rows[0];
  const profile = await getVoiceProfile(post.member_id);
  if (!member || !profile) return "lost_claim";

  let format: PostFormat = (POST_FORMATS as readonly string[]).includes(post.format) ? post.format : "story";
  const topic = await pickTopic(format, `${postId}:${post.generation_attempts}`);
  if (topic) format = topic.format;
  const facts = await pickFacts(format, cfg.generation.allowPlaceholderFacts);
  const recentPosts = await loadRecentPosts(postId);
  const recentHooks = recentPosts.slice(-12).map((p) => p.text.split("\n")[0]!.slice(0, 140));
  const llm = getLlm();

  let previousViolations: string[] = [];
  let last: { body: string; firstComment: string; factIds: string[]; imageTitle: string; violations: { code: string; message: string }[]; score: number } | null = null;
  const maxAttempts = 1 + Math.max(0, cfg.generation.maxRegenerations);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { system, prompt } = generationPrompt({
      memberName: member.name,
      roleTitle: member.role_title,
      profile,
      format,
      topic: topic ? { theme: topic.theme, angle: topic.angle } : { theme: "fundraising outreach", angle: "one specific thing she learned this week" },
      facts,
      gopitchLink: cfg.gopitchLink,
      recentHooks,
      previousViolations,
      humanHint: opts.humanHint,
    });
    let draft: GeneratedDraft;
    try {
      draft = parseJsonReply<GeneratedDraft>(await llm.generate({ system, prompt, json: true }));
    } catch (err) {
      if (err instanceof LlmError && err.kind === "bad_response") {
        previousViolations = ["Your reply was not the JSON object requested."];
        continue;
      }
      throw err;
    }
    const candidate = {
      body: String(draft.body ?? "").trim(),
      firstComment: String(draft.first_comment ?? "").trim(),
      factIdsUsed: Array.isArray(draft.fact_ids_used) ? draft.fact_ids_used.map(String) : [],
    };
    const result = runSafetyChecks(candidate, {
      facts,
      neverSay: profile.never_say,
      gopitchLink: cfg.gopitchLink,
      similarityThreshold: cfg.generation.similarityThreshold,
      allowPlaceholderFacts: cfg.generation.allowPlaceholderFacts,
      recentPosts,
    });
    last = { body: candidate.body, firstComment: candidate.firstComment, factIds: candidate.factIdsUsed, imageTitle: String(draft.image_title ?? ""), violations: result.violations, score: result.similarityScore };
    if (result.ok) break;
    previousViolations = result.violations.map((v) => v.message);
  }

  const ok = !!last && last.violations.length === 0;
  const next: PostStatus = ok ? "pending_approval" : "needs_human";
  assertTransition("draft", next);

  let imageId: string | null = null;
  if (ok && cfg.generation.imagesEnabled && IMAGE_FORMATS.includes(format) && last!.imageTitle) {
    try {
      imageId = await createImageAsset({ template: "card", title: last!.imageTitle, subtitle: member.name, theme: themeFor(member.id), altText: last!.imageTitle });
    } catch (err) {
      console.error("[teamvoice] image card failed, posting text only:", (err as Error).message);
    }
  }

  const updated = await pool.query(
    `UPDATE tv_posts SET body = $2, first_comment = $3, fact_ids = $4, violations = $5, similarity_score = $6, status = $7,
        topic_id = $8, format = $9, image_asset_id = $10, generation_attempts = generation_attempts + 1,
        claim_token = NULL, claimed_at = NULL, error = NULL, updated_at = $11
      WHERE id = $1 AND status = 'draft' AND ($12::text IS NULL OR claim_token = $12)
      RETURNING id`,
    [
      postId,
      last?.body ?? "",
      last?.firstComment ?? "",
      last?.factIds ?? [],
      JSON.stringify(last?.violations ?? [{ code: "banned_phrase", message: "The model never returned a usable draft." }]),
      last?.score ?? null,
      next,
      topic?.id ?? null,
      format,
      imageId,
      now(),
      opts.claimToken ?? null,
    ]
  );
  if (updated.rows.length === 0) return "lost_claim";

  if (ok) {
    if (topic) await pool.query("UPDATE tv_topics SET last_used_at = $2 WHERE id = $1", [topic.id, now()]);
    if (last!.factIds.length) await pool.query("UPDATE tv_fact_bank SET last_used_at = $2 WHERE id = ANY($1)", [last!.factIds, now()]);
  }
  await audit("system", ok ? "draft_generated" : "draft_needs_human", "post", postId, { format, violations: last?.violations.map((v) => v.code) ?? [] });
  if (!ok && (await isAutopilot())) {
    // Autopilot asks nothing of members: a draft that fails the checks never posts and goes to
    // the admins (edit it in the Admin queue or let the slot pass).
    await notifyAdmins(`Team Voice: a draft for ${member.name} failed the safety checks after every retry and will not post. It is in Admin, Queue.`);
  } else {
    await sendOrRefreshApprovalCard(postId);
  }
  return next as GenerationOutcome;
}
