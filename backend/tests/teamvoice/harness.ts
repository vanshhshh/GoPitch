/**
 * Shared harness for Team Voice integration tests. Each test file must still declare
 *   vi.mock("../../src/lib/db", async () => await import("../integration/testDb"));
 * (vi.mock is hoisted per file). HTTP to LinkedIn, Slack and Gemini is intercepted by msw;
 * nothing leaves the machine.
 */
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { pool } from "../integration/testDb";
import { applyTestEnv } from "../integration/helpers";

export const TV_ENV = {
  TEAMVOICE_TOKEN_ENCRYPTION_KEY: "c".repeat(64),
  TEAMVOICE_TICK_SECRET: "tick-secret-for-tests",
  TEAMVOICE_ALLOWED_EMAILS: "",
  TEAMVOICE_ADMIN_EMAILS: "boss@gopitch.test",
  TEAMVOICE_LINKEDIN_CLIENT_ID: "li-client",
  TEAMVOICE_LINKEDIN_CLIENT_SECRET: "li-secret",
  TEAMVOICE_LINKEDIN_REDIRECT_URI: "http://api.test/internal/teamvoice/linkedin/callback",
  TEAMVOICE_PUBLIC_API_URL: "http://api.test",
  TEAMVOICE_DASHBOARD_URL: "http://app.test/internal/team",
  TEAMVOICE_SLACK_BOT_TOKEN: "xoxb-test",
  TEAMVOICE_SLACK_SIGNING_SECRET: "slack-signing-secret",
  TEAMVOICE_SLACK_REPORT_CHANNEL: "C_REPORT",
  TEAMVOICE_SLACK_ADMIN_CHANNEL: "C_ADMIN",
  TEAMVOICE_GOPITCH_LINK: "https://gopitch.in",
  TEAMVOICE_IMAGES_ENABLED: "false",
  TEAMVOICE_LLM_DAILY_BUDGET: "500",
  TEAMVOICE_MAX_REGENERATIONS: "3",
  TEAMVOICE_GENERATE_PER_TICK: "5",
};

export function applyTvEnv(extra: Record<string, string> = {}) {
  applyTestEnv();
  Object.assign(process.env, TV_ENV, extra);
}

// ---------- recorded traffic ----------

export interface Recorded {
  linkedinPosts: { headers: Record<string, string>; body: any }[];
  linkedinComments: { url: string; body: any }[];
  imageUploads: number;
  slack: { method: string; body: any }[];
  responseUrl: any[];
}

export const recorded: Recorded = { linkedinPosts: [], linkedinComments: [], imageUploads: 0, slack: [], responseUrl: [] };

export function resetRecorded() {
  recorded.linkedinPosts.length = 0;
  recorded.linkedinComments.length = 0;
  recorded.imageUploads = 0;
  recorded.slack.length = 0;
  recorded.responseUrl.length = 0;
}

let postCounter = 0;

export const defaultHandlers = [
  http.post("https://api.linkedin.com/rest/posts", async ({ request }) => {
    const body = await request.json();
    recorded.linkedinPosts.push({ headers: Object.fromEntries(request.headers.entries()), body });
    return new HttpResponse(null, { status: 201, headers: { "x-restli-id": `urn:li:share:${7000 + ++postCounter}` } });
  }),
  http.post("https://api.linkedin.com/rest/socialActions/:urn/comments", async ({ request }) => {
    recorded.linkedinComments.push({ url: request.url, body: await request.json() });
    return HttpResponse.json({ commentUrn: `urn:li:comment:(urn:li:activity:1,${++postCounter})` }, { status: 201 });
  }),
  http.post("https://api.linkedin.com/rest/images", () =>
    HttpResponse.json({ value: { uploadUrl: "https://www.linkedin.com/dms-uploads/test-upload", image: "urn:li:image:TEST" } })
  ),
  http.put("https://www.linkedin.com/dms-uploads/test-upload", () => {
    recorded.imageUploads++;
    return new HttpResponse(null, { status: 201 });
  }),
  http.post("https://www.linkedin.com/oauth/v2/accessToken", async ({ request }) => {
    const form = new URLSearchParams(await request.text());
    if (form.get("code") !== "good-code" || form.get("client_secret") !== "li-secret") return HttpResponse.json({ error: "invalid_grant" }, { status: 400 });
    return HttpResponse.json({ access_token: "li-access-token-PLAINTEXT", expires_in: 5184000, scope: "openid,profile,w_member_social" });
  }),
  http.get("https://api.linkedin.com/v2/userinfo", ({ request }) => {
    if (request.headers.get("authorization") !== "Bearer li-access-token-PLAINTEXT") return new HttpResponse(null, { status: 401 });
    return HttpResponse.json({ sub: "abc123", name: "Real LinkedIn Name" });
  }),
  http.post("https://slack.com/api/:method", async ({ request, params }) => {
    const body = await request.json();
    recorded.slack.push({ method: String(params.method), body });
    return HttpResponse.json({ ok: true, ts: `${Date.now()}.${recorded.slack.length}`, channel: (body as any).channel ?? "D_TEST" });
  }),
  http.post("https://hooks.slack.com/actions/*", async ({ request }) => {
    recorded.responseUrl.push(await request.json());
    return HttpResponse.json({ ok: true });
  }),
];

export const server = setupServer(...defaultHandlers);

// ---------- fixtures ----------

export async function makeMember(opts: {
  name?: string;
  email?: string;
  role?: string;
  slack?: string | null;
  connected?: boolean;
  trusted?: boolean;
  tokenDaysLeft?: number;
  maxPerDay?: number;
  perWeek?: number;
  neverSay?: string[];
}) {
  const { encryptSecret } = await import("../../src/teamvoice/crypto");
  const email = opts.email ?? `m_${Math.random().toString(36).slice(2, 8)}@gopitch.test`;
  const slack = opts.slack === undefined ? `U${Math.random().toString(36).slice(2, 8).toUpperCase()}` : opts.slack;
  const urn = `urn:li:person:${Math.random().toString(36).slice(2, 10)}`;
  const row = (
    await pool.query(
      `INSERT INTO tv_members (name, email, role_title, slack_user_id, linkedin_person_urn, trusted_autopost, max_posts_per_day, posts_per_week_target)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [opts.name ?? "Test Member", email, opts.role ?? "Growth Associate", slack, opts.connected === false ? null : urn, opts.trusted ?? false, opts.maxPerDay ?? 1, opts.perWeek ?? 5]
    )
  ).rows[0];
  await pool.query(
    `INSERT INTO tv_voice_profiles (member_id, persona_name, tone_description, never_say, confirmed) VALUES ($1, 'Tester', 'Plain and specific.', $2, true)`,
    [row.id, opts.neverSay ?? []]
  );
  if (opts.connected !== false) {
    const days = opts.tokenDaysLeft ?? 55;
    const { now } = await import("../../src/teamvoice/db");
    await pool.query("INSERT INTO tv_linkedin_tokens (member_id, access_token_enc, expires_at, scopes, connected_at) VALUES ($1, $2, $3, $4, $5)", [
      row.id,
      encryptSecret(`token-for-${row.id}`),
      new Date(now().getTime() + days * 86_400_000),
      "openid profile w_member_social",
      now(),
    ]);
  }
  return row as { id: string; email: string; slack_user_id: string; linkedin_person_urn: string; name: string };
}

export async function makePost(memberId: string, opts: { status?: string; scheduledFor: Date; body?: string; firstComment?: string; slotDate?: string; slotIndex?: number }) {
  const row = (
    await pool.query(
      `INSERT INTO tv_posts (member_id, format, body, first_comment, status, slot_date, slot_index, scheduled_for)
       VALUES ($1, 'hot_take', $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        memberId,
        opts.body ?? `Warm intros are not the only door.\nCold outreach that names the investor's thesis gets read. (Really.) ${Math.random().toString(36).slice(2)}`,
        opts.firstComment ?? "What we built for this: https://gopitch.in",
        opts.status ?? "approved",
        opts.slotDate ?? opts.scheduledFor.toISOString().slice(0, 10),
        opts.slotIndex ?? Math.floor(Math.random() * 1_000_000),
        opts.scheduledFor,
      ]
    )
  ).rows[0];
  return row;
}

export async function clearTeamVoice() {
  for (const t of ["tv_engagement_pings", "tv_post_metrics", "tv_posts", "tv_profile_kits", "tv_linkedin_tokens", "tv_oauth_states", "tv_voice_profiles", "tv_members", "tv_fact_bank", "tv_topics", "tv_settings", "tv_job_runs", "tv_llm_usage", "tv_format_weights", "tv_audit_log", "tv_image_assets"]) {
    await pool.query(`DELETE FROM ${t}`);
  }
}

/** A Tuesday at the given IST wall time. */
export function istTuesday(hour: number, minute = 0): Date {
  return new Date(Date.UTC(2026, 11, 1, hour - 5, minute - 30));
}
