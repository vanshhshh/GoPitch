/**
 * Slack integration: request signature verification and a minimal Web API client.
 * Slack is only ever used to talk to the team (approval cards, DMs, reports). Nothing here
 * touches LinkedIn.
 */
import * as crypto from "crypto";
import { tvConfig } from "../config";

const MAX_SKEW_SECONDS = 60 * 5;

/**
 * Verifies X-Slack-Signature: v0=HMAC_SHA256(signingSecret, "v0:{timestamp}:{rawBody}").
 * Rejects stale timestamps (replay protection) and compares in constant time.
 */
export function verifySlackSignature(opts: {
  signingSecret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  nowSeconds?: number;
}): boolean {
  const { signingSecret, timestamp, signature, rawBody } = opts;
  if (!signingSecret || !timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  const nowSeconds = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  const expected = `v0=${crypto.createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function signSlackBody(signingSecret: string, timestamp: string, rawBody: string): string {
  return `v0=${crypto.createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;
}

export class SlackApiError extends Error {}

export function slackConfigured(): boolean {
  return !!tvConfig().slack.botToken;
}

/** Calls a Slack Web API method. Throws SlackApiError when Slack answers ok:false. */
export async function slackApi<T = Record<string, unknown>>(method: string, payload: Record<string, unknown>): Promise<T> {
  const token = tvConfig().slack.botToken;
  if (!token) throw new SlackApiError("TEAMVOICE_SLACK_BOT_TOKEN is not set.");
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await response.json().catch(() => ({ ok: false, error: `http_${response.status}` }))) as { ok?: boolean; error?: string } & T;
  if (!data.ok) throw new SlackApiError(`Slack ${method} failed: ${data.error ?? "unknown_error"}`);
  return data;
}

/**
 * Best-effort message: Slack being down or unconfigured must never block publishing or
 * approvals (the dashboard is the fallback). Returns the message ts when sent.
 */
export async function postMessage(channel: string, text: string, blocks?: unknown[]): Promise<{ ts: string; channel: string } | null> {
  if (!slackConfigured() || !channel) return null;
  try {
    const res = await slackApi<{ ts: string; channel: string }>("chat.postMessage", { channel, text, ...(blocks ? { blocks } : {}), unfurl_links: false });
    return { ts: res.ts, channel: res.channel };
  } catch (err) {
    console.error("[teamvoice] Slack postMessage failed:", (err as Error).message);
    return null;
  }
}

export async function updateMessage(channel: string, ts: string, text: string, blocks?: unknown[]): Promise<void> {
  if (!slackConfigured() || !channel || !ts) return;
  try {
    await slackApi("chat.update", { channel, ts, text, ...(blocks ? { blocks } : {}) });
  } catch (err) {
    console.error("[teamvoice] Slack chat.update failed:", (err as Error).message);
  }
}

export async function openView(triggerId: string, view: unknown): Promise<void> {
  await slackApi("views.open", { trigger_id: triggerId, view });
}
