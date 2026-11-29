/**
 * Engagement assistant. HUMAN IN THE LOOP ONLY.
 *
 * HARD RULES: Team Voice never likes, reacts, comments, reposts or connects on anyone's
 * behalf, and there is no engagement pod. After a post goes live it DMs 3-4 teammates
 * (rotating, so the same pairs do not keep showing up) a link plus an editable starting
 * point. Each teammate decides whether to engage and writes it herself on LinkedIn.
 * The reply assistant drafts replies she can copy; it posts nothing.
 */
import * as crypto from "crypto";
import { pool } from "../../lib/db";
import { tvConfig } from "../config";
import { audit, now } from "../db";
import { getLlm, parseJsonReply } from "../llm";
import { checkClaims, checkStyle } from "../safety/rules";
import { seededRandom, shuffle } from "../scheduler";
import { engagementPingBlocks } from "../slack/blocks";
import { postMessage } from "../slack/client";
import { isAutopilot } from "./autopilot";
import { getVoiceProfile } from "./voiceProfiles";

const PAIR_LOOKBACK_DAYS = 30;

export interface TeammateCandidate {
  id: string;
  pairCount: number;
  recentLoad: number;
}

/**
 * Picks `count` teammates, least-paired with this author first, then least busy, with a
 * seeded shuffle to break ties so the same pairs do not repeat.
 */
export function chooseTeammates(candidates: TeammateCandidate[], count: number, seed: string): string[] {
  const rand = seededRandom(seed);
  return shuffle(candidates, rand)
    .sort((a, b) => a.pairCount - b.pairCount || a.recentLoad - b.recentLoad)
    .slice(0, count)
    .map((c) => c.id);
}

export async function scheduleEngagementPings(postId: string, authorId: string, publishedAt: Date): Promise<number> {
  // Autopilot asks nothing of members, so no nudges. Engagement is never automated instead.
  if (await isAutopilot()) return 0;
  const cfg = tvConfig().schedule;
  const since = new Date(publishedAt.getTime() - PAIR_LOOKBACK_DAYS * 86_400_000);
  const weekAgo = new Date(publishedAt.getTime() - 7 * 86_400_000);
  const candidates = (
    await pool.query(
      `SELECT m.id,
              (SELECT count(*)::int FROM tv_engagement_pings e JOIN tv_posts p ON p.id = e.post_id
                WHERE e.teammate_member_id = m.id AND p.member_id = $1 AND e.created_at >= $2) AS "pairCount",
              (SELECT count(*)::int FROM tv_engagement_pings e WHERE e.teammate_member_id = m.id AND e.created_at >= $3) AS "recentLoad"
         FROM tv_members m
        WHERE m.active AND NOT m.paused AND m.id <> $1`,
      [authorId, since, weekAgo]
    )
  ).rows as TeammateCandidate[];
  if (candidates.length === 0) return 0;

  const rand = seededRandom(postId);
  const count = Math.min(candidates.length, rand() < 0.5 ? 3 : 4);
  const chosen = chooseTeammates(candidates, count, postId);
  const span = Math.max(0, cfg.engagementMaxDelayMin - cfg.engagementMinDelayMin);
  let created = 0;
  for (const teammateId of chosen) {
    const dueAt = new Date(publishedAt.getTime() + (cfg.engagementMinDelayMin + rand() * span) * 60_000);
    const res = await pool.query(
      `INSERT INTO tv_engagement_pings (post_id, teammate_member_id, due_at, created_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (post_id, teammate_member_id) DO NOTHING RETURNING id`,
      [postId, teammateId, dueAt, now()]
    );
    created += res.rows.length;
  }
  return created;
}

const SUGGEST_SYSTEM = `You suggest a short LinkedIn comment one colleague could leave on another colleague's post.
It is only a starting point she will rewrite. 1-2 sentences, specific to the post, in her voice. Add a genuine thought or question, not praise.
Never use em dashes. Never say "great post", "so true", "love this", "well said", or anything generic. No hashtags, no links, no numbers that are not in the post.
Reply with JSON: {"comment": string}`;

async function suggestComment(post: { body: string }, teammateId: string): Promise<string> {
  const fallback = "What part of this surprised you most? Write one specific reaction in your own words.";
  try {
    const profile = await getVoiceProfile(teammateId);
    const reply = await getLlm().generate({
      system: SUGGEST_SYSTEM,
      prompt: `Her voice: ${profile?.tone_description ?? "friendly and specific"}\n\nThe post:\n${post.body}`,
      json: true,
      temperature: 0.8,
      maxTokens: 300,
    });
    const comment = String(parseJsonReply<{ comment?: string }>(reply).comment ?? "").trim();
    const violations = [...checkStyle(comment, profile?.never_say ?? []), ...checkClaims(comment, [{ id: "post", text: post.body }])];
    if (!comment || violations.length || /https?:\/\//.test(comment)) return fallback;
    return comment.slice(0, 500);
  } catch {
    return fallback;
  }
}

/** Sends due pings. The ping is visible on her dashboard even if Slack is unavailable. */
export async function sendDuePings(limit = 10): Promise<{ sent: number }> {
  const at = now();
  const marker = crypto.randomUUID();
  const claimed = (
    await pool.query(
      `UPDATE tv_engagement_pings SET status = 'sent', sent_at = $1, suggested_comment = $2
        WHERE id IN (SELECT id FROM tv_engagement_pings WHERE status = 'pending' AND due_at <= $1 ORDER BY due_at LIMIT $3 FOR UPDATE SKIP LOCKED)
          AND status = 'pending'
        RETURNING id, post_id, teammate_member_id`,
      [at, `pending:${marker}`, limit]
    )
  ).rows;

  for (const ping of claimed) {
    const ctx = (
      await pool.query(
        `SELECT p.body, p.linkedin_post_urn, a.name AS author_name, t.slack_user_id
           FROM tv_posts p JOIN tv_members a ON a.id = p.member_id JOIN tv_members t ON t.id = $2
          WHERE p.id = $1`,
        [ping.post_id, ping.teammate_member_id]
      )
    ).rows[0];
    const suggestion = await suggestComment(ctx, ping.teammate_member_id);
    await pool.query("UPDATE tv_engagement_pings SET suggested_comment = $2 WHERE id = $1", [ping.id, suggestion]);
    if (ctx.slack_user_id && ctx.linkedin_post_urn) {
      await postMessage(
        ctx.slack_user_id,
        `${ctx.author_name} just posted on LinkedIn`,
        engagementPingBlocks({ pingId: ping.id, authorName: ctx.author_name, postUrn: ctx.linkedin_post_urn, suggestion })
      );
    }
  }
  return { sent: claimed.length };
}

export async function resolvePing(pingId: string, memberId: string, status: "done" | "dismissed"): Promise<boolean> {
  const res = await pool.query(
    "UPDATE tv_engagement_pings SET status = $3 WHERE id = $1 AND teammate_member_id = $2 AND status = 'sent' RETURNING id",
    [pingId, memberId, status]
  );
  if (res.rows.length) await audit(`member:${memberId}`, `ping_${status}`, "engagement_ping", pingId);
  return res.rows.length === 1;
}

export async function listMyPings(memberId: string) {
  return (
    await pool.query(
      `SELECT e.id, e.suggested_comment, e.status, e.sent_at, p.linkedin_post_urn, p.body, a.name AS author_name
         FROM tv_engagement_pings e JOIN tv_posts p ON p.id = e.post_id JOIN tv_members a ON a.id = p.member_id
        WHERE e.teammate_member_id = $1 AND e.status = 'sent'
        ORDER BY e.sent_at DESC LIMIT 20`,
      [memberId]
    )
  ).rows;
}

const REPLY_SYSTEM = `You draft replies a person could post to comments on her own LinkedIn post. She will edit and post them herself.
Each reply: 1-3 sentences, warm, specific to that comment, in her voice. No em dashes. No links. No numbers or claims beyond what her post says.
No "thanks for sharing", "great point", or other stock replies. Reply with JSON: {"replies": string[]} in the same order as the comments.`;

/** Drafts replies to comments she pastes in. Returns text only; nothing is posted. */
export async function draftReplies(memberId: string, comments: string[], postBody: string): Promise<{ comment: string; reply: string; warnings: string[] }[]> {
  const profile = await getVoiceProfile(memberId);
  const reply = await getLlm().generate({
    system: REPLY_SYSTEM,
    prompt: `Her voice: ${profile?.tone_description ?? "friendly, specific"}\n\nHer post:\n${postBody || "(not provided)"}\n\nComments:\n${comments.map((c, i) => `${i + 1}. ${c}`).join("\n")}`,
    json: true,
    temperature: 0.7,
  });
  const replies = parseJsonReply<{ replies?: unknown[] }>(reply).replies ?? [];
  return comments.map((comment, i) => {
    const text = String(replies[i] ?? "").trim();
    const warnings = [...checkStyle(text, profile?.never_say ?? []), ...checkClaims(text, [{ id: "post", text: `${postBody} ${comment}` }])].map((v) => v.message);
    return { comment, reply: text, warnings };
  });
}
