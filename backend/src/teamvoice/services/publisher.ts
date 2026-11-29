/**
 * Publishes approved posts through the official LinkedIn Posts API.
 *
 * Concurrency: posts are claimed with one atomic UPDATE ... WHERE id IN (SELECT ... FOR
 * UPDATE SKIP LOCKED) AND status IN (...) RETURNING, which moves them to `publishing` with a
 * fresh claim token. Two ticks can never claim the same post, and every later write is
 * guarded by that claim token. The daily cap is re-checked under a per-member advisory lock.
 *
 * Idempotency: each post has an idempotency_key; a post is created on LinkedIn at most once
 * per claim. A claim that goes stale (process died mid-call) is NOT retried, because the post
 * may already be live: it is marked failed for a human to check. Network errors with no
 * response are treated the same way.
 *
 * HARD RULES: only approved posts (or trusted auto-post accounts) publish; nothing outside
 * the posting window; at most max_posts_per_day per account (hard cap 2); the global kill
 * switch and per-member pause stop everything.
 */
import * as crypto from "crypto";
import { pool, withUserLock } from "../../lib/db";
import { tvConfig } from "../config";
import { audit, now } from "../db";
import { createComment, createPost, LinkedInApiError, uploadImage } from "../linkedin/client";
import { addDays, effectiveDailyCap, isWithinPostingWindow, localDateString, nextWindowOpening, zonedTimeToUtc } from "../scheduler";
import { scheduleEngagementPings } from "./engagement";
import { windowConfig } from "./generator";
import { getImageAsset } from "./images";
import { createInviteLink } from "./linkedinAuth";
import { disableTrusted, getAccessToken, markTokenInvalid, TokenUnavailableError } from "./members";
import { dmMember, notifyAdmins, sendOrRefreshApprovalCard } from "./notify";

export interface PublishSummary {
  autoApproved: number;
  published: number;
  deferred: number;
  retrying: number;
  failed: number;
  staleFailed: number;
}

/** Exponential backoff for retryable publish errors: 2, 4, 8 ... minutes, capped at 1 hour. */
export function publishBackoffMs(attempts: number, retryAfterMs: number | null): number {
  if (retryAfterMs !== null) return Math.max(retryAfterMs, 60_000);
  return Math.min(2 ** Math.max(1, attempts) * 60_000, 3_600_000);
}

/** Trusted accounts skip the human click once their slot arrives; their drafts passed every check. */
async function autoApproveTrusted(at: Date): Promise<number> {
  const rows = (
    await pool.query(
      `UPDATE tv_posts p SET status = 'approved', approved_by = 'system:trusted_autopost', approved_at = $1, updated_at = $1
         FROM tv_members m
        WHERE m.id = p.member_id AND m.trusted_autopost AND m.active AND NOT m.paused
          AND p.status = 'pending_approval' AND p.scheduled_for <= $1 AND p.violations = '[]'::jsonb
        RETURNING p.id`,
      [at]
    )
  ).rows as { id: string }[];
  for (const r of rows) await audit("system:trusted_autopost", "post_auto_approved", "post", r.id);
  return rows.length;
}

/** Claims that outlived the lease: the outcome on LinkedIn is unknown, so never auto-retry. */
async function failStaleClaims(at: Date): Promise<number> {
  const cutoff = new Date(at.getTime() - tvConfig().publish.staleClaimMinutes * 60_000);
  const rows = (
    await pool.query(
      `UPDATE tv_posts SET status = 'failed', claim_token = NULL, updated_at = $2,
              error = 'Publishing was interrupted, so it may or may not be live. Check her LinkedIn profile before requeueing.'
        WHERE status = 'publishing' AND claimed_at < $1 RETURNING id, member_id`,
      [cutoff, at]
    )
  ).rows as { id: string; member_id: string }[];
  for (const r of rows) {
    await disableTrusted(r.member_id, "publish interrupted");
    await audit("system", "publish_stale_claim_failed", "post", r.id);
    await sendOrRefreshApprovalCard(r.id);
  }
  return rows.length;
}

async function claimDuePosts(at: Date, limit: number, token: string) {
  return (
    await pool.query(
      `UPDATE tv_posts SET status = 'publishing', claim_token = $1, claimed_at = $2, attempts = attempts + 1, updated_at = $2
        WHERE id IN (
          SELECT p.id FROM tv_posts p JOIN tv_members m ON m.id = p.member_id
           WHERE p.status IN ('approved','scheduled') AND p.scheduled_for <= $2
             AND (p.next_attempt_at IS NULL OR p.next_attempt_at <= $2)
             AND m.active AND NOT m.paused
           ORDER BY p.scheduled_for LIMIT $3
           FOR UPDATE OF p SKIP LOCKED)
          AND status IN ('approved','scheduled')
        RETURNING *`,
      [token, at, limit]
    )
  ).rows;
}

export async function publishDuePosts(): Promise<PublishSummary> {
  const at = now();
  const cfg = tvConfig();
  const summary: PublishSummary = { autoApproved: 0, published: 0, deferred: 0, retrying: 0, failed: 0, staleFailed: 0 };
  summary.staleFailed = await failStaleClaims(at);
  const win = windowConfig();
  if (!isWithinPostingWindow(at, win)) return summary; // quiet hours: nothing goes out
  summary.autoApproved = await autoApproveTrusted(at);

  const token = crypto.randomUUID();
  const claimed = await claimDuePosts(at, cfg.publish.perTick, token);
  for (const post of claimed) {
    const result = await withUserLock("tv-publish", post.member_id, async (client) => {
      const member = (await client.query("SELECT * FROM tv_members WHERE id = $1", [post.member_id])).rows[0];
      const day = localDateString(at, win.timezone);
      const dayStart = zonedTimeToUtc(day, 0, 0, win.timezone);
      const dayEnd = zonedTimeToUtc(addDays(day, 1), 0, 0, win.timezone);
      const today = (
        await client.query(
          `SELECT count(*)::int AS n FROM tv_posts WHERE member_id = $1 AND id <> $2 AND
             ((status = 'published' AND published_at >= $3 AND published_at < $4) OR status = 'publishing')`,
          [post.member_id, post.id, dayStart, dayEnd]
        )
      ).rows[0].n as number;
      if (today >= effectiveDailyCap(member.max_posts_per_day)) {
        // Daily cap reached: hand the slot to the next posting day, same time of day.
        const next = nextWindowOpening(new Date(dayEnd.getTime()), win);
        const offset = new Date(post.scheduled_for).getTime() - zonedTimeToUtc(localDateString(new Date(post.scheduled_for), win.timezone), 0, 0, win.timezone).getTime();
        const nextDayStart = zonedTimeToUtc(localDateString(next, win.timezone), 0, 0, win.timezone).getTime();
        const nextAt = new Date(Math.max(next.getTime(), nextDayStart + offset));
        await client.query(
          "UPDATE tv_posts SET status = 'scheduled', scheduled_for = $3, claim_token = NULL, attempts = attempts - 1, updated_at = $4 WHERE id = $1 AND claim_token = $2",
          [post.id, token, nextAt, at]
        );
        return "deferred" as const;
      }
      return publishOne(post, member, token);
    });
    if (!result.acquired) {
      // Another worker is publishing for this member right now; release and retry next tick.
      await pool.query("UPDATE tv_posts SET status = 'approved', claim_token = NULL, attempts = attempts - 1 WHERE id = $1 AND claim_token = $2", [post.id, token]);
      summary.deferred++;
      continue;
    }
    summary[result.result]++;
  }
  return summary;
}

async function publishOne(post: any, member: any, token: string): Promise<"published" | "retrying" | "failed"> {
  const at = now();
  const cfg = tvConfig();
  try {
    if (!member.linkedin_person_urn) throw new TokenUnavailableError("LinkedIn is not connected.");
    const accessToken = await getAccessToken(member.id);
    let imageUrn: string | undefined;
    let imageAlt: string | undefined;
    if (post.image_asset_id) {
      const asset = await getImageAsset(post.image_asset_id);
      if (asset) {
        imageUrn = await uploadImage({ accessToken, ownerUrn: member.linkedin_person_urn, png: asset.png });
        imageAlt = asset.alt_text;
      }
    }
    const urn = await createPost({ accessToken, authorUrn: member.linkedin_person_urn, commentary: post.body, imageUrn, imageAlt });
    const firstCommentDue = new Date(at.getTime() + cfg.schedule.firstCommentDelaySec * 1000);
    const updated = await pool.query(
      `UPDATE tv_posts SET status = 'published', linkedin_post_urn = $3, published_at = $4, first_comment_due_at = $5,
              claim_token = NULL, error = NULL, updated_at = $4
        WHERE id = $1 AND claim_token = $2 RETURNING id`,
      [post.id, token, urn, at, post.first_comment ? firstCommentDue : null]
    );
    if (updated.rows.length === 0) {
      // Our claim was taken over (stale-claim sweep). The post IS live: record it anyway.
      await pool.query("UPDATE tv_posts SET status = 'published', linkedin_post_urn = $2, published_at = $3, error = NULL WHERE id = $1", [post.id, urn, at]);
    }
    await audit("system", "post_published", "post", post.id, { urn, idempotencyKey: post.idempotency_key });
    await scheduleEngagementPings(post.id, post.member_id, at);
    await sendOrRefreshApprovalCard(post.id);
    return "published";
  } catch (err) {
    return handlePublishError(post, member, token, err);
  }
}

async function handlePublishError(post: any, member: any, token: string, err: unknown): Promise<"retrying" | "failed"> {
  const at = now();
  const cfg = tvConfig();
  let message: string;
  let retryable = false;
  let retryAfterMs: number | null = null;

  if (err instanceof LinkedInApiError) {
    message = err.classified.message;
    retryable = err.classified.retryable;
    retryAfterMs = err.classified.retryAfterMs;
    if (err.classified.kind === "token_expired") {
      await markTokenInvalid(member.id);
      await dmMember(member.id, "LinkedIn says your Team Voice connection expired, so your posts are on hold. One tap reconnects it.", {
        text: "Reconnect LinkedIn",
        url: await createInviteLink(member.id),
      });
    }
    if (err.classified.kind === "forbidden") await notifyAdmins(`Team Voice: LinkedIn refused a permission for ${member.name}: ${message}`);
  } else if (err instanceof TokenUnavailableError) {
    message = err.message;
    await dmMember(member.id, `Your post is on hold: ${message}`, { text: "Reconnect LinkedIn", url: await createInviteLink(member.id) });
  } else {
    message = `Unexpected error: ${(err as Error)?.message ?? String(err)}`;
  }

  if (retryable && post.attempts < cfg.publish.maxAttempts) {
    const nextAt = new Date(at.getTime() + publishBackoffMs(post.attempts, retryAfterMs));
    await pool.query(
      "UPDATE tv_posts SET status = 'approved', next_attempt_at = $3, error = $4, claim_token = NULL, updated_at = $5 WHERE id = $1 AND claim_token = $2",
      [post.id, token, nextAt, message, at]
    );
    await audit("system", "publish_retry_scheduled", "post", post.id, { message, nextAt: nextAt.toISOString(), attempts: post.attempts });
    return "retrying";
  }
  await pool.query("UPDATE tv_posts SET status = 'failed', error = $3, claim_token = NULL, updated_at = $4 WHERE id = $1 AND claim_token = $2", [
    post.id,
    token,
    message,
    at,
  ]);
  await disableTrusted(member.id, "publish error");
  await audit("system", "publish_failed", "post", post.id, { message, attempts: post.attempts });
  await sendOrRefreshApprovalCard(post.id);
  return "failed";
}

/**
 * Posts her own first comment (the GoPitch link) on her own just-published post. This is the
 * only comment Team Voice ever writes, and only on the author's own post.
 */
export async function postDueFirstComments(limit = 5): Promise<{ posted: number; failed: number }> {
  const at = now();
  const marker = `claiming:${crypto.randomUUID()}`;
  const claimed = (
    await pool.query(
      `UPDATE tv_posts SET first_comment_urn = $1, first_comment_attempts = first_comment_attempts + 1
        WHERE id IN (
          SELECT id FROM tv_posts
           WHERE status = 'published' AND first_comment_due_at <= $2 AND first_comment_urn IS NULL
             AND first_comment_error IS NULL AND first_comment <> ''
           ORDER BY first_comment_due_at LIMIT $3 FOR UPDATE SKIP LOCKED)
          AND first_comment_urn IS NULL
        RETURNING id, member_id, linkedin_post_urn, first_comment, first_comment_attempts`,
      [marker, at, limit]
    )
  ).rows;

  let posted = 0;
  let failed = 0;
  for (const post of claimed) {
    try {
      const member = (await pool.query("SELECT linkedin_person_urn FROM tv_members WHERE id = $1", [post.member_id])).rows[0];
      const accessToken = await getAccessToken(post.member_id);
      const urn = await createComment({ accessToken, actorUrn: member.linkedin_person_urn, postUrn: post.linkedin_post_urn, text: post.first_comment });
      await pool.query("UPDATE tv_posts SET first_comment_urn = $3 WHERE id = $1 AND first_comment_urn = $2", [post.id, marker, urn]);
      await audit("system", "first_comment_posted", "post", post.id);
      posted++;
    } catch (err) {
      const classified = err instanceof LinkedInApiError ? err.classified : null;
      if (classified?.retryable && post.first_comment_attempts < 3) {
        const nextAt = new Date(at.getTime() + publishBackoffMs(post.first_comment_attempts, classified.retryAfterMs));
        await pool.query("UPDATE tv_posts SET first_comment_urn = NULL, first_comment_due_at = $3 WHERE id = $1 AND first_comment_urn = $2", [post.id, marker, nextAt]);
      } else {
        const message = (err as Error).message;
        await pool.query("UPDATE tv_posts SET first_comment_urn = NULL, first_comment_error = $3 WHERE id = $1 AND first_comment_urn = $2", [post.id, marker, message]);
        if (classified?.kind === "token_expired") await markTokenInvalid(post.member_id);
        await dmMember(post.member_id, `Your post is live, but adding the link comment failed (${message}). Add this comment yourself:\n${post.first_comment}`);
        failed++;
      }
    }
  }
  return { posted, failed };
}
