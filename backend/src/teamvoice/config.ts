/** Team Voice configuration. Read lazily so tests can set process.env before each call. */
import { DEFAULT_LINKEDIN_SCOPES } from "./constants";

function list(value: string | undefined): string[] {
  return (value || "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

function int(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && value !== undefined && value !== "" ? Math.trunc(n) : fallback;
}

export function tvConfig() {
  const env = process.env;
  return {
    allowedEmails: list(env.TEAMVOICE_ALLOWED_EMAILS),
    adminEmails: list(env.TEAMVOICE_ADMIN_EMAILS),
    tickSecret: env.TEAMVOICE_TICK_SECRET || "",
    publicApiUrl: (env.TEAMVOICE_PUBLIC_API_URL || "http://localhost:4000").replace(/\/+$/, ""),
    dashboardUrl: (env.TEAMVOICE_DASHBOARD_URL || "http://localhost:3000/internal/team").replace(/\/+$/, ""),
    gopitchLink: env.TEAMVOICE_GOPITCH_LINK || "https://gopitch.in",

    linkedin: {
      clientId: env.TEAMVOICE_LINKEDIN_CLIENT_ID || "",
      clientSecret: env.TEAMVOICE_LINKEDIN_CLIENT_SECRET || "",
      redirectUri: env.TEAMVOICE_LINKEDIN_REDIRECT_URI || "http://localhost:4000/internal/teamvoice/linkedin/callback",
      scopes: env.TEAMVOICE_LINKEDIN_SCOPES || DEFAULT_LINKEDIN_SCOPES,
      requestTimeoutMs: int(env.TEAMVOICE_LINKEDIN_TIMEOUT_MS, 15_000),
    },

    slack: {
      botToken: env.TEAMVOICE_SLACK_BOT_TOKEN || "",
      signingSecret: env.TEAMVOICE_SLACK_SIGNING_SECRET || "",
      reportChannel: env.TEAMVOICE_SLACK_REPORT_CHANNEL || "",
      adminChannel: env.TEAMVOICE_SLACK_ADMIN_CHANNEL || "",
    },

    llm: {
      provider: (env.TEAMVOICE_LLM_PROVIDER || "gemini").toLowerCase(),
      geminiApiKey: env.TEAMVOICE_GEMINI_API_KEY || env.GEMINI_API_KEY || "",
      geminiModel: env.TEAMVOICE_GEMINI_MODEL || "gemini-2.5-flash",
      dailyBudget: int(env.TEAMVOICE_LLM_DAILY_BUDGET, 200),
      maxRetries: int(env.TEAMVOICE_LLM_MAX_RETRIES, 3),
      timeoutMs: int(env.TEAMVOICE_LLM_TIMEOUT_MS, 30_000),
    },

    schedule: {
      timezone: env.TEAMVOICE_TIMEZONE || "Asia/Kolkata",
      quietStartHour: int(env.TEAMVOICE_POST_WINDOW_START_HOUR, 8),
      quietEndHour: int(env.TEAMVOICE_POST_WINDOW_END_HOUR, 20),
      planHour: int(env.TEAMVOICE_PLAN_HOUR, 17),
      allowWeekends: env.TEAMVOICE_ALLOW_WEEKENDS === "true",
      maxJitterMinutes: int(env.TEAMVOICE_MAX_JITTER_MINUTES, 35),
      firstCommentDelaySec: int(env.TEAMVOICE_FIRST_COMMENT_DELAY_SEC, 90),
      engagementMinDelayMin: int(env.TEAMVOICE_ENGAGEMENT_MIN_DELAY_MIN, 20),
      engagementMaxDelayMin: int(env.TEAMVOICE_ENGAGEMENT_MAX_DELAY_MIN, 60),
      metricsFormWeekday: int(env.TEAMVOICE_METRICS_FORM_WEEKDAY, 5),
      reportWeekday: int(env.TEAMVOICE_REPORT_WEEKDAY, 1),
    },

    generation: {
      maxRegenerations: int(env.TEAMVOICE_MAX_REGENERATIONS, 3),
      perTick: int(env.TEAMVOICE_GENERATE_PER_TICK, 3),
      similarityThreshold: Number(env.TEAMVOICE_SIMILARITY_THRESHOLD || 0.3),
      allowPlaceholderFacts: env.NODE_ENV !== "production" && env.TEAMVOICE_ALLOW_PLACEHOLDER_FACTS === "true",
      imagesEnabled: env.TEAMVOICE_IMAGES_ENABLED !== "false",
    },

    publish: {
      perTick: int(env.TEAMVOICE_PUBLISH_PER_TICK, 5),
      maxAttempts: int(env.TEAMVOICE_PUBLISH_MAX_ATTEMPTS, 4),
      staleClaimMinutes: int(env.TEAMVOICE_STALE_CLAIM_MINUTES, 15),
    },
  };
}

export type TvConfig = ReturnType<typeof tvConfig>;
