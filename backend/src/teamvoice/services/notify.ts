/** Slack notifications tied to posts and members. All best-effort; the dashboard is the fallback. */
import { pool } from "../../lib/db";
import { tvConfig } from "../config";
import { approvalCard, CardPost, textBlocks } from "../slack/blocks";
import { postMessage, updateMessage } from "../slack/client";

async function loadCardPost(
  postId: string
): Promise<(CardPost & { member_name: string; slack_user_id: string | null; trusted_autopost: boolean; approval_channel: string | null; approval_message_ts: string | null }) | null> {
  return (
    (
      await pool.query(
        `SELECT p.*, m.name AS member_name, m.slack_user_id, m.trusted_autopost FROM tv_posts p JOIN tv_members m ON m.id = p.member_id WHERE p.id = $1`,
        [postId]
      )
    ).rows[0] ?? null
  );
}

/** Posts (or refreshes) the approval card in the author's Slack DM. */
export async function sendOrRefreshApprovalCard(postId: string, note?: string): Promise<void> {
  const post = await loadCardPost(postId);
  if (!post) return;
  const cfg = tvConfig();
  const blocks = approvalCard(post, post.member_name, { dashboardUrl: cfg.dashboardUrl, note, timeZone: cfg.schedule.timezone, autoPost: post.trusted_autopost });
  const text = post.trusted_autopost && post.status === "pending_approval" ? `Heads-up: your next LinkedIn post (${post.member_name})` : `Team Voice draft for ${post.member_name} (${post.status})`;
  if (post.approval_channel && post.approval_message_ts) {
    await updateMessage(post.approval_channel, post.approval_message_ts, text, blocks);
    return;
  }
  if (!post.slack_user_id) return;
  const sent = await postMessage(post.slack_user_id, text, blocks);
  if (sent) await pool.query("UPDATE tv_posts SET approval_channel = $2, approval_message_ts = $3 WHERE id = $1", [postId, sent.channel, sent.ts]);
}

export async function dmMember(memberId: string, text: string, button?: { text: string; url: string }): Promise<boolean> {
  const row = (await pool.query("SELECT slack_user_id FROM tv_members WHERE id = $1", [memberId])).rows[0];
  if (!row?.slack_user_id) return false;
  return (await postMessage(row.slack_user_id, text, textBlocks(text, button))) !== null;
}

export async function notifyAdmins(text: string): Promise<void> {
  const channel = tvConfig().slack.adminChannel;
  if (channel) await postMessage(channel, text, textBlocks(text));
}
