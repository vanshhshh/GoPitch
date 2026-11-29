/**
 * /internal/teamvoice: the Team Voice API. Internal tool for the GoPitch growth team, not a
 * customer feature. Mounted in app.ts BEFORE the global express.json() so the Slack routes
 * can verify signatures over the exact raw body.
 *
 * Access:
 *  - /tick: shared secret header (X-TeamVoice-Tick-Secret), called by GitHub Actions
 *  - /slack/*: Slack request signature
 *  - /linkedin/start, /linkedin/callback: one-time OAuth state + CSRF cookie
 *  - everything else: existing GoPitch login (JWT) AND an email on TEAMVOICE_ALLOWED_EMAILS
 *    (or TEAMVOICE_ADMIN_EMAILS); admin routes require TEAMVOICE_ADMIN_EMAILS.
 *
 * HARD RULES: see docs/teamvoice/SAFETY.md. Nothing here automates engagement or profile edits.
 */
import express, { NextFunction, Request, Response, Router } from "express";
import { z, ZodError } from "zod";
import { pool } from "../lib/db";
import { requireAuth } from "../lib/auth";
import { generalRateLimiter } from "../lib/rateLimiters";
import { tvConfig } from "./config";
import { timingSafeEqualStr } from "./crypto";
import { isGloballyPaused, setGlobalPause } from "./db";
import { LlmError } from "./llm";
import { Actor, ApprovalError, approvePost, editPost, regeneratePost, rejectPost, requeueFailedPost, skipPost } from "./services/approvals";
import { buildWeeklyReport, MetricsError, metricsSchema, publishedPostsForMember, recordMetrics } from "./services/analytics";
import { BankError, createFact, createTopic, deleteFact, deleteTopic, factSchema, listAudit, listFacts, listPosts, listTopics, topicSchema, updateFact, updateTopic } from "./services/banks";
import { draftReplies, listMyPings, resolvePing } from "./services/engagement";
import { getImageAsset } from "./services/images";
import { beginAuthorization, completeAuthorization, createConnectState, CSRF_COOKIE, disconnect, isInviteState, OAuthCallbackError } from "./services/linkedinAuth";
import { isAutopilot, sendConnectInvite, setAutopilot } from "./services/autopilot";
import { createMember, getConnection, getMember, getMemberByEmail, listMembersWithStatus, Member, setTrusted, updateMember } from "./services/members";
import { auditProfileText, generateKit, getKit, KitError, markKitCompleted } from "./services/profileKit";
import { runTick } from "./services/tick";
import { draftVoiceProfile, getVoiceProfile, onboardingSchema, saveVoiceProfile, voiceProfileSchema } from "./services/voiceProfiles";
import { verifySlackSignature } from "./slack/client";
import { handleInteraction, handleSlashCommand } from "./slack/interactions";

export const teamVoiceRouter = Router();

interface TvContext {
  email: string;
  isAdmin: boolean;
  member: Member | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      tv?: TvContext;
    }
  }
}

teamVoiceRouter.use(generalRateLimiter);

// ---------- Slack (raw body, signature verified) ----------

const slackRaw = express.raw({ type: "*/*", limit: "1mb" });

function verifiedSlackBody(req: Request): string | null {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : "";
  const ok = verifySlackSignature({
    signingSecret: tvConfig().slack.signingSecret,
    timestamp: req.header("x-slack-request-timestamp"),
    signature: req.header("x-slack-signature"),
    rawBody: raw,
  });
  return ok ? raw : null;
}

teamVoiceRouter.post("/slack/interactions", slackRaw, async (req, res) => {
  const raw = verifiedSlackBody(req);
  if (raw === null) return res.status(401).json({ error: "Invalid Slack signature." });
  let payload: unknown;
  try {
    payload = JSON.parse(new URLSearchParams(raw).get("payload") ?? "");
  } catch {
    return res.status(400).json({ error: "Malformed payload." });
  }
  const out = await handleInteraction(payload);
  return out.body === undefined ? res.status(out.status).send("") : res.status(out.status).json(out.body);
});

teamVoiceRouter.post("/slack/commands", slackRaw, async (req, res) => {
  const raw = verifiedSlackBody(req);
  if (raw === null) return res.status(401).json({ error: "Invalid Slack signature." });
  const out = await handleSlashCommand(new URLSearchParams(raw));
  return res.status(out.status).json(out.body ?? {});
});

teamVoiceRouter.use(express.json({ limit: "1mb" }));

// ---------- tick (shared secret) ----------

teamVoiceRouter.post("/tick", async (req, res) => {
  const secret = tvConfig().tickSecret;
  const given = req.header("x-teamvoice-tick-secret") ?? "";
  if (!secret || !timingSafeEqualStr(given, secret)) return res.status(401).json({ error: "Bad tick secret." });
  const result = await runTick();
  res.json(result);
});

// ---------- LinkedIn OAuth (browser navigations) ----------

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie ?? "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

function dashboardRedirect(res: Response, params: Record<string, string>) {
  res.redirect(302, `${tvConfig().dashboardUrl}?${new URLSearchParams(params).toString()}`);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Members who connect from an admin link have no dashboard login, so they get a plain page. */
function connectResultPage(res: Response, ok: boolean, message: string) {
  res
    .status(ok ? 200 : 400)
    .type("html")
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">` +
        `<title>Team Voice</title><style>body{font-family:system-ui,sans-serif;background:#FBF7F4;color:#15181C;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:16px}` +
        `main{max-width:420px;background:#fff;border:1px solid #E3E6E1;border-radius:12px;padding:32px;text-align:center}h1{font-size:22px;margin:0 0 8px}p{color:#4A5058;line-height:1.5;margin:0}</style></head>` +
        `<body><main><h1>${ok ? "You're all set ✨" : "That didn't work"}</h1><p>${escapeHtml(message)}</p></main></body></html>`
    );
}

teamVoiceRouter.get("/linkedin/start", async (req, res) => {
  const state = String(req.query.state ?? "");
  const invite = state ? await isInviteState(state) : false;
  const begun = state ? await beginAuthorization(state) : null;
  if (!begun) {
    const reason = "This connection link expired or was already used. Ask for a new link.";
    return invite ? connectResultPage(res, false, reason) : dashboardRedirect(res, { linkedin: "error", reason });
  }
  res.cookie(CSRF_COOKIE, begun.csrf, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 10 * 60 * 1000,
    path: "/internal/teamvoice/linkedin",
  });
  res.redirect(302, begun.authorizeUrl);
});

teamVoiceRouter.get("/linkedin/callback", async (req, res) => {
  res.clearCookie(CSRF_COOKIE, { path: "/internal/teamvoice/linkedin" });
  const state = String(req.query.state ?? "");
  const invite = state ? await isInviteState(state) : false;
  if (req.query.error) {
    const reason = "LinkedIn connection was cancelled. Open the link again whenever you're ready.";
    return invite ? connectResultPage(res, false, reason) : dashboardRedirect(res, { linkedin: "error", reason });
  }
  try {
    const result = await completeAuthorization({ state, code: String(req.query.code ?? ""), csrfCookie: readCookie(req, CSRF_COOKIE) });
    if (result.viaInvite) {
      const auto = await isAutopilot();
      return connectResultPage(
        res,
        true,
        auto
          ? "Your LinkedIn is connected. There's nothing else to do. You'll get a Slack heads-up before each post, with a Skip button if you ever want one. You can close this tab."
          : "Your LinkedIn is connected. Drafts will arrive in Slack for your approval. You can close this tab."
      );
    }
    dashboardRedirect(res, { linkedin: "connected" });
  } catch (err) {
    const reason = err instanceof OAuthCallbackError ? err.message : "LinkedIn connection failed. Try again.";
    if (!(err instanceof OAuthCallbackError)) console.error("[teamvoice] LinkedIn callback failed:", (err as Error).message);
    if (invite || (err instanceof OAuthCallbackError && err.viaInvite)) return connectResultPage(res, false, reason);
    dashboardRedirect(res, { linkedin: "error", reason });
  }
});

// ---------- authenticated dashboard API ----------

async function requireTeamVoice(req: Request, res: Response, next: NextFunction) {
  const user = (await pool.query("SELECT email FROM users WHERE id = $1", [req.auth!.userId])).rows[0];
  const email = String(user?.email ?? "").toLowerCase();
  const cfg = tvConfig();
  const isAdmin = !!email && cfg.adminEmails.includes(email);
  if (!email || (!isAdmin && !cfg.allowedEmails.includes(email))) {
    // 404, not 403: the internal tool should not advertise itself.
    return res.status(404).json({ error: "Not found." });
  }
  req.tv = { email, isAdmin, member: await getMemberByEmail(email) };
  next();
}

function requireAdminTv(req: Request, res: Response, next: NextFunction) {
  if (!req.tv?.isAdmin) return res.status(403).json({ error: "Team Voice admin access required." });
  next();
}

function requireMember(req: Request, res: Response, next: NextFunction) {
  if (!req.tv?.member) return res.status(403).json({ error: "You are not set up as a Team Voice member yet. Ask an admin to add you." });
  next();
}

function actorOf(req: Request): Actor {
  return { memberId: req.tv?.member?.id ?? null, isAdmin: !!req.tv?.isAdmin, label: req.tv?.member ? `member:${req.tv.member.id}` : `admin:${req.tv?.email}` };
}

const authed = Router();
authed.use(requireAuth, requireTeamVoice);

authed.get("/me", async (req, res) => {
  const member = req.tv!.member;
  res.json({
    email: req.tv!.email,
    isAdmin: req.tv!.isAdmin,
    globallyPaused: await isGloballyPaused(),
    autopilot: await isAutopilot(),
    member,
    connection: member ? await getConnection(member.id) : null,
    voiceProfile: member ? await getVoiceProfile(member.id) : null,
  });
});

authed.post("/linkedin/connect", requireMember, async (req, res) => {
  res.json({ url: await createConnectState(req.tv!.member!.id) });
});

authed.post("/linkedin/disconnect", requireMember, async (req, res) => {
  await disconnect(req.tv!.member!.id, actorOf(req).label);
  res.json({ ok: true });
});

// voice profile (own)
authed.get("/voice-profile", requireMember, async (req, res) => {
  res.json({ profile: await getVoiceProfile(req.tv!.member!.id) });
});

authed.put("/voice-profile", requireMember, async (req, res) => {
  const body = voiceProfileSchema.extend({ confirmed: z.boolean().default(true) }).parse(req.body);
  const { confirmed, ...profile } = body;
  res.json({ profile: await saveVoiceProfile(req.tv!.member!.id, profile, { confirmed, actor: actorOf(req).label }) });
});

authed.post("/voice-profile/draft", requireMember, async (req, res) => {
  res.json({ draft: await draftVoiceProfile(onboardingSchema.parse(req.body)) });
});

// posts (own)
authed.get("/posts", requireMember, async (req, res) => {
  res.json({ posts: await listPosts({ memberId: req.tv!.member!.id, limit: 50 }) });
});

const editBody = z.object({ body: z.string().min(1).max(3000), first_comment: z.string().max(1000), approve: z.boolean().default(false) });

authed.post("/posts/:id/approve", async (req, res) => res.json({ post: await approvePost(String(req.params.id), actorOf(req)) }));
authed.post("/posts/:id/edit", async (req, res) => {
  const b = editBody.parse(req.body);
  res.json({ post: await editPost(String(req.params.id), actorOf(req), { body: b.body, firstComment: b.first_comment, approve: b.approve }) });
});
authed.post("/posts/:id/skip", async (req, res) => res.json({ post: await skipPost(String(req.params.id), actorOf(req)) }));
authed.post("/posts/:id/reject", async (req, res) => {
  const { reason } = z.object({ reason: z.string().max(500).default("") }).parse(req.body ?? {});
  res.json({ post: await rejectPost(String(req.params.id), actorOf(req), reason) });
});
authed.post("/posts/:id/regenerate", async (req, res) => {
  const { hint } = z.object({ hint: z.string().max(500).optional() }).parse(req.body ?? {});
  res.json(await regeneratePost(String(req.params.id), actorOf(req), hint));
});
authed.post("/posts/:id/requeue", async (req, res) => res.json({ post: await requeueFailedPost(String(req.params.id), actorOf(req)) }));
authed.post("/posts/:id/metrics", async (req, res) => {
  res.json({ metrics: await recordMetrics(String(req.params.id), actorOf(req), metricsSchema.parse(req.body)) });
});

authed.get("/images/:id", async (req, res) => {
  const asset = await getImageAsset(String(req.params.id));
  if (!asset) return res.status(404).json({ error: "Image not found." });
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.send(asset.png);
});

// engagement + replies (human in the loop)
authed.get("/pings", requireMember, async (req, res) => res.json({ pings: await listMyPings(req.tv!.member!.id) }));
authed.post("/pings/:id/:action", requireMember, async (req, res) => {
  const action = req.params.action === "done" ? "done" : req.params.action === "dismiss" ? "dismissed" : null;
  if (!action) return res.status(404).json({ error: "Unknown action." });
  const ok = await resolvePing(String(req.params.id), req.tv!.member!.id, action);
  res.status(ok ? 200 : 404).json({ ok });
});
authed.post("/replies/draft", requireMember, async (req, res) => {
  const b = z.object({ comments: z.array(z.string().trim().min(1).max(1500)).min(1).max(10), post_body: z.string().max(3000).default("") }).parse(req.body);
  res.json({ replies: await draftReplies(req.tv!.member!.id, b.comments, b.post_body) });
});

// metrics
authed.get("/metrics/recent", requireMember, async (req, res) => res.json({ posts: await publishedPostsForMember(req.tv!.member!.id, 14) }));
authed.get("/analytics/summary", async (_req, res) => res.json({ report: await buildWeeklyReport() }));

// profile kit (own)
authed.get("/kit", requireMember, async (req, res) => res.json({ kit: await getKit(req.tv!.member!.id) }));
authed.post("/kit/generate", requireMember, async (req, res) => res.json({ kit: await generateKit(req.tv!.member!.id, actorOf(req).label) }));
authed.post("/kit/complete", requireMember, async (req, res) => res.json({ kit: await markKitCompleted(req.tv!.member!.id, actorOf(req).label) }));
authed.post("/kit/audit", requireMember, async (req, res) => {
  const { text } = z.object({ text: z.string().min(20).max(20_000) }).parse(req.body);
  const member = req.tv!.member!;
  res.json({ audit: auditProfileText(text, await getKit(member.id), member.role_title) });
});

// ---------- admin ----------

const admin = Router();
admin.use(requireAdminTv);

admin.get("/overview", async (_req, res) => {
  res.json({
    globallyPaused: await isGloballyPaused(),
    autopilot: await isAutopilot(),
    members: await listMembersWithStatus(),
    queue: await listPosts({ statuses: ["draft", "pending_approval", "needs_human", "approved", "scheduled", "publishing"], limit: 100 }),
    failures: await listPosts({ statuses: ["failed"], limit: 50 }),
    recent: await listPosts({ statuses: ["published", "skipped", "rejected"], limit: 30 }),
  });
});

const memberCreate = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email(),
  role_title: z.string().trim().min(2).max(120),
  slack_user_id: z.string().trim().max(40).nullable().optional(),
  timezone: z.string().trim().max(60).optional(),
  posts_per_week_target: z.number().int().min(0).max(10).optional(),
  max_posts_per_day: z.number().int().min(1).max(2).optional(),
});

admin.post("/members", async (req, res) => res.status(201).json({ member: await createMember(memberCreate.parse(req.body), actorOf(req).label) }));
admin.patch("/members/:id", async (req, res) => {
  const patch = memberCreate.omit({ email: true }).partial().extend({ active: z.boolean().optional(), paused: z.boolean().optional() }).parse(req.body);
  const member = await updateMember(String(req.params.id), patch, actorOf(req).label);
  if (!member) return res.status(404).json({ error: "Member not found." });
  res.json({ member });
});
admin.post("/members/:id/trusted", async (req, res) => {
  const { trusted } = z.object({ trusted: z.boolean() }).parse(req.body);
  const id = String(req.params.id);
  if (trusted && (await getConnection(id)).status !== "connected") return res.status(409).json({ error: "Connect LinkedIn (with more than 10 days left) before enabling trusted auto-post." });
  const member = await setTrusted(id, trusted, actorOf(req).label);
  if (!member) return res.status(404).json({ error: "Member not found." });
  res.json({ member });
});
admin.get("/members/:id/voice-profile", async (req, res) => res.json({ profile: await getVoiceProfile(String(req.params.id)) }));
admin.put("/members/:id/voice-profile", async (req, res) => {
  const id = String(req.params.id);
  if (!(await getMember(id))) return res.status(404).json({ error: "Member not found." });
  // An admin edit is saved unconfirmed: the member confirms her own voice.
  res.json({ profile: await saveVoiceProfile(id, voiceProfileSchema.parse(req.body), { confirmed: false, actor: actorOf(req).label }) });
});
admin.post("/members/:id/kit/generate", async (req, res) => res.json({ kit: await generateKit(String(req.params.id), actorOf(req).label) }));

admin.post("/members/:id/invite", async (req, res) => {
  const id = String(req.params.id);
  if (!(await getMember(id))) return res.status(404).json({ error: "Member not found." });
  const { dm } = z.object({ dm: z.boolean().default(false) }).parse(req.body ?? {});
  res.json(await sendConnectInvite(id, actorOf(req).label, { dm }));
});

admin.post("/autopilot", async (req, res) => {
  const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
  res.json({ autopilot: enabled, ...(await setAutopilot(enabled, actorOf(req).label)) });
});

admin.post("/pause", async (req, res) => {
  const { paused } = z.object({ paused: z.boolean() }).parse(req.body);
  await setGlobalPause(paused, actorOf(req).label);
  res.json({ globallyPaused: paused });
});

admin.get("/facts", async (_req, res) => res.json({ facts: await listFacts() }));
admin.post("/facts", async (req, res) => res.status(201).json({ fact: await createFact(factSchema.parse(req.body), actorOf(req).label) }));
admin.patch("/facts/:id", async (req, res) => {
  const fact = await updateFact(String(req.params.id), req.body, actorOf(req).label);
  if (!fact) return res.status(404).json({ error: "Fact not found." });
  res.json({ fact });
});
admin.delete("/facts/:id", async (req, res) => res.json({ ok: await deleteFact(String(req.params.id), actorOf(req).label) }));

admin.get("/topics", async (_req, res) => res.json({ topics: await listTopics() }));
admin.post("/topics", async (req, res) => res.status(201).json({ topic: await createTopic(topicSchema.parse(req.body), actorOf(req).label) }));
admin.patch("/topics/:id", async (req, res) => {
  const topic = await updateTopic(String(req.params.id), req.body, actorOf(req).label);
  if (!topic) return res.status(404).json({ error: "Topic not found." });
  res.json({ topic });
});
admin.delete("/topics/:id", async (req, res) => res.json({ ok: await deleteTopic(String(req.params.id), actorOf(req).label) }));

admin.get("/audit", async (req, res) => {
  res.json({ entries: await listAudit(Number(req.query.limit) || 100, req.query.before ? String(req.query.before) : undefined) });
});

authed.use("/admin", admin);
teamVoiceRouter.use(authed);

// Errors raised by Team Voice services map to precise HTTP answers.
teamVoiceRouter.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof ZodError) return res.status(400).json({ error: "Invalid input.", issues: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
  if (err instanceof ApprovalError) return res.status(err.status).json({ error: err.message, violations: err.violations });
  if (err instanceof MetricsError) return res.status(err.status).json({ error: err.message });
  if (err instanceof KitError) return res.status(422).json({ error: err.message, violations: err.violations });
  if (err instanceof BankError) return res.status(400).json({ error: err.message });
  if (err instanceof LlmError) return res.status(503).json({ error: `Writing assistant unavailable: ${err.message}` });
  if ((err as { code?: string })?.code === "23505") return res.status(409).json({ error: "That already exists." });
  next(err);
});
