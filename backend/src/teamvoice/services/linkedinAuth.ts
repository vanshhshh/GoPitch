/**
 * LinkedIn OAuth 2.0 authorization-code flow, with each member's own consent.
 *
 *  1. POST /linkedin/connect (bearer auth) stores a random `state` bound to the member and
 *     returns a one-time start URL on the API origin.
 *  2. GET /linkedin/start?state=… (top-level navigation) sets a random httpOnly CSRF cookie,
 *     stores its hash with the state, and redirects to LinkedIn.
 *  3. GET /linkedin/callback consumes the state exactly once, requires the matching cookie
 *     (so a code cannot be injected into another browser's session), exchanges the code,
 *     reads the person URN from /v2/userinfo and stores the token AES-256-GCM encrypted.
 *
 * Self-serve apps receive ~60-day tokens and no refresh token, so re-auth is a reminder
 * flow (Slack DM at day 50 plus a dashboard badge), never a background refresh.
 */
import * as crypto from "crypto";
import { pool } from "../../lib/db";
import { encryptSecret, sha256Hex, timingSafeEqualStr } from "../crypto";
import { audit, now } from "../db";
import { tvConfig } from "../config";
import { buildAuthorizeUrl, exchangeCode, fetchIdentity } from "../linkedin/client";
import { activateAutopilotFor, isAutopilot } from "./autopilot";

const STATE_TTL_MS = 10 * 60 * 1000;
const PENDING = "pending";
export const CSRF_COOKIE = "tv_li_csrf";

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

async function insertState(memberId: string, ttlMs: number, viaInvite: boolean): Promise<string> {
  const state = crypto.randomBytes(32).toString("base64url");
  await pool.query("DELETE FROM tv_oauth_states WHERE expires_at < $1", [now()]);
  await pool.query("INSERT INTO tv_oauth_states (state, member_id, csrf_hash, expires_at, via_invite) VALUES ($1, $2, $3, $4, $5)", [
    state,
    memberId,
    PENDING,
    new Date(now().getTime() + ttlMs),
    viaInvite,
  ]);
  return `${tvConfig().publicApiUrl}/internal/teamvoice/linkedin/start?state=${encodeURIComponent(state)}`;
}

/** Started from her own dashboard session: short-lived. */
export function createConnectState(memberId: string): Promise<string> {
  return insertState(memberId, STATE_TTL_MS, false);
}

/**
 * Admin-issued connect link (sent by Slack DM). Single use, valid 7 days, and still bound to
 * the browser that opens it by the CSRF cookie. The member needs no GoPitch login.
 */
export function createInviteLink(memberId: string): Promise<string> {
  return insertState(memberId, INVITE_TTL_MS, true);
}

/** Binds the state to this browser. Returns the CSRF cookie value and LinkedIn URL, or null. */
export async function beginAuthorization(state: string): Promise<{ csrf: string; authorizeUrl: string } | null> {
  const csrf = crypto.randomBytes(32).toString("base64url");
  const row = (
    await pool.query(
      "UPDATE tv_oauth_states SET csrf_hash = $2 WHERE state = $1 AND csrf_hash = $3 AND expires_at > $4 RETURNING state",
      [state, sha256Hex(csrf), PENDING, now()]
    )
  ).rows[0];
  if (!row) return null;
  return { csrf, authorizeUrl: buildAuthorizeUrl(state) };
}

export class OAuthCallbackError extends Error {
  constructor(message: string, readonly viaInvite = false) {
    super(message);
  }
}

/** Peeks whether a state came from an admin invite (decides the page shown after LinkedIn). */
export async function isInviteState(state: string): Promise<boolean> {
  const row = (await pool.query("SELECT via_invite FROM tv_oauth_states WHERE state = $1", [state])).rows[0];
  return row?.via_invite === true;
}

export async function completeAuthorization(opts: { state: string; code: string; csrfCookie: string | undefined }): Promise<{ memberId: string; viaInvite: boolean }> {
  const row = (await pool.query("DELETE FROM tv_oauth_states WHERE state = $1 RETURNING member_id, csrf_hash, expires_at, via_invite", [opts.state])).rows[0];
  if (!row) throw new OAuthCallbackError("This LinkedIn connection link was already used or never existed. Ask for a new link.");
  const viaInvite = row.via_invite === true;
  if (new Date(row.expires_at).getTime() < now().getTime()) throw new OAuthCallbackError("The LinkedIn connection link expired. Ask for a new link.", viaInvite);
  if (!opts.csrfCookie || row.csrf_hash === PENDING || !timingSafeEqualStr(sha256Hex(opts.csrfCookie), row.csrf_hash)) {
    throw new OAuthCallbackError("Security check failed (browser mismatch). Open the connection link again in the same browser.", viaInvite);
  }

  const token = await exchangeCode(opts.code);
  const identity = await fetchIdentity(token.accessToken);

  const owner = (await pool.query("SELECT id FROM tv_members WHERE linkedin_person_urn = $1 AND id <> $2", [identity.personUrn, row.member_id])).rows[0];
  if (owner) throw new OAuthCallbackError("That LinkedIn account is already connected to another team member.", viaInvite);

  const expiresAt = new Date(now().getTime() + token.expiresInSec * 1000);
  await pool.query("UPDATE tv_members SET linkedin_person_urn = $2, linkedin_name = $3 WHERE id = $1", [row.member_id, identity.personUrn, identity.name]);
  await pool.query(
    `INSERT INTO tv_linkedin_tokens (member_id, access_token_enc, expires_at, scopes, connected_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (member_id) DO UPDATE SET access_token_enc = EXCLUDED.access_token_enc, expires_at = EXCLUDED.expires_at,
       scopes = EXCLUDED.scopes, connected_at = EXCLUDED.connected_at, invalid_at = NULL, reminder_sent_at = NULL, expired_notice_sent_at = NULL`,
    [row.member_id, encryptSecret(token.accessToken), expiresAt, token.scope, now()]
  );
  await audit(`member:${row.member_id}`, "linkedin_connected", "member", row.member_id, { expiresAt: expiresAt.toISOString(), scopes: token.scope, viaInvite });
  // Autopilot: connecting is her only step; persona and auto-posting are set up for her.
  if (await isAutopilot()) await activateAutopilotFor(row.member_id);
  return { memberId: row.member_id, viaInvite };
}

export async function disconnect(memberId: string, actor: string) {
  await pool.query("DELETE FROM tv_linkedin_tokens WHERE member_id = $1", [memberId]);
  await audit(actor, "linkedin_disconnected", "member", memberId);
}
