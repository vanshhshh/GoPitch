/**
 * LinkedIn REST client. Official endpoints only (see constants.ts), called with the
 * member's own OAuth token. Access tokens are passed in per call and never logged.
 *
 * HARD RULES: no scraping, no browser automation, no unofficial endpoints. The only write
 * calls are: create her own post, upload her own image, and add the first comment (the
 * link) to her own just-published post. Nothing likes, reacts, connects or comments on
 * anyone else's content.
 */
import {
  LINKEDIN_AUTHORIZE_URL,
  LINKEDIN_IMAGES_INIT_URL,
  LINKEDIN_POSTS_URL,
  LINKEDIN_TOKEN_URL,
  LINKEDIN_USERINFO_URL,
  LINKEDIN_VERSION,
  RESTLI_PROTOCOL_VERSION,
  linkedinCommentsUrl,
} from "../constants";
import { tvConfig } from "../config";

export type LinkedInErrorKind = "token_expired" | "forbidden" | "rate_limited" | "server" | "content" | "network";

export interface ClassifiedError {
  kind: LinkedInErrorKind;
  retryable: boolean;
  retryAfterMs: number | null;
  message: string;
}

/**
 * 401 → her token expired or was revoked: stop and ask her to reconnect.
 * 403 → the app lacks a permission: stop, admin must fix the app.
 * 429 → throttled: back off and retry later.
 * 5xx → LinkedIn outage: retry with backoff (bounded attempts).
 * other 4xx → the content was refused: fail with LinkedIn's reason.
 * network → no response, so the outcome is unknown: never retried automatically,
 *           because a retry could double-post.
 */
export function classifyLinkedInError(status: number | null, body: string, retryAfterHeader: string | null = null): ClassifiedError {
  const reason = extractMessage(body);
  if (status === null) return { kind: "network", retryable: false, retryAfterMs: null, message: `No response from LinkedIn (${reason}). Check the profile before retrying.` };
  if (status === 401) return { kind: "token_expired", retryable: false, retryAfterMs: null, message: "LinkedIn token expired or was revoked. Reconnect LinkedIn." };
  if (status === 403) return { kind: "forbidden", retryable: false, retryAfterMs: null, message: `LinkedIn refused the permission: ${reason}` };
  if (status === 429) {
    const seconds = Number(retryAfterHeader);
    return { kind: "rate_limited", retryable: true, retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null, message: "LinkedIn rate limit hit." };
  }
  if (status >= 500) return { kind: "server", retryable: true, retryAfterMs: null, message: `LinkedIn server error ${status}.` };
  return { kind: "content", retryable: false, retryAfterMs: null, message: `LinkedIn refused the request (${status}): ${reason}` };
}

function extractMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: string; error_description?: string };
    return (parsed.message || parsed.error_description || body).slice(0, 300);
  } catch {
    return body.slice(0, 300) || "no details";
  }
}

export class LinkedInApiError extends Error {
  constructor(readonly status: number | null, readonly classified: ClassifiedError) {
    super(classified.message);
  }
}

// ---------- little text ----------

const RESERVED = /[\\|{}@[\]()<>#*_~]/g;

/**
 * Escapes commentary for LinkedIn's "little text" format. Every reserved character must be
 * backslash-escaped or LinkedIn silently truncates the post; hashtags are emitted with the
 * documented {hashtag|\#|tag} template so they stay clickable.
 */
export function toLittleText(text: string): string {
  const parts = text.split(/((?:^|(?<=\s))#[\p{L}\p{N}_]+)/u);
  return parts
    .map((part) => {
      const tag = /^#([\p{L}\p{N}_]+)$/u.exec(part);
      if (tag) return `{hashtag|\\#|${tag[1]}}`;
      return part.replace(RESERVED, (c) => `\\${c}`);
    })
    .join("");
}

// ---------- HTTP ----------

function restHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Linkedin-Version": LINKEDIN_VERSION,
    "X-Restli-Protocol-Version": RESTLI_PROTOCOL_VERSION,
    "Content-Type": "application/json",
  };
}

async function call(url: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(tvConfig().linkedin.requestTimeoutMs) });
  } catch (err) {
    throw new LinkedInApiError(null, classifyLinkedInError(null, (err as Error).message));
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new LinkedInApiError(response.status, classifyLinkedInError(response.status, body, response.headers.get("retry-after")));
  }
  return response;
}

// ---------- OAuth ----------

export function buildAuthorizeUrl(state: string): string {
  const cfg = tvConfig().linkedin;
  const params = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    state,
    scope: cfg.scopes,
  });
  return `${LINKEDIN_AUTHORIZE_URL}?${params.toString()}`;
}

export interface TokenResponse {
  accessToken: string;
  expiresInSec: number;
  scope: string;
}

export async function exchangeCode(code: string): Promise<TokenResponse> {
  const cfg = tvConfig().linkedin;
  const response = await call(LINKEDIN_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: cfg.redirectUri,
    }).toString(),
  });
  const data = (await response.json()) as { access_token?: string; expires_in?: number; scope?: string };
  if (!data.access_token) throw new LinkedInApiError(200, classifyLinkedInError(400, "Token response had no access_token"));
  return { accessToken: data.access_token, expiresInSec: data.expires_in ?? 5_184_000, scope: data.scope ?? cfg.scopes };
}

export interface LinkedInIdentity {
  personUrn: string;
  name: string;
}

export async function fetchIdentity(accessToken: string): Promise<LinkedInIdentity> {
  const response = await call(LINKEDIN_USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
  const data = (await response.json()) as { sub?: string; name?: string };
  if (!data.sub) throw new LinkedInApiError(200, classifyLinkedInError(400, "userinfo had no sub"));
  return { personUrn: `urn:li:person:${data.sub}`, name: data.name ?? "" };
}

// ---------- Posts / Images / Comments ----------

export async function createPost(opts: { accessToken: string; authorUrn: string; commentary: string; imageUrn?: string; imageAlt?: string }): Promise<string> {
  const body: Record<string, unknown> = {
    author: opts.authorUrn,
    commentary: toLittleText(opts.commentary),
    visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
  };
  if (opts.imageUrn) body.content = { media: { id: opts.imageUrn, altText: opts.imageAlt ?? "" } };
  const response = await call(LINKEDIN_POSTS_URL, { method: "POST", headers: restHeaders(opts.accessToken), body: JSON.stringify(body) });
  const urn = response.headers.get("x-restli-id");
  if (!urn) throw new LinkedInApiError(response.status, { kind: "network", retryable: false, retryAfterMs: null, message: "LinkedIn accepted the post but returned no post id. Check the profile." });
  return urn;
}

export async function uploadImage(opts: { accessToken: string; ownerUrn: string; png: Buffer }): Promise<string> {
  const init = await call(LINKEDIN_IMAGES_INIT_URL, {
    method: "POST",
    headers: restHeaders(opts.accessToken),
    body: JSON.stringify({ initializeUploadRequest: { owner: opts.ownerUrn } }),
  });
  const data = (await init.json()) as { value?: { uploadUrl?: string; image?: string } };
  if (!data.value?.uploadUrl || !data.value.image) {
    throw new LinkedInApiError(init.status, classifyLinkedInError(400, "initializeUpload returned no uploadUrl"));
  }
  await call(data.value.uploadUrl, {
    method: "PUT",
    headers: { Authorization: `Bearer ${opts.accessToken}`, "Content-Type": "image/png" },
    body: new Uint8Array(opts.png),
  });
  return data.value.image;
}

export async function createComment(opts: { accessToken: string; actorUrn: string; postUrn: string; text: string }): Promise<string> {
  const response = await call(linkedinCommentsUrl(opts.postUrn), {
    method: "POST",
    headers: restHeaders(opts.accessToken),
    body: JSON.stringify({ actor: opts.actorUrn, object: opts.postUrn, message: { text: opts.text } }),
  });
  const headerId = response.headers.get("x-restli-id");
  const data = (await response.json().catch(() => ({}))) as { commentUrn?: string };
  return data.commentUrn ?? headerId ?? "unknown";
}
