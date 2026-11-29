/**
 * Analytics loop. The self-serve LinkedIn API gives personal accounts little or no post
 * analytics, so the primary source is manual: each member logs impressions / reactions /
 * comments / reposts weekly (Slack modal or dashboard). Rows from any API-available source
 * use source='api'. The weekly report feeds learned weights back into format rotation.
 */
import { z } from "zod";
import { pool } from "../../lib/db";
import { POST_FORMATS } from "../constants";
import { tvConfig } from "../config";
import { audit, now } from "../db";
import { esc, formatLabel, metricsPromptBlocks, textBlocks } from "../slack/blocks";
import { postMessage } from "../slack/client";

export const metricsSchema = z.object({
  impressions: z.number().int().min(0).max(100_000_000).nullable().optional(),
  reactions: z.number().int().min(0).max(10_000_000).nullable().optional(),
  comments: z.number().int().min(0).max(10_000_000).nullable().optional(),
  reposts: z.number().int().min(0).max(10_000_000).nullable().optional(),
});
export type MetricsInput = z.infer<typeof metricsSchema>;

export class MetricsError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function recordMetrics(postId: string, actor: { memberId: string | null; isAdmin: boolean; label: string }, input: MetricsInput, source: "manual" | "api" = "manual") {
  const m = metricsSchema.parse(input);
  const post = (await pool.query("SELECT member_id, status FROM tv_posts WHERE id = $1", [postId])).rows[0];
  if (!post) throw new MetricsError("Post not found.", 404);
  if (post.status !== "published") throw new MetricsError("Metrics can only be logged for published posts.", 409);
  if (post.member_id !== actor.memberId && !actor.isAdmin) throw new MetricsError("You can only log numbers for your own posts.", 403);
  if ([m.impressions, m.reactions, m.comments, m.reposts].every((v) => v === null || v === undefined)) return null;
  const row = (
    await pool.query(
      `INSERT INTO tv_post_metrics (post_id, captured_at, impressions, reactions, comments, reposts, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [postId, now(), m.impressions ?? null, m.reactions ?? null, m.comments ?? null, m.reposts ?? null, source]
    )
  ).rows[0];
  await audit(actor.label, "metrics_recorded", "post", postId, { source });
  return row;
}

export async function publishedPostsForMember(memberId: string, days = 7) {
  return (
    await pool.query(
      `SELECT id, body, published_at, format FROM tv_posts WHERE member_id = $1 AND status = 'published' AND published_at >= $2 ORDER BY published_at`,
      [memberId, new Date(now().getTime() - days * 86_400_000)]
    )
  ).rows;
}

/** Friday DM with a "Log my numbers" button (opens the metrics modal). */
export async function sendWeeklyMetricsPrompts(): Promise<number> {
  const members = (await pool.query("SELECT id, slack_user_id FROM tv_members WHERE active AND slack_user_id IS NOT NULL")).rows;
  let sent = 0;
  for (const m of members) {
    const posts = await publishedPostsForMember(m.id);
    if (posts.length === 0) continue;
    if (await postMessage(m.slack_user_id, "Log this week's LinkedIn numbers", metricsPromptBlocks(posts.length))) sent++;
  }
  return sent;
}

interface PostStat {
  id: string;
  member_name: string;
  format: string;
  hook: string;
  impressions: number | null;
  reactions: number;
  comments: number;
  reposts: number;
}

export interface WeeklyReport {
  periodStart: string;
  periodEnd: string;
  posts: number;
  withMetrics: number;
  byPerson: { name: string; posts: number; avgImpressions: number | null; avgEngagements: number }[];
  byFormat: { format: string; posts: number; avgImpressions: number | null; avgEngagements: number }[];
  topHooks: { hook: string; name: string; engagements: number }[];
  suggestions: string[];
  weights: Record<string, number>;
}

const engagements = (p: PostStat) => p.reactions + p.comments * 3 + p.reposts * 4;
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export async function buildWeeklyReport(days = 7): Promise<WeeklyReport> {
  const end = now();
  const start = new Date(end.getTime() - days * 86_400_000);
  const stats = (
    await pool.query(
      `SELECT p.id, m.name AS member_name, p.format, split_part(p.body, E'\\n', 1) AS hook,
              lm.impressions, COALESCE(lm.reactions, 0) AS reactions, COALESCE(lm.comments, 0) AS comments, COALESCE(lm.reposts, 0) AS reposts,
              (lm.post_id IS NOT NULL) AS has_metrics
         FROM tv_posts p JOIN tv_members m ON m.id = p.member_id
         LEFT JOIN LATERAL (SELECT * FROM tv_post_metrics x WHERE x.post_id = p.id ORDER BY captured_at DESC LIMIT 1) lm ON true
        WHERE p.status = 'published' AND p.published_at >= $1 AND p.published_at < $2`,
      [start, end]
    )
  ).rows as (PostStat & { has_metrics: boolean })[];
  const measured = stats.filter((s) => s.has_metrics);

  const group = (key: (s: PostStat) => string) => {
    const map = new Map<string, PostStat[]>();
    for (const s of stats) map.set(key(s), [...(map.get(key(s)) ?? []), s]);
    return map;
  };
  const summarize = (items: (PostStat & { has_metrics?: boolean })[]) => {
    const m = items.filter((i) => i.has_metrics);
    const imps = m.map((i) => i.impressions).filter((v): v is number => v !== null);
    return { posts: items.length, avgImpressions: imps.length ? Math.round(avg(imps)) : null, avgEngagements: Math.round(avg(m.map(engagements)) * 10) / 10 };
  };

  const byPerson = [...group((s) => s.member_name)].map(([name, items]) => ({ name, ...summarize(items) })).sort((a, b) => b.avgEngagements - a.avgEngagements);
  const byFormat = [...group((s) => s.format)].map(([format, items]) => ({ format, ...summarize(items) })).sort((a, b) => b.avgEngagements - a.avgEngagements);
  const topHooks = measured
    .sort((a, b) => engagements(b) - engagements(a))
    .slice(0, 3)
    .map((s) => ({ hook: s.hook.slice(0, 160), name: s.member_name, engagements: engagements(s) }));

  // Learned weights: a format's engagement relative to the team average, smoothed toward 1
  // by sample size and clamped to [0.5, 2] so no format disappears or dominates.
  const overall = avg(measured.map(engagements));
  const weights: Record<string, number> = {};
  const current = Object.fromEntries((await pool.query("SELECT format, weight FROM tv_format_weights")).rows.map((r) => [r.format, Number(r.weight)]));
  for (const format of POST_FORMATS) {
    const items = measured.filter((s) => s.format === format);
    const prev = current[format] ?? 1;
    if (!items.length || overall <= 0) {
      weights[format] = Math.round(prev * 100) / 100;
      continue;
    }
    const ratio = avg(items.map(engagements)) / overall;
    const confidence = Math.min(1, items.length / 5);
    const target = 1 + (ratio - 1) * confidence;
    weights[format] = Math.round(Math.min(2, Math.max(0.5, prev * 0.5 + target * 0.5)) * 100) / 100;
  }

  const suggestions: string[] = [];
  if (stats.length && measured.length < stats.length) suggestions.push(`${stats.length - measured.length} of ${stats.length} posts have no numbers yet. Log them so the rotation can learn.`);
  if (byFormat[0] && byFormat[0].avgEngagements > 0) suggestions.push(`${formatLabel(byFormat[0].format)} led this week. It gets a little more weight in next week's rotation.`);
  const unused = POST_FORMATS.filter((f) => !stats.some((s) => s.format === f));
  if (unused.length) suggestions.push(`Not tried this week: ${unused.map(formatLabel).join(", ")}.`);
  const weak = byFormat.filter((f) => f.posts >= 2 && f.avgEngagements < overall * 0.6);
  for (const f of weak) suggestions.push(`${formatLabel(f.format)} underperformed. Try a sharper first line rather than dropping it.`);

  return {
    periodStart: start.toISOString().slice(0, 10),
    periodEnd: end.toISOString().slice(0, 10),
    posts: stats.length,
    withMetrics: measured.length,
    byPerson,
    byFormat,
    topHooks,
    suggestions,
    weights,
  };
}

export async function saveFormatWeights(weights: Record<string, number>) {
  for (const [format, weight] of Object.entries(weights)) {
    await pool.query(
      `INSERT INTO tv_format_weights (format, weight, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (format) DO UPDATE SET weight = EXCLUDED.weight, updated_at = EXCLUDED.updated_at`,
      [format, weight, now()]
    );
  }
}

export function reportText(r: WeeklyReport): string {
  const lines = [
    `*Team Voice weekly report* (${r.periodStart} to ${r.periodEnd})`,
    `${r.posts} posts published, ${r.withMetrics} with numbers logged.`,
    "",
    "*By person* (avg impressions · avg weighted engagements)",
    ...r.byPerson.map((p) => `• ${esc(p.name)}: ${p.posts} posts · ${p.avgImpressions ?? "n/a"} · ${p.avgEngagements}`),
    "",
    "*By format*",
    ...r.byFormat.map((f) => `• ${formatLabel(f.format)}: ${f.posts} posts · ${f.avgImpressions ?? "n/a"} · ${f.avgEngagements}`),
  ];
  if (r.topHooks.length) lines.push("", "*Top hooks*", ...r.topHooks.map((h) => `• "${esc(h.hook)}" (${esc(h.name)})`));
  if (r.suggestions.length) lines.push("", "*Suggestions*", ...r.suggestions.map((s) => `• ${esc(s)}`));
  return lines.join("\n");
}

export async function runWeeklyReport(): Promise<WeeklyReport> {
  const report = await buildWeeklyReport();
  await saveFormatWeights(report.weights);
  const channel = tvConfig().slack.reportChannel;
  if (channel) await postMessage(channel, "Team Voice weekly report", textBlocks(reportText(report).slice(0, 2900)));
  await audit("system", "weekly_report", "report", report.periodEnd, { posts: report.posts, weights: report.weights });
  return report;
}
