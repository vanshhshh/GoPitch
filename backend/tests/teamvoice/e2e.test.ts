/**
 * End-to-end: seed → plan + generate drafts on a tick → approve via a signed Slack payload
 * (and edit-and-approve via the modal) → tick publishes at the slot → first comment →
 * teammates get human-in-the-loop pings. LinkedIn, Slack and the LLM are mocked.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
vi.mock("../../src/lib/db", async () => await import("../integration/testDb"));

import { applyTvEnv, clearTeamVoice, recorded, resetRecorded, server, TV_ENV } from "./harness";
import { getTestDb, pool } from "../integration/testDb";
import { api } from "../integration/helpers";
import type { Express } from "express";
import type { LlmRequest } from "../../src/teamvoice/llm";
import { signSlackBody } from "../../src/teamvoice/slack/client";

let app: Express;
let tv: typeof import("../../src/teamvoice/db");

const BODIES: Record<string, string> = {
  "Demo Deadpan":
    "Apparently the best investor email I read this week was four sentences long.\nNo backstory. No adjectives. One line on why this fund, one on the traction fact, one ask. Noted. Anyway, I am deleting my drafts folder.",
  "Demo Chaotic":
    "okay but hear me out: your subject line is a tiny job interview\nrated a week of founder subject lines out of 10 cats 🐈 and the specific ones won every time. vague ones got 2/10 cats and a sad little snooze. genuinely.",
  "Demo Cozy":
    "The chai had gone cold by the time she found the problem.\nHer deck was fine. Her list was the issue: every name on it invested two stages later than her round. We rebuilt it together, quietly, line by line, and the next week of replies felt different ☕",
};

function responder(req: LlmRequest): string {
  if (req.system.includes("suggest a short LinkedIn comment")) return JSON.stringify({ comment: "The bit about the list surprised me. How did you decide which names to cut first?" });
  const who = Object.keys(BODIES).find((name) => req.prompt.includes(`WHO: ${name}`))!;
  const factId = /\[([0-9a-f-]{36})\]/.exec(req.prompt)?.[1];
  return JSON.stringify({ body: BODIES[who], first_comment: "If you want help with your list: https://gopitch.in", fact_ids_used: factId ? [factId] : [], image_title: "" });
}

function signed(client: ReturnType<typeof api>, path: string, form: string) {
  const ts = String(Math.floor(Date.now() / 1000));
  return client
    .post(path)
    .set("X-Slack-Request-Timestamp", ts)
    .set("X-Slack-Signature", signSlackBody(TV_ENV.TEAMVOICE_SLACK_SIGNING_SECRET, ts, form))
    .set("Content-Type", "application/x-www-form-urlencoded")
    .send(form);
}

const slackForm = (payload: unknown) => `payload=${encodeURIComponent(JSON.stringify(payload))}`;

beforeAll(async () => {
  applyTvEnv();
  server.listen({ onUnhandledRequest: "bypass" });
  await getTestDb();
  app = (await import("../../src/app")).app;
  tv = await import("../../src/teamvoice/db");
  const llm = await import("../../src/teamvoice/llm");
  llm.setLlmProvider(new llm.MockLlmProvider(responder));
  await clearTeamVoice();
  resetRecorded();
});

afterAll(() => {
  server.close();
  tv.setClock(null);
});

describe("Team Voice end to end", () => {
  it("drafts, approves in Slack, publishes, comments and pings teammates", async () => {
    const client = api(app);
    const { seedTeamVoice } = await import("../../src/teamvoice/seed");
    const { encryptSecret } = await import("../../src/teamvoice/crypto");
    expect(await seedTeamVoice()).toEqual({ members: 3, facts: 15, topics: 20 });
    expect(await seedTeamVoice()).toEqual({ members: 0, facts: 0, topics: 0 }); // idempotent

    await pool.query("INSERT INTO tv_fact_bank (category, text, approved_by) VALUES ('lesson', 'Short investor emails that name the fund thesis get more replies in our campaign reviews.', 'admin')");
    const seeded = (await pool.query("SELECT * FROM tv_members ORDER BY name")).rows;
    for (const [i, m] of seeded.entries()) {
      await pool.query("UPDATE tv_members SET slack_user_id = $2, linkedin_person_urn = $3, posts_per_week_target = 5 WHERE id = $1", [m.id, `USLACK${i}`, `urn:li:person:p${i}`]);
      await pool.query("INSERT INTO tv_linkedin_tokens (member_id, access_token_enc, expires_at, scopes) VALUES ($1, $2, now() + interval '400 days', 'openid profile w_member_social')", [m.id, encryptSecret(`tok-${i}`)]);
    }
    const members = (await pool.query("SELECT * FROM tv_members ORDER BY name")).rows;
    const byName = (name: string) => members.find((m) => m.name === name)!;

    // Monday 18:00 IST: the tick plans Tuesday and writes the drafts.
    tv.setClock(() => new Date("2026-11-30T12:30:00Z"));
    const first = await client.post("/internal/teamvoice/tick").set("X-TeamVoice-Tick-Secret", TV_ENV.TEAMVOICE_TICK_SECRET);
    expect(first.status).toBe(200);
    expect(first.body.errors).toEqual({});
    expect(first.body.steps.plan).toMatchObject({ date: "2026-12-01", planned: 3 });
    expect(first.body.steps.generate).toEqual({ generated: 3, needsHuman: 0 });

    const drafts = (await pool.query("SELECT p.*, m.name FROM tv_posts p JOIN tv_members m ON m.id = p.member_id ORDER BY scheduled_for")).rows;
    expect(drafts.map((d) => d.status)).toEqual(["pending_approval", "pending_approval", "pending_approval"]);
    expect(new Set(drafts.map((d) => d.format)).size).toBe(3);
    const cards = recorded.slack.filter((s) => s.method === "chat.postMessage" && s.body.blocks?.some((b: any) => b.type === "header"));
    expect(cards).toHaveLength(3);

    // Deadpan approves from Slack.
    const deadpan = byName("Demo Deadpan");
    const deadpanPost = drafts.find((d) => d.member_id === deadpan.id)!;
    const approve = await signed(
      client,
      "/internal/teamvoice/slack/interactions",
      slackForm({ type: "block_actions", user: { id: deadpan.slack_user_id }, actions: [{ action_id: "tv_approve", value: deadpanPost.id }], response_url: "https://hooks.slack.com/actions/T1/1/abc" })
    );
    expect(approve.status).toBe(200);
    expect((await pool.query("SELECT status FROM tv_posts WHERE id = $1", [deadpanPost.id])).rows[0].status).toBe("scheduled");
    expect(recorded.slack.some((s) => s.method === "chat.update" && s.body.text.includes("scheduled"))).toBe(true);

    // Someone else's Slack account cannot approve Cozy's post.
    const cozyPost = drafts.find((d) => d.member_id === byName("Demo Cozy").id)!;
    await signed(
      client,
      "/internal/teamvoice/slack/interactions",
      slackForm({ type: "block_actions", user: { id: deadpan.slack_user_id }, actions: [{ action_id: "tv_approve", value: cozyPost.id }], response_url: "https://hooks.slack.com/actions/T1/2/def" })
    );
    expect((await pool.query("SELECT status FROM tv_posts WHERE id = $1", [cozyPost.id])).rows[0].status).toBe("pending_approval");
    expect(recorded.responseUrl.at(-1).text).toMatch(/Only the author/);

    // Chaotic edits in the modal (Save & approve). An em dash is refused first.
    const chaotic = byName("Demo Chaotic");
    const chaoticPost = drafts.find((d) => d.member_id === chaotic.id)!;
    const submit = (body: string) =>
      signed(
        client,
        "/internal/teamvoice/slack/interactions",
        slackForm({
          type: "view_submission",
          user: { id: chaotic.slack_user_id },
          view: { callback_id: "tv_edit_submit", private_metadata: chaoticPost.id, state: { values: { body: { value: { value: body } }, first_comment: { value: { value: "link: https://gopitch.in" } } } } },
        })
      );
    const refused = await submit(`${BODIES["Demo Chaotic"]} — bye`);
    expect(refused.body.response_action).toBe("errors");
    const accepted = await submit(`${BODIES["Demo Chaotic"]} tiny edit from me.`);
    expect(accepted.body).toEqual({ response_action: "clear" });
    expect((await pool.query("SELECT status, body FROM tv_posts WHERE id = $1", [chaoticPost.id])).rows[0]).toMatchObject({ status: "scheduled", body: expect.stringContaining("tiny edit from me.") });

    // Tuesday after the last slot: approved posts publish, Cozy's unapproved one is held.
    const lastSlot = Math.max(...drafts.map((d) => new Date(d.scheduled_for).getTime()));
    tv.setClock(() => new Date(lastSlot + 60_000));
    await client.post("/internal/teamvoice/tick").set("X-TeamVoice-Tick-Secret", TV_ENV.TEAMVOICE_TICK_SECRET);
    const after = (await pool.query("SELECT id, status, linkedin_post_urn FROM tv_posts")).rows;
    expect(after.find((p) => p.id === deadpanPost.id)!.status).toBe("published");
    expect(after.find((p) => p.id === chaoticPost.id)!.status).toBe("published");
    expect(after.find((p) => p.id === cozyPost.id)!.status).toBe("pending_approval");
    expect(recorded.linkedinPosts).toHaveLength(2);
    expect(recorded.linkedinPosts.map((p) => p.body.commentary).join(" ")).not.toMatch(/https?:\/\//);

    // First comments (the link) go out after the delay.
    tv.setClock(() => new Date(lastSlot + 5 * 60_000));
    await client.post("/internal/teamvoice/tick").set("X-TeamVoice-Tick-Secret", TV_ENV.TEAMVOICE_TICK_SECRET);
    expect(recorded.linkedinComments).toHaveLength(2);
    expect(recorded.linkedinComments.every((c) => c.body.message.text.includes("https://gopitch.in"))).toBe(true);

    // 20-60 minutes later teammates get a DM with a suggestion. Nothing is posted for them.
    const pings = (await pool.query("SELECT * FROM tv_engagement_pings")).rows;
    expect(pings).toHaveLength(4); // 2 posts x the 2 other teammates
    expect(pings.every((p) => p.status === "pending")).toBe(true);
    tv.setClock(() => new Date(lastSlot + 61 * 60_000));
    await client.post("/internal/teamvoice/tick").set("X-TeamVoice-Tick-Secret", TV_ENV.TEAMVOICE_TICK_SECRET);
    const sent = (await pool.query("SELECT * FROM tv_engagement_pings WHERE status = 'sent'")).rows;
    expect(sent).toHaveLength(4);
    expect(sent[0].suggested_comment).toMatch(/surprised me/);
    const pingDms = recorded.slack.filter((s) => s.body.blocks?.some((b: any) => b.type === "actions" && b.elements.some((e: any) => e.action_id === "tv_ping_done")));
    expect(pingDms).toHaveLength(4);
    expect(recorded.linkedinComments).toHaveLength(2); // still only the authors' own link comments

    const ping = sent[0];
    const teammate = members.find((m) => m.id === ping.teammate_member_id)!;
    await signed(
      client,
      "/internal/teamvoice/slack/interactions",
      slackForm({ type: "block_actions", user: { id: teammate.slack_user_id }, actions: [{ action_id: "tv_ping_done", value: ping.id }], response_url: "https://hooks.slack.com/actions/T1/3/ghi" })
    );
    expect((await pool.query("SELECT status FROM tv_engagement_pings WHERE id = $1", [ping.id])).rows[0].status).toBe("done");
  });
});
