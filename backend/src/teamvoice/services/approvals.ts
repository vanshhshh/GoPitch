/**
 * Approval actions, shared by the Slack card and the web dashboard.
 *
 * HARD RULES: only the author can approve her own post (an admin cannot approve on her
 * behalf). Skip and reject are allowed for the author or an admin and switch off trusted
 * auto-post. Edits are re-checked by the same safety rules as generated drafts.
 */
import * as crypto from "crypto";
import { pool } from "../../lib/db";
import { tvConfig } from "../config";
import { audit, now } from "../db";
import { loadRecentPosts, runSafetyChecks } from "../safety/pipeline";
import { Violation } from "../safety/rules";
import { nextWindowOpening } from "../scheduler";
import { assertTransition, InvalidTransitionError, PostStatus } from "../stateMachine";
import { isAutopilot } from "./autopilot";
import { disableTrusted } from "./members";
import { generateForPost, windowConfig } from "./generator";
import { sendOrRefreshApprovalCard } from "./notify";
import { getVoiceProfile } from "./voiceProfiles";

export interface Actor {
  /** tv_members.id of the person acting, when she is a member. */
  memberId: string | null;
  isAdmin: boolean;
  /** For the audit log, e.g. "member:abc (slack)" */
  label: string;
}

export class ApprovalError extends Error {
  constructor(message: string, readonly status: number, readonly violations: Violation[] = []) {
    super(message);
  }
}

async function loadPost(postId: string) {
  const post = (await pool.query("SELECT * FROM tv_posts WHERE id = $1", [postId])).rows[0];
  if (!post) throw new ApprovalError("Post not found.", 404);
  return post;
}

function requireAuthor(post: { member_id: string }, actor: Actor) {
  if (actor.memberId !== post.member_id) throw new ApprovalError("Only the author can do this for her own post.", 403);
}

function requireAuthorOrAdmin(post: { member_id: string }, actor: Actor) {
  if (actor.memberId !== post.member_id && !actor.isAdmin) throw new ApprovalError("Only the author or an admin can do this.", 403);
}

/** Applies a status change only if the post is still in the status we read (no lost updates). */
async function transition(postId: string, from: PostStatus, to: PostStatus, extraSql = "", extraParams: unknown[] = []) {
  try {
    assertTransition(from, to);
  } catch (err) {
    if (err instanceof InvalidTransitionError) throw new ApprovalError(err.message, 409);
    throw err;
  }
  const res = await pool.query(
    `UPDATE tv_posts SET status = $3, updated_at = $4${extraSql} WHERE id = $1 AND status = $2 RETURNING *`,
    [postId, from, to, now(), ...extraParams]
  );
  if (res.rows.length === 0) throw new ApprovalError("This post changed in the meantime. Refresh and try again.", 409);
  return res.rows[0];
}

/** Approve: scheduled if the slot is ahead, otherwise approved for the next posting window. */
export async function approvePost(postId: string, actor: Actor) {
  const post = await loadPost(postId);
  requireAuthor(post, actor);
  if (post.status !== "pending_approval") throw new ApprovalError(`Cannot approve a post that is ${post.status.replace("_", " ")}.`, 409);
  const at = now();
  const slot = new Date(post.scheduled_for);
  const scheduledFor = slot.getTime() > at.getTime() ? slot : nextWindowOpening(at, windowConfig());
  const future = scheduledFor.getTime() > at.getTime();
  const updated = await transition(postId, "pending_approval", future ? "scheduled" : "approved", ", approved_by = $5, approved_at = $6, scheduled_for = $7, next_attempt_at = NULL", [
    actor.label,
    at,
    scheduledFor,
  ]);
  await audit(actor.label, "post_approved", "post", postId);
  await sendOrRefreshApprovalCard(postId);
  return updated;
}

/** Re-runs every non-LLM safety check on human-edited text. */
export async function checkEditedText(post: { id: string; member_id: string; fact_ids: string[] }, body: string, firstComment: string): Promise<{ violations: Violation[]; score: number }> {
  const cfg = tvConfig();
  const facts = post.fact_ids.length
    ? (await pool.query("SELECT id, text, is_placeholder FROM tv_fact_bank WHERE id = ANY($1)", [post.fact_ids])).rows
    : [];
  // A human may also cite any active fact; the model was limited to the ones it was given.
  const allFacts = (
    await pool.query("SELECT id, text, is_placeholder FROM tv_fact_bank WHERE active AND (expires_at IS NULL OR expires_at > $1)", [now()])
  ).rows;
  const profile = await getVoiceProfile(post.member_id);
  const result = runSafetyChecks(
    { body, firstComment, factIdsUsed: facts.map((f: { id: string }) => f.id) },
    {
      facts: [...facts, ...allFacts.filter((f: { id: string }) => !post.fact_ids.includes(f.id))],
      neverSay: profile?.never_say ?? [],
      gopitchLink: cfg.gopitchLink,
      similarityThreshold: cfg.generation.similarityThreshold,
      allowPlaceholderFacts: cfg.generation.allowPlaceholderFacts,
      recentPosts: await loadRecentPosts(post.id),
    }
  );
  return { violations: result.violations, score: result.similarityScore };
}

const EDITABLE_FROM: PostStatus[] = ["pending_approval", "needs_human", "approved", "scheduled", "failed"];

/**
 * Saves her edit. The post returns to pending_approval (an edit after approval needs a fresh
 * approval) unless `approve` is set, in which case the edit is also her approval.
 */
export async function editPost(postId: string, actor: Actor, input: { body: string; firstComment: string; approve: boolean }) {
  const post = await loadPost(postId);
  requireAuthor(post, actor);
  if (!EDITABLE_FROM.includes(post.status)) throw new ApprovalError(`Cannot edit a post that is ${post.status}.`, 409);
  const body = input.body.trim();
  const firstComment = input.firstComment.trim();
  const { violations, score } = await checkEditedText(post, body, firstComment);
  if (violations.length) throw new ApprovalError("The edit breaks the posting rules.", 422, violations);

  await transition(postId, post.status, "pending_approval", ", body = $5, first_comment = $6, violations = '[]', similarity_score = $7, error = NULL, attempts = 0", [
    body,
    firstComment,
    score,
  ]);
  await audit(actor.label, "post_edited", "post", postId);
  if (input.approve) return approvePost(postId, actor);
  await sendOrRefreshApprovalCard(postId);
  return loadPost(postId);
}

export async function skipPost(postId: string, actor: Actor) {
  const post = await loadPost(postId);
  requireAuthorOrAdmin(post, actor);
  const updated = await transition(postId, post.status, "skipped");
  // Under autopilot a skip is her normal veto, not a sign something went wrong.
  if (!(await isAutopilot())) await disableTrusted(post.member_id, "post skipped");
  await audit(actor.label, "post_skipped", "post", postId);
  await sendOrRefreshApprovalCard(postId);
  return updated;
}

export async function rejectPost(postId: string, actor: Actor, reason: string) {
  const post = await loadPost(postId);
  requireAuthorOrAdmin(post, actor);
  const updated = await transition(postId, post.status, "rejected", ", error = $5", [reason.slice(0, 500) || "Rejected"]);
  await disableTrusted(post.member_id, "post rejected");
  await audit(actor.label, "post_rejected", "post", postId, { reason });
  await sendOrRefreshApprovalCard(postId);
  return updated;
}

/** Throws the draft away and writes a new one (optionally steered by her hint). */
export async function regeneratePost(postId: string, actor: Actor, hint?: string) {
  const post = await loadPost(postId);
  requireAuthor(post, actor);
  let status: PostStatus = post.status;
  // An approved/scheduled/failed post first goes back for approval, then to draft.
  if (["approved", "scheduled", "failed"].includes(status)) {
    await transition(postId, status, "pending_approval");
    status = "pending_approval";
  }
  if (!["pending_approval", "needs_human"].includes(status)) throw new ApprovalError(`Cannot regenerate a post that is ${status}.`, 409);
  // Hold the generation lease so a concurrent tick does not generate the same draft.
  const claimToken = `manual:${crypto.randomUUID()}`;
  await transition(postId, status, "draft", ", claim_token = $5, claimed_at = $4", [claimToken]);
  await audit(actor.label, "post_regenerate_requested", "post", postId, { hint: hint ?? null });
  await sendOrRefreshApprovalCard(postId);
  const outcome = await generateForPost(postId, { claimToken, humanHint: hint });
  return { outcome, post: await loadPost(postId) };
}

/** A failed post goes back to pending_approval so she can fix and re-approve it. */
export async function requeueFailedPost(postId: string, actor: Actor) {
  const post = await loadPost(postId);
  requireAuthorOrAdmin(post, actor);
  const updated = await transition(postId, "failed", "pending_approval", ", attempts = 0, next_attempt_at = NULL, error = NULL");
  await audit(actor.label, "post_requeued", "post", postId);
  await sendOrRefreshApprovalCard(postId);
  return updated;
}
