import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("../../src/lib/db", async () => await import("../integration/testDb"));

import { applyTvEnv, clearTeamVoice, istTuesday, makeMember, makePost, recorded, resetRecorded, server } from "./harness";
import { getTestDb, pool } from "../integration/testDb";
import { api, createUser } from "../integration/helpers";
import type { Express } from "express";

let app: Express;
let client: ReturnType<typeof api>;
let signToken: (p: any) => string;
let tv: typeof import("../../src/teamvoice/db");

beforeAll(async () => {
  applyTvEnv();
  server.listen({ onUnhandledRequest: "bypass" });
  await getTestDb();
  app = (await import("../../src/app")).app;
  signToken = (await import("../../src/lib/auth")).signToken;
  tv = await import("../../src/teamvoice/db");
  client = api(app);
});

afterAll(() => {
  server.close();
  tv.setClock(null);
});

beforeEach(async () => {
  server.resetHandlers();
  resetRecorded();
  await clearTeamVoice();
  await pool.query("DELETE FROM users WHERE email LIKE '%@gopitch.test'");
  tv.setClock(() => istTuesday(10, 0));
  process.env.TEAMVOICE_ALLOWED_EMAILS = "";
});

const reason = (location: string) => new URL(location).searchParams.get("reason") ?? "";

/** A GoPitch login + allowlist entry + (optionally) a tv_members row for the same email. */
async function teammate(opts: { member?: boolean; admin?: boolean; connected?: boolean } = {}) {
  const email = `${Math.random().toString(36).slice(2, 8)}@gopitch.test`;
  if (!opts.admin) process.env.TEAMVOICE_ALLOWED_EMAILS = [process.env.TEAMVOICE_ALLOWED_EMAILS, email].filter(Boolean).join(",");
  const user = await createUser(signToken, { email: opts.admin ? "boss@gopitch.test" : email });
  const member = opts.member === false ? null : await makeMember({ email: opts.admin ? "boss@gopitch.test" : email, connected: opts.connected ?? false });
  return { token: user.token, member };
}

describe("access control", () => {
  it("hides the tool from users who are not on the allowlist", async () => {
    const outsider = await createUser(signToken, { email: "outsider@gopitch.test" });
    expect((await client.get("/internal/teamvoice/me", outsider.token)).status).toBe(404);
    expect((await client.get("/internal/teamvoice/me")).status).toBe(401);
  });

  it("separates members from admins", async () => {
    const { token } = await teammate();
    const me = await client.get("/internal/teamvoice/me", token);
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ isAdmin: false, connection: { status: "not_connected" } });
    expect((await client.get("/internal/teamvoice/admin/overview", token)).status).toBe(403);
  });
});

describe("LinkedIn OAuth", () => {
  async function startFlow(token: string) {
    const connect = await client.post("/internal/teamvoice/linkedin/connect", token);
    expect(connect.status).toBe(200);
    const startUrl = new URL(connect.body.url);
    expect(startUrl.origin).toBe("http://api.test");
    const start = await client.get(`${startUrl.pathname}${startUrl.search}`);
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.location!);
    expect(authorize.origin + authorize.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(authorize.searchParams.get("scope")).toBe("openid profile w_member_social");
    expect(authorize.searchParams.get("client_id")).toBe("li-client");
    const cookie = (start.headers["set-cookie"] as unknown as string[]).find((c) => c.startsWith("tv_li_csrf="))!;
    expect(cookie).toMatch(/HttpOnly/i);
    return { state: authorize.searchParams.get("state")!, cookie: cookie.split(";")[0]!, startPath: `${startUrl.pathname}${startUrl.search}` };
  }

  it("connects with state + CSRF cookie and stores the token encrypted", async () => {
    const { token, member } = await teammate();
    const { state, cookie } = await startFlow(token);
    const cb = await client.get(`/internal/teamvoice/linkedin/callback?code=good-code&state=${encodeURIComponent(state)}`).set("Cookie", cookie);
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe("http://app.test/internal/team?linkedin=connected");

    const m = (await pool.query("SELECT linkedin_person_urn, linkedin_name FROM tv_members WHERE id = $1", [member!.id])).rows[0];
    expect(m).toEqual({ linkedin_person_urn: "urn:li:person:abc123", linkedin_name: "Real LinkedIn Name" });
    const t = (await pool.query("SELECT access_token_enc, expires_at FROM tv_linkedin_tokens WHERE member_id = $1", [member!.id])).rows[0];
    expect(t.access_token_enc).not.toContain("PLAINTEXT");
    const { decryptSecret } = await import("../../src/teamvoice/crypto");
    expect(decryptSecret(t.access_token_enc)).toBe("li-access-token-PLAINTEXT");
    expect(Math.round((new Date(t.expires_at).getTime() - tv.now().getTime()) / 86_400_000)).toBe(60);

    const me = await client.get("/internal/teamvoice/me", token);
    expect(me.body.connection).toMatchObject({ status: "connected", daysLeft: 60 });
    // Never echo the token.
    expect(JSON.stringify(me.body)).not.toContain("PLAINTEXT");
  });

  it("rejects a callback without the CSRF cookie, a reused state, and a reused start link", async () => {
    const { token } = await teammate();
    const { state, cookie, startPath } = await startFlow(token);
    expect((await client.get(startPath)).headers.location).toMatch(/linkedin=error/);

    const noCookie = await client.get(`/internal/teamvoice/linkedin/callback?code=good-code&state=${encodeURIComponent(state)}`);
    expect(noCookie.headers.location).toMatch(/linkedin=error/);
    expect(reason(noCookie.headers.location!)).toMatch(/Security check failed/);
    // The state was consumed by the failed attempt, so even the right cookie cannot reuse it.
    const reuse = await client.get(`/internal/teamvoice/linkedin/callback?code=good-code&state=${encodeURIComponent(state)}`).set("Cookie", cookie);
    expect(reason(reuse.headers.location!)).toMatch(/already used/);
  });

  it("refuses a LinkedIn account already linked to another member", async () => {
    const other = await makeMember({});
    await pool.query("UPDATE tv_members SET linkedin_person_urn = 'urn:li:person:abc123' WHERE id = $1", [other.id]);
    const { token } = await teammate();
    const { state, cookie } = await startFlow(token);
    const cb = await client.get(`/internal/teamvoice/linkedin/callback?code=good-code&state=${encodeURIComponent(state)}`).set("Cookie", cookie);
    expect(reason(cb.headers.location!)).toMatch(/already connected to another/);
  });

  it("reports a failed code exchange without leaking details", async () => {
    const { token } = await teammate();
    const { state, cookie } = await startFlow(token);
    const cb = await client.get(`/internal/teamvoice/linkedin/callback?code=bad-code&state=${encodeURIComponent(state)}`).set("Cookie", cookie);
    expect(reason(cb.headers.location!)).toMatch(/LinkedIn connection failed/);
  });
});

describe("approvals from the dashboard", () => {
  it("only the author can approve; an admin can skip but not approve", async () => {
    const author = await teammate({ connected: true });
    const other = await teammate({ connected: true });
    const admin = await teammate({ admin: true, member: false });
    const p = await makePost(author.member!.id, { status: "pending_approval", scheduledFor: istTuesday(15, 0) });

    expect((await client.post(`/internal/teamvoice/posts/${p.id}/approve`, other.token)).status).toBe(403);
    expect((await client.post(`/internal/teamvoice/posts/${p.id}/approve`, admin.token)).status).toBe(403);
    const ok = await client.post(`/internal/teamvoice/posts/${p.id}/approve`, author.token);
    expect(ok.status).toBe(200);
    expect(ok.body.post.status).toBe("scheduled");
    expect((await client.post(`/internal/teamvoice/posts/${p.id}/approve`, author.token)).status).toBe(409);
    expect((await client.post(`/internal/teamvoice/posts/${p.id}/skip`, admin.token)).status).toBe(200);
  });

  it("approving after the slot passed queues it for the next window", async () => {
    const author = await teammate({ connected: true });
    tv.setClock(() => istTuesday(21, 0));
    const p = await makePost(author.member!.id, { status: "pending_approval", scheduledFor: istTuesday(9, 0) });
    const res = await client.post(`/internal/teamvoice/posts/${p.id}/approve`, author.token);
    expect(res.body.post.status).toBe("scheduled");
    expect(new Date(res.body.post.scheduled_for).toISOString()).toBe("2026-12-02T02:30:00.000Z");
  });

  it("re-checks edits against the rules and requires re-approval", async () => {
    const author = await teammate({ connected: true });
    const p = await makePost(author.member!.id, { status: "scheduled", scheduledFor: istTuesday(15, 0) });
    const bad = await client.post(`/internal/teamvoice/posts/${p.id}/edit`, author.token).send({
      body: "Thrilled to announce \u2014 we grew 400%!\nVisit gopitch.in now for more about all of this and more and more.",
      first_comment: "no link",
    });
    expect(bad.status).toBe(422);
    expect(bad.body.violations.map((v: any) => v.code)).toEqual(expect.arrayContaining(["em_dash", "banned_phrase", "unbacked_number", "link_in_body", "first_comment_missing_link"]));

    const good = await client.post(`/internal/teamvoice/posts/${p.id}/edit`, author.token).send({
      body: "Investors read the first line and decide.\nSo I rewrote mine five times this week. The winner named the fund's last bet and asked one question. That is the whole trick.",
      first_comment: "Where we help with this: https://gopitch.in",
    });
    expect(good.status).toBe(200);
    expect(good.body.post.status).toBe("pending_approval");

    const both = await client.post(`/internal/teamvoice/posts/${p.id}/edit`, author.token).send({
      body: "Investors read the first line and decide.\nSo I rewrote mine five times this week. The winner named the fund's last bet and asked one question. Tiny change, big difference in tone.",
      first_comment: "Where we help with this: https://gopitch.in",
      approve: true,
    });
    expect(both.body.post.status).toBe("scheduled");
  });

  it("a rejection disables trusted auto-post", async () => {
    const author = await teammate({ connected: true });
    await pool.query("UPDATE tv_members SET trusted_autopost = true WHERE id = $1", [author.member!.id]);
    const p = await makePost(author.member!.id, { status: "pending_approval", scheduledFor: istTuesday(15, 0) });
    expect((await client.post(`/internal/teamvoice/posts/${p.id}/reject`, author.token).send({ reason: "not me" })).status).toBe(200);
    expect((await pool.query("SELECT trusted_autopost FROM tv_members WHERE id = $1", [author.member!.id])).rows[0].trusted_autopost).toBe(false);
  });
});

describe("admin", () => {
  it("manages members, the trusted flag, facts, topics, the kill switch and the audit log", async () => {
    const admin = await teammate({ admin: true, member: false });
    const created = await client.post("/internal/teamvoice/admin/members", admin.token).send({ name: "New Person", email: "new@gopitch.test", role_title: "Growth Intern" });
    expect(created.status).toBe(201);
    const id = created.body.member.id;
    // Trusted requires a live LinkedIn connection.
    expect((await client.post(`/internal/teamvoice/admin/members/${id}/trusted`, admin.token).send({ trusted: true })).status).toBe(409);
    expect((await client.patch(`/internal/teamvoice/admin/members/${id}`, admin.token).send({ paused: true })).body.member.paused).toBe(true);

    const fact = await client.post("/internal/teamvoice/admin/facts", admin.token).send({ category: "stat", text: "GoPitch has 12 people on the team." });
    expect(fact.status).toBe(201);
    expect(fact.body.fact.approved_by).toBe("admin:boss@gopitch.test");
    expect((await client.post("/internal/teamvoice/admin/facts", admin.token).send({ category: "stat", text: "A fact \u2014 with an em dash" })).status).toBe(400);
    expect((await client.delete(`/internal/teamvoice/admin/facts/${fact.body.fact.id}`, admin.token)).body.ok).toBe(true);

    const topic = await client.post("/internal/teamvoice/admin/topics", admin.token).send({ theme: "Decks", angle: "Rating deck fonts", format: "rating" });
    expect(topic.status).toBe(201);
    expect((await client.post("/internal/teamvoice/admin/topics", admin.token).send({ theme: "x", angle: "y", format: "tiktok" })).status).toBe(400);

    expect((await client.post("/internal/teamvoice/admin/pause", admin.token).send({ paused: true })).body.globallyPaused).toBe(true);
    const overview = await client.get("/internal/teamvoice/admin/overview", admin.token);
    expect(overview.body.globallyPaused).toBe(true);
    expect(overview.body.members.map((m: any) => m.email)).toContain("new@gopitch.test");

    const auditLog = await client.get("/internal/teamvoice/admin/audit", admin.token);
    expect(auditLog.body.entries.map((e: any) => e.action)).toEqual(expect.arrayContaining(["member_created", "member_updated", "fact_created", "topic_created", "kill_switch_on"]));
  });
});

describe("autopilot", () => {
  async function connectViaInvite(adminToken: string, memberId: string) {
    const invite = await client.post(`/internal/teamvoice/admin/members/${memberId}/invite`, adminToken);
    expect(invite.status).toBe(200);
    const startUrl = new URL(invite.body.url);
    const start = await client.get(`${startUrl.pathname}${startUrl.search}`);
    expect(start.status).toBe(302);
    const state = new URL(start.headers.location!).searchParams.get("state")!;
    const cookie = (start.headers["set-cookie"] as unknown as string[]).find((c) => c.startsWith("tv_li_csrf="))!.split(";")[0]!;
    return { invite, startPath: `${startUrl.pathname}${startUrl.search}`, state, cookie };
  }

  it("members only connect: invite DM, plain success page, auto persona and auto-posting", async () => {
    const admin = await teammate({ admin: true, member: false });
    const on = await client.post("/internal/teamvoice/admin/autopilot", admin.token).send({ enabled: true });
    expect(on.body).toMatchObject({ autopilot: true });

    // A member with no GoPitch account at all.
    // No Slack id needed: the admin gets the link and a ready-to-send consent message.
    const member = (await client.post("/internal/teamvoice/admin/members", admin.token).send({ name: "Priya Rao", email: "priya@gopitch.test", role_title: "Growth Associate" })).body.member;
    const { invite, state, cookie } = await connectViaInvite(admin.token, member.id);
    expect(invite.body.dmSent).toBe(false);
    expect(invite.body.message).toMatch(/publish posts about GoPitch on your LinkedIn automatically/);
    expect(invite.body.message).toContain(invite.body.url);
    expect(recorded.slack.filter((s) => s.method === "chat.postMessage")).toHaveLength(0);

    const cb = await client.get(`/internal/teamvoice/linkedin/callback?code=good-code&state=${encodeURIComponent(state)}`).set("Cookie", cookie);
    expect(cb.status).toBe(200);
    expect(cb.headers["content-type"]).toMatch(/html/);
    expect(cb.text).toMatch(/You're all set/);
    expect(cb.text).toMatch(/nothing else to do/);

    const row = (await pool.query("SELECT m.trusted_autopost, v.persona_name, v.confirmed FROM tv_members m JOIN tv_voice_profiles v ON v.member_id = m.id WHERE m.id = $1", [member.id])).rows[0];
    expect(row).toMatchObject({ trusted_autopost: true, confirmed: true });
    expect(row.persona_name).not.toBe("");

    // The next member gets a different persona.
    const second = (await client.post("/internal/teamvoice/admin/members", admin.token).send({ name: "Ana", email: "ana@gopitch.test", role_title: "Content Lead", slack_user_id: "UANA" })).body.member;
    await pool.query("UPDATE tv_members SET linkedin_person_urn = NULL WHERE id = $1", [member.id]); // free the mocked LinkedIn identity
    const flow2 = await connectViaInvite(admin.token, second.id);
    await client.get(`/internal/teamvoice/linkedin/callback?code=good-code&state=${encodeURIComponent(flow2.state)}`).set("Cookie", flow2.cookie);
    const personas = (await pool.query("SELECT persona_name FROM tv_voice_profiles WHERE member_id = ANY($1)", [[member.id, second.id]])).rows.map((r) => r.persona_name);
    expect(new Set(personas).size).toBe(2);
  });

  it("shows a plain error page for a reused invite link", async () => {
    const admin = await teammate({ admin: true, member: false });
    const m = await makeMember({ connected: false });
    const { startPath } = await connectViaInvite(admin.token, m.id);
    const again = await client.get(startPath);
    expect(again.status).toBe(400);
    expect(again.text).toMatch(/expired or was already used/);
  });

  it("a skip under autopilot keeps auto-posting on; turning autopilot off requires approvals again", async () => {
    const admin = await teammate({ admin: true, member: false });
    const author = await teammate({ connected: true });
    await client.post("/internal/teamvoice/admin/autopilot", admin.token).send({ enabled: true });
    expect((await pool.query("SELECT trusted_autopost FROM tv_members WHERE id = $1", [author.member!.id])).rows[0].trusted_autopost).toBe(true);

    const p = await makePost(author.member!.id, { status: "pending_approval", scheduledFor: istTuesday(15, 0) });
    expect((await client.post(`/internal/teamvoice/posts/${p.id}/skip`, author.token)).status).toBe(200);
    expect((await pool.query("SELECT trusted_autopost FROM tv_members WHERE id = $1", [author.member!.id])).rows[0].trusted_autopost).toBe(true);

    await client.post("/internal/teamvoice/admin/autopilot", admin.token).send({ enabled: false });
    expect((await pool.query("SELECT trusted_autopost FROM tv_members WHERE id = $1", [author.member!.id])).rows[0].trusted_autopost).toBe(false);
  });
});

describe("encryption key rotation", () => {
  it("re-encrypts tokens from the previous key and leaves current ones alone", async () => {
    const { encryptSecret, decryptSecret, needsReencryption } = await import("../../src/teamvoice/crypto");
    const { rotateTokens } = await import("../../scripts/teamvoiceRotateKey");
    const m = await makeMember({ connected: false });
    const oldKey = process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY!;
    await pool.query("INSERT INTO tv_linkedin_tokens (member_id, access_token_enc, expires_at, scopes) VALUES ($1, $2, now() + interval '30 days', 's')", [m.id, encryptSecret("live-token")]);

    process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY = "d".repeat(64);
    process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS = oldKey;
    try {
      expect(await rotateTokens({ dryRun: true })).toEqual({ rotated: 1, current: 0, failed: [] });
      expect(await rotateTokens({ dryRun: false })).toEqual({ rotated: 1, current: 0, failed: [] });
      expect(await rotateTokens({ dryRun: false })).toEqual({ rotated: 0, current: 1, failed: [] });
      const stored = (await pool.query("SELECT access_token_enc FROM tv_linkedin_tokens WHERE member_id = $1", [m.id])).rows[0].access_token_enc;
      delete process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS;
      expect(needsReencryption(stored)).toBe(false);
      expect(decryptSecret(stored)).toBe("live-token");
    } finally {
      process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY = oldKey;
      delete process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS;
    }
  });
});

describe("Slack signature on the interactivity endpoint", () => {
  it("rejects unsigned and badly signed requests", async () => {
    expect((await client.post("/internal/teamvoice/slack/interactions").type("form").send("payload={}")).status).toBe(401);
    const res = await client
      .post("/internal/teamvoice/slack/interactions")
      .set("X-Slack-Request-Timestamp", String(Math.floor(Date.now() / 1000)))
      .set("X-Slack-Signature", "v0=deadbeef")
      .type("form")
      .send("payload={}");
    expect(res.status).toBe(401);
    expect(recorded.slack).toHaveLength(0);
  });
});
