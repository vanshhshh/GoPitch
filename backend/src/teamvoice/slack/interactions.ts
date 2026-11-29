/**
 * Slack interactivity (buttons and modals) and the /teamvoice slash command. The route has
 * already verified the request signature before anything here runs.
 *
 * Identity: the Slack user id must map to a tv_members row; approve/edit/regenerate then
 * require that member to be the post's author (enforced in services/approvals.ts).
 */
import { pool } from "../../lib/db";
import { tvConfig } from "../config";
import { ApprovalError, approvePost, editPost, regeneratePost, skipPost, Actor } from "../services/approvals";
import { publishedPostsForMember, recordMetrics } from "../services/analytics";
import { draftReplies, resolvePing } from "../services/engagement";
import { getMemberBySlackId } from "../services/members";
import { markKitCompleted } from "../services/profileKit";
import { editModal, metricsModal } from "./blocks";
import { openView } from "./client";

export interface SlackResponse {
  status: number;
  body?: unknown;
}

async function actorFor(slackUserId: string): Promise<Actor | null> {
  const member = await getMemberBySlackId(slackUserId);
  if (!member) return null;
  const isAdmin = tvConfig().adminEmails.includes(member.email.toLowerCase());
  return { memberId: member.id, isAdmin, label: `member:${member.id} (slack)` };
}

async function respondEphemeral(responseUrl: string | undefined, text: string) {
  if (!responseUrl || !/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return;
  try {
    await fetch(responseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.error("[teamvoice] Slack response_url failed:", (err as Error).message);
  }
}

function errorText(err: unknown): string {
  if (err instanceof ApprovalError) {
    return err.violations.length ? `${err.message}\n${err.violations.map((v) => `• ${v.message}`).join("\n")}` : err.message;
  }
  console.error("[teamvoice] Slack action failed:", (err as Error)?.message);
  return "Something went wrong. Try again from the dashboard.";
}

/** Runs slow work after the 3-second Slack ack. */
function later(fn: () => Promise<void>) {
  setImmediate(() => {
    fn().catch((err) => console.error("[teamvoice] deferred Slack work failed:", (err as Error).message));
  });
}

export async function handleInteraction(payload: any): Promise<SlackResponse> {
  const slackUserId: string | undefined = payload?.user?.id;
  if (!slackUserId) return { status: 400 };
  const actor = await actorFor(slackUserId);

  if (payload.type === "block_actions") {
    const action = payload.actions?.[0];
    const id: string = action?.value ?? "";
    const responseUrl: string | undefined = payload.response_url;
    if (!action || action.url) return { status: 200 }; // link buttons need no handling
    if (!actor) {
      await respondEphemeral(responseUrl, "You are not set up in Team Voice yet. Ask an admin to add your Slack user id.");
      return { status: 200 };
    }
    switch (action.action_id) {
      case "tv_approve":
        try {
          await approvePost(id, actor);
        } catch (err) {
          await respondEphemeral(responseUrl, errorText(err));
        }
        return { status: 200 };
      case "tv_skip":
        try {
          await skipPost(id, actor);
        } catch (err) {
          await respondEphemeral(responseUrl, errorText(err));
        }
        return { status: 200 };
      case "tv_edit": {
        const post = (await pool.query("SELECT * FROM tv_posts WHERE id = $1", [id])).rows[0];
        if (!post || post.member_id !== actor.memberId) {
          await respondEphemeral(responseUrl, "Only the author can edit this post.");
          return { status: 200 };
        }
        await openView(payload.trigger_id, editModal(post));
        return { status: 200 };
      }
      case "tv_regenerate":
        later(async () => {
          try {
            const { outcome } = await regeneratePost(id, actor);
            if (outcome === "needs_human") await respondEphemeral(responseUrl, "The new draft still breaks a rule. It is on the card for you to edit.");
          } catch (err) {
            await respondEphemeral(responseUrl, errorText(err));
          }
        });
        return { status: 200 };
      case "tv_ping_done":
      case "tv_ping_dismiss":
        await resolvePing(id, actor.memberId!, action.action_id === "tv_ping_done" ? "done" : "dismissed");
        await respondEphemeral(responseUrl, action.action_id === "tv_ping_done" ? "Noted, thank you." : "No problem, skipped.");
        return { status: 200 };
      case "tv_metrics_open": {
        const posts = await publishedPostsForMember(actor.memberId!);
        if (posts.length === 0) {
          await respondEphemeral(responseUrl, "No published posts in the last 7 days.");
          return { status: 200 };
        }
        await openView(payload.trigger_id, metricsModal(posts));
        return { status: 200 };
      }
      case "tv_kit_done":
        await markKitCompleted(actor.memberId!, actor.label);
        await respondEphemeral(responseUrl, "Profile kit marked as done. Run the profile audit on the dashboard any time.");
        return { status: 200 };
      default:
        return { status: 200 };
    }
  }

  if (payload.type === "view_submission") {
    if (!actor) return { status: 200, body: { response_action: "errors", errors: {} } };
    const view = payload.view;
    if (view?.callback_id === "tv_edit_submit") {
      const values = view.state?.values ?? {};
      try {
        await editPost(view.private_metadata, actor, {
          body: String(values.body?.value?.value ?? ""),
          firstComment: String(values.first_comment?.value?.value ?? ""),
          approve: true,
        });
        return { status: 200, body: { response_action: "clear" } };
      } catch (err) {
        return { status: 200, body: { response_action: "errors", errors: { body: errorText(err).slice(0, 1900) } } };
      }
    }
    if (view?.callback_id === "tv_metrics_submit") {
      const values = view.state?.values ?? {};
      const byPost = new Map<string, Record<string, number | null>>();
      for (const [blockId, block] of Object.entries<any>(values)) {
        const [, postId, field] = blockId.split(":");
        if (!postId || !field) continue;
        const raw = block?.value?.value;
        const n = raw === null || raw === undefined || raw === "" ? null : Number(raw);
        byPost.set(postId, { ...(byPost.get(postId) ?? {}), [field]: Number.isFinite(n) ? n : null });
      }
      for (const [postId, metrics] of byPost) {
        try {
          await recordMetrics(postId, actor, metrics);
        } catch (err) {
          console.error("[teamvoice] metrics submit failed:", (err as Error).message);
        }
      }
      return { status: 200, body: { response_action: "clear" } };
    }
  }
  return { status: 200 };
}

/**
 * /teamvoice reply <comment text>  drafts a reply she can copy (nothing is posted)
 * /teamvoice help
 */
export async function handleSlashCommand(form: URLSearchParams): Promise<SlackResponse> {
  const actor = await actorFor(form.get("user_id") ?? "");
  const text = (form.get("text") ?? "").trim();
  if (!actor) return { status: 200, body: { response_type: "ephemeral", text: "You are not set up in Team Voice yet." } };
  const [sub, ...rest] = text.split(/\s+/);
  if (sub === "reply" && rest.length) {
    const comment = text.slice("reply".length).trim();
    const responseUrl = form.get("response_url") ?? undefined;
    later(async () => {
      try {
        const [draft] = await draftReplies(actor.memberId!, [comment], "");
        const warn = draft!.warnings.length ? `\n_Check before posting: ${draft!.warnings.join(" ")}_` : "";
        await respondEphemeral(responseUrl, `Draft reply (edit it, then post it yourself):\n\`\`\`${draft!.reply.replace(/`/g, "'")}\`\`\`${warn}`);
      } catch (err) {
        await respondEphemeral(responseUrl, `Could not draft a reply: ${(err as Error).message}`);
      }
    });
    return { status: 200, body: { response_type: "ephemeral", text: "Drafting a reply…" } };
  }
  return {
    status: 200,
    body: {
      response_type: "ephemeral",
      text: "`/teamvoice reply <comment>` drafts a reply to a comment on your post. Team Voice never posts replies for you.",
    },
  };
}
