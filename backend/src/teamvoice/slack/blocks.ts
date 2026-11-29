/** Block Kit builders for every Team Voice Slack surface. Pure functions, no I/O. */
import { LINKEDIN_PROFILE_EDIT_LINKS, linkedinPostPermalink } from "../constants";

export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const FORMAT_LABELS: Record<string, string> = {
  cold_email_autopsy: "Cold email autopsy",
  rating: "Rated out of 10",
  behind_the_scenes: "Behind the scenes",
  hot_take: "Hot take",
  poll: "Question / poll",
  story: "Story",
  before_after: "Before / after",
};
export const formatLabel = (f: string) => FORMAT_LABELS[f] ?? f;

export interface CardPost {
  id: string;
  body: string;
  first_comment: string;
  format: string;
  status: string;
  scheduled_for: Date | string;
  similarity_score: number | null;
  image_asset_id: string | null;
  violations?: { message: string }[];
  linkedin_post_urn?: string | null;
  error?: string | null;
}

export function formatIst(at: Date | string, timeZone = "Asia/Kolkata"): string {
  return new Intl.DateTimeFormat("en-IN", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(at));
}

const STATUS_LINE: Record<string, string> = {
  pending_approval: ":hourglass_flowing_sand: Waiting for your approval. Nothing posts until you approve.",
  needs_human: ":pencil2: The safety checks could not get this right automatically. Edit it, regenerate, or skip.",
  approved: ":white_check_mark: Approved. It will post in the next posting window.",
  scheduled: ":white_check_mark: Approved and scheduled.",
  publishing: ":rocket: Publishing now.",
  published: ":tada: Published.",
  skipped: ":fast_forward: Skipped.",
  rejected: ":no_entry_sign: Rejected.",
  failed: ":warning: Publishing failed.",
  draft: ":gear: Regenerating…",
};

export function approvalCard(post: CardPost, memberName: string, opts: { dashboardUrl: string; note?: string; timeZone?: string; autoPost?: boolean }): unknown[] {
  const statusLine =
    opts.autoPost && post.status === "pending_approval"
      ? `:robot_face: Heads-up: this posts automatically at *${formatIst(post.scheduled_for, opts.timeZone)}*. Nothing to do. Skip or edit only if you want to.`
      : STATUS_LINE[post.status] ?? post.status;
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: clip(`${formatLabel(post.format)} for ${memberName}`, 150) } },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `Slot: *${formatIst(post.scheduled_for, opts.timeZone)}*${post.similarity_score !== null ? ` · similarity ${post.similarity_score.toFixed(2)}` : ""}${post.image_asset_id ? " · includes an image card" : ""}`,
        },
      ],
    },
    { type: "section", text: { type: "mrkdwn", text: esc(clip(post.body || "_(no text yet)_", 2900)) } },
    { type: "context", elements: [{ type: "mrkdwn", text: `*First comment (posted by you, a minute after the post):* ${esc(clip(post.first_comment, 600))}` }] },
  ];
  if (post.violations?.length) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*Checks that failed:*\n${post.violations.map((v) => `• ${esc(v.message)}`).join("\n").slice(0, 2900)}` } });
  }
  if (post.error) blocks.push({ type: "section", text: { type: "mrkdwn", text: `*Error:* ${esc(clip(post.error, 500))}` } });
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: opts.note ? `${statusLine} ${esc(opts.note)}` : statusLine }] });

  if (post.status === "published" && post.linkedin_post_urn) {
    blocks.push({ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Open on LinkedIn" }, url: linkedinPostPermalink(post.linkedin_post_urn) }] });
    return blocks;
  }
  const actionable = ["pending_approval", "needs_human", "approved", "scheduled", "failed"].includes(post.status);
  if (actionable) {
    const elements: unknown[] = [];
    if (post.status === "pending_approval" && !opts.autoPost) {
      elements.push({ type: "button", style: "primary", action_id: "tv_approve", value: post.id, text: { type: "plain_text", text: "Approve" } });
    }
    elements.push(
      { type: "button", action_id: "tv_edit", value: post.id, text: { type: "plain_text", text: post.status === "pending_approval" ? "Edit" : "Edit & approve" } },
      { type: "button", action_id: "tv_skip", value: post.id, text: { type: "plain_text", text: "Skip" } },
      { type: "button", action_id: "tv_regenerate", value: post.id, text: { type: "plain_text", text: "Regenerate" } },
      { type: "button", action_id: "tv_open_dashboard", url: `${opts.dashboardUrl}?post=${post.id}`, text: { type: "plain_text", text: "Open dashboard" } }
    );
    blocks.push({ type: "actions", elements });
  }
  return blocks;
}

export function editModal(post: CardPost): unknown {
  return {
    type: "modal",
    callback_id: "tv_edit_submit",
    private_metadata: post.id,
    title: { type: "plain_text", text: "Edit post" },
    submit: { type: "plain_text", text: "Save & approve" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "body",
        label: { type: "plain_text", text: "Post" },
        element: { type: "plain_text_input", action_id: "value", multiline: true, max_length: 3000, initial_value: post.body },
      },
      {
        type: "input",
        block_id: "first_comment",
        label: { type: "plain_text", text: "First comment (keep the GoPitch link here)" },
        element: { type: "plain_text_input", action_id: "value", multiline: true, max_length: 1000, initial_value: post.first_comment },
      },
      { type: "context", elements: [{ type: "mrkdwn", text: "No em dashes, no links in the post, no numbers or quotes that are not in the fact bank." }] },
    ],
  };
}

export function engagementPingBlocks(opts: { pingId: string; authorName: string; postUrn: string; suggestion: string }): unknown[] {
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `:wave: ${esc(opts.authorName)} just posted. If it genuinely resonates, leave a comment in your own words.` },
    },
    { type: "section", text: { type: "mrkdwn", text: `*Starting point (edit it, make it yours):*\n\`\`\`${opts.suggestion.replace(/`/g, "'")}\`\`\`` } },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: "Team Voice never comments, likes or reacts for you. Skip it if you have nothing real to add." }],
    },
    {
      type: "actions",
      elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "Open post" }, url: linkedinPostPermalink(opts.postUrn), action_id: "tv_ping_open" },
        { type: "button", text: { type: "plain_text", text: "I commented" }, action_id: "tv_ping_done", value: opts.pingId },
        { type: "button", text: { type: "plain_text", text: "Not this one" }, action_id: "tv_ping_dismiss", value: opts.pingId },
      ],
    },
  ];
}

export interface MetricsPost {
  id: string;
  body: string;
  published_at: Date | string;
}

export function metricsPromptBlocks(postCount: number): unknown[] {
  return [
    { type: "section", text: { type: "mrkdwn", text: `:bar_chart: Weekly numbers time. You published ${postCount} post${postCount === 1 ? "" : "s"} this week. Takes a minute.` } },
    { type: "actions", elements: [{ type: "button", style: "primary", action_id: "tv_metrics_open", text: { type: "plain_text", text: "Log my numbers" } }] },
  ];
}

export function metricsModal(posts: MetricsPost[]): unknown {
  const blocks: unknown[] = [];
  for (const post of posts.slice(0, 10)) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*${formatIst(post.published_at)}*  ${esc(clip(post.body.split("\n")[0] ?? "", 120))}` } });
    for (const field of ["impressions", "reactions", "comments", "reposts"] as const) {
      blocks.push({
        type: "input",
        optional: true,
        block_id: `m:${post.id}:${field}`,
        label: { type: "plain_text", text: field[0]!.toUpperCase() + field.slice(1) },
        element: { type: "number_input", action_id: "value", is_decimal_allowed: false, min_value: "0" },
      });
    }
  }
  return {
    type: "modal",
    callback_id: "tv_metrics_submit",
    title: { type: "plain_text", text: "This week's numbers" },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks,
  };
}

export interface KitForBlocks {
  headline: string;
  about: string;
  featured_ideas: string[];
  banner_concept: string;
  experience_entry: string;
  version: number;
}

export function profileKitBlocks(kit: KitForBlocks, dashboardUrl: string): unknown[] {
  const item = (title: string, text: string, url: string) => [
    { type: "section", text: { type: "mrkdwn", text: `*☐ ${title}*\n\`\`\`${clip(text, 2800).replace(/`/g, "'")}\`\`\`` }, accessory: { type: "button", text: { type: "plain_text", text: "Open on LinkedIn" }, url } },
  ];
  return [
    { type: "header", text: { type: "plain_text", text: `Your LinkedIn profile kit (v${kit.version})` } },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: "LinkedIn does not allow profile edits through its API, so this is copy-paste: copy each block, open the link, paste. Copy buttons are on the dashboard." }],
    },
    ...item("Headline", kit.headline, LINKEDIN_PROFILE_EDIT_LINKS.headline),
    ...item("About", kit.about, LINKEDIN_PROFILE_EDIT_LINKS.about),
    ...item("Experience: GoPitch", kit.experience_entry, LINKEDIN_PROFILE_EDIT_LINKS.experience),
    ...item("Featured ideas", kit.featured_ideas.map((f) => `• ${f}`).join("\n"), LINKEDIN_PROFILE_EDIT_LINKS.featured),
    ...item("Banner concept", kit.banner_concept, LINKEDIN_PROFILE_EDIT_LINKS.banner),
    {
      type: "actions",
      elements: [
        { type: "button", style: "primary", action_id: "tv_kit_done", text: { type: "plain_text", text: "All done" } },
        { type: "button", action_id: "tv_kit_dashboard", url: `${dashboardUrl}/kit`, text: { type: "plain_text", text: "Open with copy buttons" } },
      ],
    },
  ];
}

export function textBlocks(text: string, button?: { text: string; url: string }): unknown[] {
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text } }];
  if (button) blocks.push({ type: "actions", elements: [{ type: "button", style: "primary", text: { type: "plain_text", text: button.text }, url: button.url, action_id: "tv_link" }] });
  return blocks;
}
