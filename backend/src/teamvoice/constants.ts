/**
 * Team Voice constants. Single source of truth for LinkedIn API versioning and the
 * non-negotiable caps.
 *
 * HARD RULES (docs/teamvoice/SAFETY.md):
 *  - Official LinkedIn API only, with each member's own OAuth consent. No browser
 *    automation, cookies, scraping or unofficial endpoints. Every LinkedIn URL the system
 *    calls is listed in this file.
 *  - No automated likes, comments on other people's posts, connection requests or
 *    engagement pods. The only comment the system posts is the author's own first comment
 *    (the link) on her own approved post.
 *  - Every post is approved by its author unless an admin enabled trusted auto-post.
 */

// Verified against learn.microsoft.com/linkedin (Posts, Images, Comments, Versioning) in
// November 2026. Versions are supported for at least one year after release; 202610 is one
// month behind the newest (202611) and stable. Bump deliberately, never by default.
export const LINKEDIN_VERSION = "202610";
export const RESTLI_PROTOCOL_VERSION = "2.0.0";

export const LINKEDIN_AUTHORIZE_URL = "https://www.linkedin.com/oauth/v2/authorization";
export const LINKEDIN_TOKEN_URL = "https://www.linkedin.com/oauth/v2/accessToken";
export const LINKEDIN_USERINFO_URL = "https://api.linkedin.com/v2/userinfo";
export const LINKEDIN_POSTS_URL = "https://api.linkedin.com/rest/posts";
export const LINKEDIN_IMAGES_INIT_URL = "https://api.linkedin.com/rest/images?action=initializeUpload";
export const linkedinCommentsUrl = (postUrn: string) =>
  `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(postUrn)}/comments`;
export const linkedinPostPermalink = (postUrn: string) => `https://www.linkedin.com/feed/update/${postUrn}/`;

/** "openid profile" identifies the member (person URN via /v2/userinfo); w_member_social posts as her. */
export const DEFAULT_LINKEDIN_SCOPES = "openid profile w_member_social";

/** Self-serve apps get ~60-day tokens and no refresh tokens: remind at day 50. */
export const TOKEN_REMINDER_DAYS_BEFORE_EXPIRY = 10;

/** Absolute per-account daily ceiling. tv_members.max_posts_per_day is clamped to this. */
export const HARD_DAILY_POST_CAP = 2;

/** Near-duplicate window and threshold across ALL members' posts. */
export const SIMILARITY_WINDOW_DAYS = 14;

/** LinkedIn's commentary limit is 3000 characters; we stay well under it. */
export const POST_MIN_CHARS = 120;
export const POST_MAX_CHARS = 1300;
export const FIRST_COMMENT_MAX_CHARS = 600;
/** Roughly what LinkedIn shows before "...see more". The hook must land inside it. */
export const HOOK_MAX_CHARS = 210;
export const MAX_HASHTAGS = 3;

export const POST_FORMATS = [
  "cold_email_autopsy",
  "rating",
  "behind_the_scenes",
  "hot_take",
  "poll",
  "story",
  "before_after",
] as const;
export type PostFormat = (typeof POST_FORMATS)[number];

export const FACT_CATEGORIES = ["customer_win", "stat", "product_update", "lesson", "story"] as const;
export type FactCategory = (typeof FACT_CATEGORIES)[number];

/**
 * Deep links to the LinkedIn profile edit forms. Profile edits are NOT possible through
 * the self-serve API, so Team Voice only hands members copy-paste text and these links.
 * LinkedIn can change these paths; /in/me/ always resolves to the signed-in profile.
 */
export const LINKEDIN_PROFILE_EDIT_LINKS = {
  headline: "https://www.linkedin.com/in/me/edit/forms/intro/new/",
  about: "https://www.linkedin.com/in/me/edit/forms/summary/new/",
  experience: "https://www.linkedin.com/in/me/edit/forms/position/new/",
  featured: "https://www.linkedin.com/in/me/",
  banner: "https://www.linkedin.com/in/me/",
} as const;
