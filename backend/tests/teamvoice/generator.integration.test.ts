import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("../../src/lib/db", async () => await import("../integration/testDb"));

import { applyTvEnv, clearTeamVoice, istTuesday, makeMember, recorded, resetRecorded, server } from "./harness";
import { getTestDb, pool } from "../integration/testDb";
import type { LlmRequest } from "../../src/teamvoice/llm";

let tv: typeof import("../../src/teamvoice/db");
let llm: typeof import("../../src/teamvoice/llm");
let gen: typeof import("../../src/teamvoice/services/generator");

const LINK = "https://gopitch.in";
const GOOD = (variant: string) =>
  ({
    a: "Your cold email opener is about you. It should be about them.\nI spent the week reading founder outreach and the best ones started with the investor's own thesis, not the founder's backstory. Swap the first sentence and see what happens.",
    b: "okay but hear me out: subject lines are tiny job interviews\nrated a week of founder subject lines out of 10 cats 🐈 and the winners all named something specific about the fund. vague ones got a polite 2/10 cats.",
    c: "The chai had gone cold by the time she found the problem.\nHer deck was fine. Her list was the issue: every name on it invested two stages after hers. We rebuilt the list together, quietly, line by line, and the next week felt different.",
  })[variant]!;

function reply(body: string, factIds: string[] = []) {
  return JSON.stringify({ body, first_comment: `This is the tool we use for that: ${LINK}`, fact_ids_used: factIds, image_title: "Cold emails, briefly" });
}

beforeAll(async () => {
  applyTvEnv();
  server.listen({ onUnhandledRequest: "bypass" });
  await getTestDb();
  tv = await import("../../src/teamvoice/db");
  llm = await import("../../src/teamvoice/llm");
  gen = await import("../../src/teamvoice/services/generator");
});

afterAll(() => {
  server.close();
  tv.setClock(null);
  llm.setLlmProvider(null);
});

beforeEach(async () => {
  server.resetHandlers();
  resetRecorded();
  await clearTeamVoice();
  tv.setClock(() => istTuesday(18, 0)); // after the plan hour: plans Wednesday
});

async function draftFor(memberId: string, format = "hot_take") {
  return (
    await pool.query(
      "INSERT INTO tv_posts (member_id, format, status, slot_date, scheduled_for) VALUES ($1, $2, 'draft', '2026-12-02', $3) RETURNING id",
      [memberId, format, new Date(Date.UTC(2026, 11, 2, 5, 0))]
    )
  ).rows[0].id as string;
}

describe("draft generator", () => {
  it("regenerates when the safety checks fail and feeds the violations back", async () => {
    const fact = (await pool.query("INSERT INTO tv_fact_bank (category, text, approved_by) VALUES ('stat', 'Founders on GoPitch sent 1,240 investor emails in October.', 'admin') RETURNING id")).rows[0].id;
    const mock = new llm.MockLlmProvider((_req: LlmRequest, i: number) =>
      i === 0 ? reply(`We are thrilled to announce 300% growth — huge.\n${GOOD("a")}`) : reply(`${GOOD("a")}\nFounders sent 1,240 investor emails last month.`, [fact])
    );
    llm.setLlmProvider(mock);
    const m = await makeMember({ name: "Asha" });
    const id = await draftFor(m.id);

    expect(await gen.generateForPost(id)).toBe("pending_approval");
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[1]!.prompt).toMatch(/previous draft was rejected/);
    expect(mock.calls[1]!.prompt).toMatch(/em dash/);
    expect(mock.calls[1]!.prompt).toMatch(/300%/);
    expect(mock.calls[1]!.prompt).toMatch(/thrilled to announce/);
    expect(mock.calls[0]!.system).toMatch(/No em dashes/);
    expect(mock.calls[0]!.prompt).toContain(`[${fact}]`);

    const row = (await pool.query("SELECT * FROM tv_posts WHERE id = $1", [id])).rows[0];
    expect(row.status).toBe("pending_approval");
    expect(row.fact_ids).toEqual([fact]);
    expect(row.first_comment).toContain(LINK);
    expect(row.generation_attempts).toBe(1);
    // Approval card went to her Slack DM.
    const card = recorded.slack.find((s) => s.method === "chat.postMessage" && s.body.channel === m.slack_user_id);
    expect(card?.body.blocks.some((b: any) => b.type === "actions" && b.elements.some((e: any) => e.action_id === "tv_approve"))).toBe(true);
  });

  it("parks the draft as needs_human after 1 + N failing attempts", async () => {
    const mock = new llm.MockLlmProvider(() => reply("Dream big — never give up.\nKeep hustling, friends, the journey continues and the sky is the limit for all of us here."));
    llm.setLlmProvider(mock);
    const m = await makeMember({});
    const id = await draftFor(m.id);
    expect(await gen.generateForPost(id)).toBe("needs_human");
    expect(mock.calls).toHaveLength(4);
    const row = (await pool.query("SELECT * FROM tv_posts WHERE id = $1", [id])).rows[0];
    expect(row.status).toBe("needs_human");
    expect(row.violations.map((v: any) => v.code)).toEqual(expect.arrayContaining(["em_dash", "banned_phrase"]));
  });

  it("refuses near-duplicates across members", async () => {
    const mock = new llm.MockLlmProvider((_r, i) => (i < 2 ? reply(GOOD("a")) : reply(GOOD("b"))));
    llm.setLlmProvider(mock);
    const one = await makeMember({ name: "One" });
    const two = await makeMember({ name: "Two" });
    expect(await gen.generateForPost(await draftFor(one.id))).toBe("pending_approval");
    const second = await draftFor(two.id);
    expect(await gen.generateForPost(second)).toBe("pending_approval");
    expect(mock.calls).toHaveLength(3); // the copy was rejected once
    expect(mock.calls[2]!.prompt).toMatch(/Too close to another recent post/);
    const row = (await pool.query("SELECT body FROM tv_posts WHERE id = $1", [second])).rows[0];
    expect(row.body).toBe(GOOD("b"));
  });

  it("treats non-JSON replies as a violation and retries", async () => {
    const mock = new llm.MockLlmProvider((_r, i) => (i === 0 ? "sorry, here is a post: blah" : reply(GOOD("c"))));
    llm.setLlmProvider(mock);
    const m = await makeMember({});
    expect(await gen.generateForPost(await draftFor(m.id, "story"))).toBe("pending_approval");
    expect(mock.calls[1]!.prompt).toMatch(/not the JSON object/);
  });

  it("never uses placeholder facts in production mode", async () => {
    await pool.query("INSERT INTO tv_fact_bank (category, text, approved_by, is_placeholder) VALUES ('stat', '[PLACEHOLDER] 999 founders', 'seed', true)");
    const mock = new llm.MockLlmProvider(() => reply(GOOD("a")));
    llm.setLlmProvider(mock);
    const m = await makeMember({});
    await gen.generateForPost(await draftFor(m.id));
    expect(mock.calls[0]!.prompt).not.toContain("PLACEHOLDER");
  });

  it("plans a day once: staggered slots, distinct formats, connected+confirmed members only", async () => {
    llm.setLlmProvider(new llm.MockLlmProvider(() => reply(GOOD("a"))));
    const members = [];
    for (let i = 0; i < 4; i++) members.push(await makeMember({ name: `P${i}`, perWeek: 5 }));
    await makeMember({ name: "Disconnected", connected: false, perWeek: 5 });
    const unconfirmed = await makeMember({ name: "Unconfirmed", perWeek: 5 });
    await pool.query("UPDATE tv_voice_profiles SET confirmed = false WHERE member_id = $1", [unconfirmed.id]);

    expect(gen.planTargetDate(tv.now())).toBe("2026-12-02");
    const first = await gen.planDay("2026-12-02");
    expect(first).toEqual({ planned: 4, skipped: false });
    expect(await gen.planDay("2026-12-02")).toEqual({ planned: 0, skipped: true });

    const rows = (await pool.query("SELECT member_id, format, scheduled_for FROM tv_posts ORDER BY scheduled_for")).rows;
    expect(rows.map((r) => r.member_id).sort()).toEqual(members.map((m) => m.id).sort());
    expect(new Set(rows.map((r) => r.format)).size).toBe(4);
    for (let i = 1; i < rows.length; i++) {
      expect(new Date(rows[i].scheduled_for).getTime() - new Date(rows[i - 1].scheduled_for).getTime()).toBeGreaterThanOrEqual(60 * 60_000);
    }
  });

  it("guards the daily LLM budget", async () => {
    process.env.TEAMVOICE_LLM_DAILY_BUDGET = "2";
    llm.setLlmProvider(new llm.MockLlmProvider(() => "{}"));
    const client = llm.getLlm();
    await client.generate({ system: "s", prompt: "p" });
    await client.generate({ system: "s", prompt: "p" });
    await expect(client.generate({ system: "s", prompt: "p" })).rejects.toMatchObject({ kind: "budget_exhausted" });
    process.env.TEAMVOICE_LLM_DAILY_BUDGET = "500";
  });

  it("defers drafts (releases the lease) when the budget runs out mid-tick", async () => {
    process.env.TEAMVOICE_LLM_DAILY_BUDGET = "1";
    llm.setLlmProvider(new llm.MockLlmProvider(() => "not json"));
    const m = await makeMember({});
    const id = await draftFor(m.id);
    const out = await gen.generatePendingDrafts(5);
    expect(out).toEqual({ generated: 0, needsHuman: 0 });
    const row = (await pool.query("SELECT status, claim_token FROM tv_posts WHERE id = $1", [id])).rows[0];
    expect(row).toEqual({ status: "draft", claim_token: null });
    process.env.TEAMVOICE_LLM_DAILY_BUDGET = "500";
  });
});

describe("voice onboarding", () => {
  it("drafts a profile from samples, strips em dashes, and needs 3 samples or a questionnaire", async () => {
    const { draftVoiceProfile } = await import("../../src/teamvoice/services/voiceProfiles");
    llm.setLlmProvider(
      new llm.MockLlmProvider(() =>
        JSON.stringify({ persona_name: "Dry Wit", tone_description: "Flat delivery — sharp punchlines.", favorite_words: ["noted"], emoji_habits: "rare", sentence_length: "short", never_say: ["amazing"], signature_formats: ["three lines"] })
      )
    );
    const sample = "Apparently I have opinions about subject lines now. Noted. Anyway, here is the one that worked.";
    const draft = await draftVoiceProfile({ samples: [sample, sample, sample] });
    expect(draft.tone_description).toBe("Flat delivery, sharp punchlines.");
    expect(draft.sample_posts).toHaveLength(3);
    await expect(draftVoiceProfile({ samples: [sample] })).rejects.toThrow(/3 to 5 sample posts/);
  });
});

describe("profile kit", () => {
  it("regenerates until the kit states her real role, then sends a copy-paste checklist", async () => {
    const { generateKit } = await import("../../src/teamvoice/services/profileKit");
    const kit = (role: string) =>
      JSON.stringify({
        headline: "I read founder cold emails so investors enjoy their inbox again. Growth at GoPitch.",
        about: "Most of my week is reading investor outreach, talking to founders and turning patterns into better defaults inside GoPitch. ".repeat(4),
        featured_ideas: ["Cold email autopsy series", "Subject line teardown", "Rated out of 10 cats"],
        banner_concept: "Blush background, bold line: notes from the founder inbox.",
        experience_entry: `${role}. I run founder research and content experiments at GoPitch.`,
      });
    const mock = new llm.MockLlmProvider((_r, i) => (i === 0 ? kit("Head of Growth") : kit("Growth Associate")));
    llm.setLlmProvider(mock);
    const m = await makeMember({ role: "Growth Associate" });
    const saved = await generateKit(m.id, "test");
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[1]!.prompt).toMatch(/real role, "Growth Associate"/);
    expect(saved.status).toBe("sent");
    expect(saved.version).toBe(1);
    const card = recorded.slack.find((s) => s.body.channel === m.slack_user_id && /profile kit/.test(s.body.text));
    const urls = JSON.stringify(card?.body.blocks);
    expect(urls).toContain("https://www.linkedin.com/in/me/edit/forms/intro/new/");
    expect(urls).toContain("LinkedIn does not allow profile edits through its API");
  });
});

describe("analytics loop", () => {
  it("records manual metrics, builds the weekly report and shifts format weights", async () => {
    const { recordMetrics, runWeeklyReport } = await import("../../src/teamvoice/services/analytics");
    const a = await makeMember({ name: "Alpha" });
    const b = await makeMember({ name: "Beta" });
    const mk = async (memberId: string, format: string, hook: string) =>
      (
        await pool.query(
          `INSERT INTO tv_posts (member_id, format, body, status, slot_date, scheduled_for, published_at) VALUES ($1, $2, $3, 'published', '2026-11-30', $4, $4) RETURNING id`,
          [memberId, format, `${hook}\nrest of the post`, new Date(Date.UTC(2026, 10, 30, 6))]
        )
      ).rows[0].id;
    const hot = await mk(a.id, "hot_take", "Warm intros are overrated");
    const poll = await mk(b.id, "poll", "Spreadsheet or CRM?");
    const actor = (id: string) => ({ memberId: id, isAdmin: false, label: `member:${id}` });
    await recordMetrics(hot, actor(a.id), { impressions: 5000, reactions: 120, comments: 30, reposts: 5 });
    await recordMetrics(poll, actor(b.id), { impressions: 800, reactions: 10, comments: 2, reposts: 0 });
    await expect(recordMetrics(hot, actor(b.id), { impressions: 1 })).rejects.toThrow(/your own posts/);

    const report = await runWeeklyReport();
    expect(report.posts).toBe(2);
    expect(report.byFormat[0]!.format).toBe("hot_take");
    expect(report.topHooks[0]!.hook).toBe("Warm intros are overrated");
    expect(report.weights.hot_take).toBeGreaterThan(1);
    expect(report.weights.poll).toBeLessThan(1);
    const stored = (await pool.query("SELECT format, weight FROM tv_format_weights WHERE format IN ('hot_take','poll') ORDER BY format")).rows;
    expect(stored.map((r) => r.format)).toEqual(["hot_take", "poll"]);
    expect(recorded.slack.some((s) => s.body.channel === "C_REPORT" && JSON.stringify(s.body.blocks).includes("Top hooks"))).toBe(true);
  });
});

describe("reply assistant", () => {
  it("drafts replies and flags rule breaks without posting anything", async () => {
    const { draftReplies } = await import("../../src/teamvoice/services/engagement");
    llm.setLlmProvider(new llm.MockLlmProvider(() => JSON.stringify({ replies: ["Fair point. The list mattered more than the deck.", "Totally — we grew 500% doing this."] })));
    const m = await makeMember({});
    const out = await draftReplies(m.id, ["Was it the deck?", "Did this work for you?"], "Her deck was fine. The list was the issue.");
    expect(out[0]!.warnings).toEqual([]);
    expect(out[1]!.warnings.join(" ")).toMatch(/em dash/);
    expect(out[1]!.warnings.join(" ")).toMatch(/500%/);
    expect(recorded.linkedinComments).toHaveLength(0);
  });
});

describe("Gemini adapter", () => {
  it("retries 429/5xx with backoff and returns the text", async () => {
    let calls = 0;
    const seenKeys: (string | null)[] = [];
    server.use(
      http.post("https://generativelanguage.googleapis.com/v1beta/models/:model", ({ request }) => {
        calls++;
        seenKeys.push(request.headers.get("x-goog-api-key"));
        if (calls === 1) return new HttpResponse(null, { status: 429, headers: { "retry-after": "2" } });
        if (calls === 2) return new HttpResponse(null, { status: 503 });
        return HttpResponse.json({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] });
      })
    );
    const sleeps: number[] = [];
    const g = new llm.GeminiProvider({ apiKey: "gem-key", model: "gemini-2.5-flash", maxRetries: 3, timeoutMs: 5000, sleep: async (ms) => void sleeps.push(ms) });
    expect(await g.generate({ system: "s", prompt: "p", json: true })).toBe('{"ok":true}');
    expect(calls).toBe(3);
    expect(sleeps).toEqual([2000, 2000]);
    expect(seenKeys.every((k) => k === "gem-key")).toBe(true);
  });

  it("gives up after max retries with a rate_limited error", async () => {
    server.use(http.post("https://generativelanguage.googleapis.com/v1beta/models/:model", () => new HttpResponse(null, { status: 429 })));
    const g = new llm.GeminiProvider({ apiKey: "k", model: "m", maxRetries: 2, timeoutMs: 5000, sleep: async () => {} });
    await expect(g.generate({ system: "s", prompt: "p" })).rejects.toMatchObject({ kind: "rate_limited" });
  });
});
