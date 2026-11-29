/** Types and API helpers for the Team Voice dashboard (/internal/team). */
import { API_BASE, ApiError, api, getToken } from "@/lib/api";

export const TV = "/internal/teamvoice";

export interface Member {
  id: string;
  name: string;
  email: string;
  role_title: string;
  slack_user_id: string | null;
  linkedin_name: string | null;
  active: boolean;
  paused: boolean;
  trusted_autopost: boolean;
  posts_per_week_target: number;
  max_posts_per_day: number;
}

export interface Connection {
  status: "not_connected" | "connected" | "expiring" | "expired" | "invalid";
  expiresAt: string | null;
  daysLeft: number | null;
  connectedAt: string | null;
}

export interface VoiceProfile {
  persona_name: string;
  tone_description: string;
  favorite_words: string[];
  emoji_habits: string;
  sentence_length: "short" | "mixed" | "long";
  never_say: string[];
  signature_formats: string[];
  sample_posts: string[];
  confirmed?: boolean;
}

export interface Me {
  email: string;
  isAdmin: boolean;
  globallyPaused: boolean;
  autopilot: boolean;
  member: Member | null;
  connection: Connection | null;
  voiceProfile: VoiceProfile | null;
}

export interface Violation {
  code: string;
  message: string;
}

export interface Post {
  id: string;
  member_id: string;
  member_name: string;
  format: string;
  body: string;
  first_comment: string;
  image_asset_id: string | null;
  status: string;
  scheduled_for: string;
  published_at: string | null;
  linkedin_post_urn: string | null;
  similarity_score: number | null;
  violations: Violation[];
  error: string | null;
  attempts: number;
  next_attempt_at: string | null;
  first_comment_urn: string | null;
  first_comment_error: string | null;
}

export const FORMAT_LABELS: Record<string, string> = {
  cold_email_autopsy: "Cold email autopsy",
  rating: "Rated out of 10",
  behind_the_scenes: "Behind the scenes",
  hot_take: "Hot take",
  poll: "One-line question",
  story: "Story",
  before_after: "Before / after",
};

export const STATUS_LABELS: Record<string, string> = {
  draft: "Writing…",
  needs_human: "Needs you",
  pending_approval: "Awaiting approval",
  approved: "Approved",
  scheduled: "Scheduled",
  publishing: "Publishing",
  published: "Published",
  skipped: "Skipped",
  failed: "Failed",
  rejected: "Rejected",
};

export function formatIst(at: string | null): string {
  if (!at) return "";
  return new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(at));
}

export const linkedinPostUrl = (urn: string) => `https://www.linkedin.com/feed/update/${urn}/`;

/** API errors from Team Voice carry rule violations; surface them, not just the message. */
export function violationsOf(err: unknown): Violation[] {
  return err instanceof ApiError && Array.isArray(err.body?.violations) ? err.body.violations : [];
}

/** Images need the bearer header, so they are fetched as blobs rather than plain <img src>. */
export async function fetchImageUrl(id: string): Promise<string> {
  const token = getToken();
  const res = await fetch(`${API_BASE}${TV}/images/${id}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new ApiError("Image unavailable", res.status);
  return URL.createObjectURL(await res.blob());
}

export const tv = {
  me: () => api.get<Me>(`${TV}/me`),
  posts: () => api.get<{ posts: Post[] }>(`${TV}/posts`),
  action: (id: string, action: "approve" | "skip" | "requeue") => api.post<{ post: Post }>(`${TV}/posts/${id}/${action}`),
  reject: (id: string, reason: string) => api.post<{ post: Post }>(`${TV}/posts/${id}/reject`, { reason }),
  regenerate: (id: string, hint?: string) => api.post<{ outcome: string; post: Post }>(`${TV}/posts/${id}/regenerate`, { hint }),
  edit: (id: string, body: string, firstComment: string, approve: boolean) => api.post<{ post: Post }>(`${TV}/posts/${id}/edit`, { body, first_comment: firstComment, approve }),
};
