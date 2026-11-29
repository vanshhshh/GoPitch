/** Small pure units: state machine, Slack signatures, LinkedIn error classification and little text. */
import { describe, expect, it } from "vitest";
import { assertTransition, canTransition, InvalidTransitionError, POST_STATUSES } from "../../src/teamvoice/stateMachine";
import { signSlackBody, verifySlackSignature } from "../../src/teamvoice/slack/client";
import { classifyLinkedInError, toLittleText } from "../../src/teamvoice/linkedin/client";
import { chooseTeammates } from "../../src/teamvoice/services/engagement";
import { auditProfileText, validateKit } from "../../src/teamvoice/services/profileKit";
import { publishBackoffMs } from "../../src/teamvoice/services/publisher";

describe("post state machine", () => {
  it("allows the happy path", () => {
    for (const [a, b] of [
      ["draft", "pending_approval"],
      ["pending_approval", "scheduled"],
      ["scheduled", "publishing"],
      ["publishing", "published"],
    ] as const) {
      expect(canTransition(a, b)).toBe(true);
    }
  });

  it("never lets a post skip approval or leave a terminal state", () => {
    expect(canTransition("draft", "publishing")).toBe(false);
    expect(canTransition("pending_approval", "publishing")).toBe(false);
    expect(canTransition("needs_human", "approved")).toBe(false);
    for (const terminal of ["published", "skipped", "rejected"] as const) {
      for (const to of POST_STATUSES) expect(canTransition(terminal, to)).toBe(false);
    }
    expect(() => assertTransition("published", "draft")).toThrow(InvalidTransitionError);
  });

  it("handles retries and failures", () => {
    expect(canTransition("publishing", "approved")).toBe(true);
    expect(canTransition("publishing", "failed")).toBe(true);
    expect(canTransition("failed", "pending_approval")).toBe(true);
    expect(canTransition("failed", "publishing")).toBe(false);
  });
});

describe("Slack signature verification", () => {
  const secret = "8f742231b10e8888abcd99yyyzzz85a5";
  const body = "payload=%7B%22type%22%3A%22block_actions%22%7D";
  const ts = "1700000000";

  it("accepts a valid signature", () => {
    expect(verifySlackSignature({ signingSecret: secret, timestamp: ts, signature: signSlackBody(secret, ts, body), rawBody: body, nowSeconds: 1700000010 })).toBe(true);
  });

  it("rejects a wrong secret, tampered body, stale timestamp or missing headers", () => {
    const sig = signSlackBody(secret, ts, body);
    expect(verifySlackSignature({ signingSecret: "other", timestamp: ts, signature: sig, rawBody: body, nowSeconds: 1700000010 })).toBe(false);
    expect(verifySlackSignature({ signingSecret: secret, timestamp: ts, signature: sig, rawBody: `${body}x`, nowSeconds: 1700000010 })).toBe(false);
    expect(verifySlackSignature({ signingSecret: secret, timestamp: ts, signature: sig, rawBody: body, nowSeconds: 1700000000 + 301 })).toBe(false);
    expect(verifySlackSignature({ signingSecret: secret, timestamp: undefined, signature: sig, rawBody: body })).toBe(false);
    expect(verifySlackSignature({ signingSecret: "", timestamp: ts, signature: sig, rawBody: body, nowSeconds: 1700000010 })).toBe(false);
  });
});

describe("LinkedIn error classification", () => {
  it("classifies by status", () => {
    expect(classifyLinkedInError(401, "{}")).toMatchObject({ kind: "token_expired", retryable: false });
    expect(classifyLinkedInError(403, '{"message":"Not enough permissions"}')).toMatchObject({ kind: "forbidden", retryable: false });
    expect(classifyLinkedInError(429, "", "120")).toMatchObject({ kind: "rate_limited", retryable: true, retryAfterMs: 120_000 });
    expect(classifyLinkedInError(503, "")).toMatchObject({ kind: "server", retryable: true });
    expect(classifyLinkedInError(422, '{"message":"Content is a duplicate"}')).toMatchObject({ kind: "content", retryable: false, message: expect.stringContaining("duplicate") });
    expect(classifyLinkedInError(null, "socket hang up")).toMatchObject({ kind: "network", retryable: false });
  });

  it("backs off exponentially, honouring Retry-After", () => {
    expect(publishBackoffMs(1, null)).toBe(120_000);
    expect(publishBackoffMs(3, null)).toBe(480_000);
    expect(publishBackoffMs(20, null)).toBe(3_600_000);
    expect(publishBackoffMs(1, 300_000)).toBe(300_000);
  });
});

describe("little text escaping", () => {
  it("escapes reserved characters and templates hashtags", () => {
    expect(toLittleText("Rated (7/10) *cats* @you [x] <y> ~z_ \\")).toBe("Rated \\(7/10\\) \\*cats\\* \\@you \\[x\\] \\<y\\> \\~z\\_ \\\\");
    expect(toLittleText("ship it #buildinpublic now")).toBe("ship it {hashtag|\\#|buildinpublic} now");
    expect(toLittleText("#first word")).toBe("{hashtag|\\#|first} word");
    expect(toLittleText("issue#12 stays")).toBe("issue\\#12 stays");
  });
});

describe("teammate rotation", () => {
  it("prefers teammates least paired with the author, then least busy", () => {
    const chosen = chooseTeammates(
      [
        { id: "often", pairCount: 5, recentLoad: 0 },
        { id: "never1", pairCount: 0, recentLoad: 3 },
        { id: "never2", pairCount: 0, recentLoad: 1 },
        { id: "once", pairCount: 1, recentLoad: 0 },
      ],
      3,
      "seed"
    );
    expect(chosen).toEqual(["never2", "never1", "once"]);
  });

  it("varies who gets picked among equals", () => {
    const equals = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, pairCount: 0, recentLoad: 0 }));
    const picks = new Set(["a", "b", "c", "d", "e"].map((s) => chooseTeammates(equals, 3, s).join(",")));
    expect(picks.size).toBeGreaterThan(1);
  });
});

describe("profile kit validation and audit", () => {
  const kit = {
    headline: "Growth Associate at GoPitch. I read founder cold emails so investors do not have to suffer.",
    about: "I work on growth at GoPitch, the fundraising platform. Most days I read outreach, talk to founders and turn what I learn into better defaults. ".repeat(3),
    featured_ideas: ["My cold email autopsy series", "A teardown template", "Rated out of 10 cats"],
    banner_concept: "Soft lilac background, one line in bold: deadpan notes on fundraising.",
    experience_entry: "Growth Associate. I run founder research and content experiments for GoPitch.",
  };

  it("requires the real role and blocks em dashes and copies of teammates", () => {
    expect(validateKit(kit, { roleTitle: "Growth Associate", facts: [], neverSay: [], teammateKits: [] })).toEqual([]);
    const wrongRole = validateKit({ ...kit, experience_entry: "Head of Growth at GoPitch." }, { roleTitle: "Growth Associate", facts: [], neverSay: [], teammateKits: [] });
    expect(wrongRole.map((v) => v.message).join(" ")).toMatch(/real role/);
    expect(validateKit({ ...kit, headline: "Growth \u2014 GoPitch" }, { roleTitle: "Growth Associate", facts: [], neverSay: [], teammateKits: [] }).map((v) => v.code)).toContain("em_dash");
    expect(validateKit(kit, { roleTitle: "Growth Associate", facts: [], neverSay: [], teammateKits: [kit] }).map((v) => v.code)).toContain("too_similar");
  });

  it("scores pasted profiles and lists gaps", () => {
    const good = auditProfileText(`${kit.headline}\n${kit.about}\n${kit.experience_entry}`, kit, "Growth Associate");
    expect(good.score).toBeGreaterThanOrEqual(90);
    const bad = auditProfileText("Passionate marketer \u2014 dream big. Thrilled to announce things.", kit, "Growth Associate");
    expect(bad.score).toBeLessThan(30);
    expect(bad.gaps.join(" ")).toMatch(/GoPitch is not mentioned/);
  });
});
