import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("../../src/lib/db", async () => await import("../integration/testDb"));

import { applyTvEnv, clearTeamVoice, istTuesday, makeMember, makePost, recorded, resetRecorded, server } from "./harness";
import { getTestDb, pool } from "../integration/testDb";
import { api } from "../integration/helpers";
import type { Express } from "express";

let app: Express;
let tv: typeof import("../../src/teamvoice/db");
let tick: typeof import("../../src/teamvoice/services/tick");

beforeAll(async () => {
  applyTvEnv();
  server.listen({ onUnhandledRequest: "bypass" });
  await getTestDb();
  app = (await import("../../src/app")).app;
  tv = await import("../../src/teamvoice/db");
  tick = await import("../../src/teamvoice/services/tick");
});

afterAll(() => {
  server.close();
  tv.setClock(null);
});

beforeEach(async () => {
  server.resetHandlers();
  resetRecorded();
  await clearTeamVoice();
  tv.setClock(() => istTuesday(10, 0));
  // These tests exercise publishing only: mark the day plans as done so no drafts are generated.
  await tv.claimJobRun("plan", "2026-12-01");
  await tv.claimJobRun("plan", "2026-12-02");
});

const post = (id: string) => pool.query("SELECT * FROM tv_posts WHERE id = $1", [id]).then((r) => r.rows[0]);

describe("tick endpoint", () => {
  it("requires the shared secret", async () => {
    const client = api(app);
    expect((await client.post("/internal/teamvoice/tick")).status).toBe(401);
    expect((await client.post("/internal/teamvoice/tick").set("X-TeamVoice-Tick-Secret", "wrong")).status).toBe(401);
    const ok = await client.post("/internal/teamvoice/tick").set("X-TeamVoice-Tick-Secret", "tick-secret-for-tests");
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ paused: false });
  });
});

describe("publisher", () => {
  it("publishes a due approved post with pinned headers and escaped commentary, then posts the first comment", async () => {
    const m = await makeMember({});
    const p = await makePost(m.id, { scheduledFor: istTuesday(9, 50) });
    const result = await tick.runTick();
    expect(result.errors).toEqual({});

    const after = await post(p.id);
    expect(after.status).toBe("published");
    expect(after.linkedin_post_urn).toMatch(/^urn:li:share:/);
    expect(recorded.linkedinPosts).toHaveLength(1);
    const sent = recorded.linkedinPosts[0]!;
    expect(sent.headers["linkedin-version"]).toBe("202610");
    expect(sent.headers["x-restli-protocol-version"]).toBe("2.0.0");
    expect(sent.headers.authorization).toBe(`Bearer token-for-${m.id}`);
    expect(sent.body).toMatchObject({ author: m.linkedin_person_urn, visibility: "PUBLIC", lifecycleState: "PUBLISHED" });
    expect(sent.body.commentary).toContain("\\(Really.\\)");
    expect(sent.body.commentary).not.toContain("https://");

    // The link comment waits for its delay, then goes out on a later tick.
    expect(recorded.linkedinComments).toHaveLength(0);
    tv.setClock(() => istTuesday(10, 5));
    await tick.runTick();
    expect(recorded.linkedinComments).toHaveLength(1);
    expect(recorded.linkedinComments[0]!.body).toMatchObject({ actor: m.linkedin_person_urn, object: after.linkedin_post_urn, message: { text: "What we built for this: https://gopitch.in" } });
    expect((await post(p.id)).first_comment_urn).toMatch(/^urn:li:comment/);

    // And never twice.
    tv.setClock(() => istTuesday(10, 20));
    await tick.runTick();
    expect(recorded.linkedinComments).toHaveLength(1);
  });

  it("is idempotent across repeated and concurrent ticks", async () => {
    const m = await makeMember({});
    const posts = [];
    for (let i = 0; i < 3; i++) posts.push(await makePost((await makeMember({})).id, { scheduledFor: istTuesday(9, 40 + i) }));
    await makePost(m.id, { scheduledFor: istTuesday(9, 45) });

    await Promise.all([tick.runTick(), tick.runTick(), tick.runTick()]);
    await tick.runTick();
    expect(recorded.linkedinPosts).toHaveLength(4);
    const urns = (await pool.query("SELECT linkedin_post_urn FROM tv_posts WHERE status = 'published'")).rows.map((r) => r.linkedin_post_urn);
    expect(new Set(urns).size).toBe(4);
  });

  it("on 401 marks the token invalid, fails the post, DMs the member and disables trusted auto-post", async () => {
    server.use(http.post("https://api.linkedin.com/rest/posts", () => HttpResponse.json({ message: "Expired" }, { status: 401 })));
    const m = await makeMember({ trusted: true });
    const p = await makePost(m.id, { scheduledFor: istTuesday(9, 0) });
    await tick.runTick();

    const after = await post(p.id);
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/Reconnect LinkedIn/);
    expect((await pool.query("SELECT invalid_at FROM tv_linkedin_tokens WHERE member_id = $1", [m.id])).rows[0].invalid_at).not.toBeNull();
    expect((await pool.query("SELECT trusted_autopost FROM tv_members WHERE id = $1", [m.id])).rows[0].trusted_autopost).toBe(false);
    expect(recorded.slack.some((s) => s.method === "chat.postMessage" && s.body.channel === m.slack_user_id && /expired/.test(s.body.text))).toBe(true);
  });

  it("on 429 backs off and retries later", async () => {
    let calls = 0;
    server.use(
      http.post("https://api.linkedin.com/rest/posts", () => {
        calls++;
        return calls === 1 ? new HttpResponse(null, { status: 429, headers: { "retry-after": "600" } }) : new HttpResponse(null, { status: 201, headers: { "x-restli-id": "urn:li:share:429ok" } });
      })
    );
    const m = await makeMember({});
    const p = await makePost(m.id, { scheduledFor: istTuesday(9, 0) });
    await tick.runTick();
    let after = await post(p.id);
    expect(after.status).toBe("approved");
    expect(new Date(after.next_attempt_at).getTime()).toBe(istTuesday(10, 10).getTime());

    tv.setClock(() => istTuesday(10, 5));
    await tick.runTick();
    expect(calls).toBe(1); // still backing off

    tv.setClock(() => istTuesday(10, 11));
    await tick.runTick();
    after = await post(p.id);
    expect(after.status).toBe("published");
    expect(after.linkedin_post_urn).toBe("urn:li:share:429ok");
  });

  it("retries 5xx with exponential backoff, then fails after max attempts", async () => {
    let calls = 0;
    server.use(
      http.post("https://api.linkedin.com/rest/posts", () => {
        calls++;
        return new HttpResponse(null, { status: 503 });
      })
    );
    process.env.TEAMVOICE_PUBLISH_MAX_ATTEMPTS = "3";
    const m = await makeMember({});
    const p = await makePost(m.id, { scheduledFor: istTuesday(9, 0) });
    let clock = istTuesday(10, 0).getTime();
    for (let i = 0; i < 6; i++) {
      tv.setClock(() => new Date(clock));
      await tick.runTick();
      clock += 20 * 60_000;
    }
    delete process.env.TEAMVOICE_PUBLISH_MAX_ATTEMPTS;
    expect(calls).toBe(3);
    const after = await post(p.id);
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/server error 503/);
  });

  it("recovers from a transient 5xx", async () => {
    let calls = 0;
    server.use(
      http.post("https://api.linkedin.com/rest/posts", () => {
        calls++;
        return calls === 1 ? new HttpResponse(null, { status: 502 }) : new HttpResponse(null, { status: 201, headers: { "x-restli-id": "urn:li:share:after502" } });
      })
    );
    const m = await makeMember({});
    const p = await makePost(m.id, { scheduledFor: istTuesday(9, 0) });
    await tick.runTick();
    tv.setClock(() => istTuesday(10, 3));
    await tick.runTick();
    expect((await post(p.id)).status).toBe("published");
  });

  it("fails content errors immediately with LinkedIn's reason", async () => {
    server.use(http.post("https://api.linkedin.com/rest/posts", () => HttpResponse.json({ message: "Content is a duplicate" }, { status: 422 })));
    const m = await makeMember({});
    const p = await makePost(m.id, { scheduledFor: istTuesday(9, 0) });
    await tick.runTick();
    const after = await post(p.id);
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/duplicate/);
    expect(after.attempts).toBe(1);
  });

  it("does not publish during quiet hours or weekends", async () => {
    const m = await makeMember({});
    const p = await makePost(m.id, { scheduledFor: istTuesday(7, 0) });
    tv.setClock(() => istTuesday(7, 30));
    await tick.runTick();
    tv.setClock(() => istTuesday(20, 15));
    await tick.runTick();
    tv.setClock(() => new Date(Date.UTC(2026, 11, 5, 5, 0))); // Saturday 10:30 IST
    await tick.runTick();
    expect(recorded.linkedinPosts).toHaveLength(0);
    expect((await post(p.id)).status).toBe("approved");
  });

  it("stops everything when the kill switch or a member pause is on", async () => {
    const m = await makeMember({});
    const paused = await makeMember({});
    await pool.query("UPDATE tv_members SET paused = true WHERE id = $1", [paused.id]);
    await makePost(m.id, { scheduledFor: istTuesday(9, 0) });
    await makePost(paused.id, { scheduledFor: istTuesday(9, 0) });

    await tv.setGlobalPause(true, "test");
    expect((await tick.runTick()).paused).toBe(true);
    expect(recorded.linkedinPosts).toHaveLength(0);

    await tv.setGlobalPause(false, "test");
    await tick.runTick();
    expect(recorded.linkedinPosts).toHaveLength(1);
    expect(recorded.linkedinPosts[0]!.body.author).toBe(m.linkedin_person_urn);
  });

  it("enforces the daily cap and moves the extra post to the next posting day", async () => {
    const m = await makeMember({ maxPerDay: 1 });
    const a = await makePost(m.id, { scheduledFor: istTuesday(9, 0) });
    const b = await makePost(m.id, { scheduledFor: istTuesday(9, 30) });
    await tick.runTick();
    await tick.runTick();
    expect(recorded.linkedinPosts).toHaveLength(1);
    const statuses = [(await post(a.id)).status, (await post(b.id)).status].sort();
    expect(statuses).toEqual(["published", "scheduled"]);
    const deferred = (await post(a.id)).status === "scheduled" ? await post(a.id) : await post(b.id);
    expect(new Date(deferred.scheduled_for).getTime()).toBeGreaterThanOrEqual(new Date(Date.UTC(2026, 11, 2, 2, 30)).getTime());
  });

  it("clamps a per-account cap above 2 to the hard cap", async () => {
    const m = await makeMember({ maxPerDay: 2 });
    await pool.query("ALTER TABLE tv_members DROP CONSTRAINT IF EXISTS tv_members_max_posts_per_day_check");
    await pool.query("UPDATE tv_members SET max_posts_per_day = 5 WHERE id = $1", [m.id]);
    for (let i = 0; i < 3; i++) await makePost(m.id, { scheduledFor: istTuesday(9, i) });
    await tick.runTick();
    await tick.runTick();
    expect(recorded.linkedinPosts).toHaveLength(2);
    await pool.query("UPDATE tv_members SET max_posts_per_day = 1 WHERE id = $1", [m.id]);
    await pool.query("ALTER TABLE tv_members ADD CONSTRAINT tv_members_max_posts_per_day_check CHECK (max_posts_per_day BETWEEN 1 AND 2)");
  });

  it("holds untrusted posts awaiting approval past their slot, and auto-approves trusted ones", async () => {
    const untrusted = await makeMember({});
    const trusted = await makeMember({ trusted: true });
    const held = await makePost(untrusted.id, { status: "pending_approval", scheduledFor: istTuesday(9, 0) });
    const auto = await makePost(trusted.id, { status: "pending_approval", scheduledFor: istTuesday(9, 0) });
    await tick.runTick();
    expect((await post(held.id)).status).toBe("pending_approval");
    const autoAfter = await post(auto.id);
    expect(autoAfter.status).toBe("published");
    expect(autoAfter.approved_by).toBe("system:trusted_autopost");
    expect(recorded.linkedinPosts).toHaveLength(1);
  });

  it("autopilot: auto-publishes, skips teammate nudges, and sends a heads-up card without an Approve button", async () => {
    await pool.query("INSERT INTO tv_settings (key, value) VALUES ('autopilot', 'true'::jsonb)");
    const author = await makeMember({ trusted: true });
    await makeMember({});
    await makeMember({});
    const { sendOrRefreshApprovalCard } = await import("../../src/teamvoice/services/notify");
    const p = await makePost(author.id, { status: "pending_approval", scheduledFor: istTuesday(9, 0) });
    await sendOrRefreshApprovalCard(p.id);
    const card = recorded.slack.find((s) => s.method === "chat.postMessage" && s.body.channel === author.slack_user_id)!;
    expect(JSON.stringify(card.body.blocks)).toMatch(/posts automatically/);
    expect(JSON.stringify(card.body.blocks)).not.toContain("tv_approve");

    const result = await tick.runTick();
    expect((await post(p.id)).status).toBe("published");
    expect((await pool.query("SELECT count(*)::int AS n FROM tv_engagement_pings")).rows[0].n).toBe(0);
    expect(result.steps.metricsPrompts).toBe("off (autopilot)");
  });

  it("uploads the image card through the Images API when the post has one", async () => {
    const m = await makeMember({});
    const asset = (
      await pool.query("INSERT INTO tv_image_assets (template, png, width, height, alt_text) VALUES ('card', $1, 1, 1, 'alt words') RETURNING id", [Buffer.from([137, 80, 78, 71])])
    ).rows[0];
    const p = await makePost(m.id, { scheduledFor: istTuesday(9, 0) });
    await pool.query("UPDATE tv_posts SET image_asset_id = $2 WHERE id = $1", [p.id, asset.id]);
    await tick.runTick();
    expect(recorded.imageUploads).toBe(1);
    expect(recorded.linkedinPosts[0]!.body.content).toEqual({ media: { id: "urn:li:image:TEST", altText: "alt words" } });
  });

  it("fails a stale publishing claim instead of risking a double post", async () => {
    const m = await makeMember({});
    const p = await makePost(m.id, { status: "publishing", scheduledFor: istTuesday(9, 0) });
    await pool.query("UPDATE tv_posts SET claimed_at = $2, claim_token = 'dead' WHERE id = $1", [p.id, istTuesday(9, 30)]);
    await tick.runTick();
    const after = await post(p.id);
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/may or may not be live/);
    expect(recorded.linkedinPosts).toHaveLength(0);
  });

  it("sends day-50 reauth reminders once", async () => {
    const m = await makeMember({ tokenDaysLeft: 9 });
    await tick.runTick();
    tv.setClock(() => istTuesday(11, 0));
    await tick.runTick();
    const dms = recorded.slack.filter((s) => s.method === "chat.postMessage" && s.body.channel === m.slack_user_id && /expires in/.test(s.body.text));
    expect(dms).toHaveLength(1);
  });
});
