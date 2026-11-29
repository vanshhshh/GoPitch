# Team Voice safety rules

These rules are enforced in code (the file that enforces each one is listed) and repeated as
comments where it happens. Changing one is a product decision, not a refactor.

## The hard rules

| Rule | Why | Enforced in |
|---|---|---|
| **Official LinkedIn API only, with each member's own OAuth consent.** No browser automation, cookies, session tools, scraping or unofficial endpoints. | Anything else breaks LinkedIn's User Agreement, can get personal accounts restricted, and puts teammates' own profiles at risk for a company tool. | `teamvoice/constants.ts` (the only LinkedIn URLs called), `linkedin/client.ts` |
| **No auto-liking, auto-commenting, auto-connecting, engagement pods or fake interaction.** The system only suggests comments. Teammates edit them and post them themselves. | Coordinated fake engagement is inauthentic behaviour under LinkedIn's Professional Community Policies, and audiences can tell. | `services/engagement.ts` (DM only), `linkedin/client.ts` (no reaction/connection calls exist) |
| **No identical or near-identical text across accounts.** Every draft and every human edit is compared against all members' posts from the last 14 days (word-shingle Jaccard + damped word overlap, threshold 0.3). | Copy-paste posts across employees read as spam and get down-ranked. | `similarity.ts`, `safety/pipeline.ts` |
| **Cadence.** Default 1 post per account per weekday, configurable per account, hard cap 2 per day in code. Slots staggered by hours with jitter. Nothing outside 08:00 to 20:00 IST by default. | Natural, human cadence. No bursts. | `scheduler.ts`, `services/publisher.ts` (re-checked under a per-member lock at publish time), DB `CHECK` |
| **Every post is approved by its author, unless she is on auto-post.** Auto-post is off by default and only an admin can turn it on: per member (trusted auto-post) or for the whole team (**autopilot**). Under autopilot, connecting LinkedIn from the admin's link is her consent; the link message states plainly that posts will publish automatically, how often, and that she gets a heads-up with Skip before each one. Auto-post **turns itself off after any publishing error or explicit rejection** (and, outside autopilot, after a skip). Drafts that fail any safety check never auto-publish. Admins cannot approve on someone's behalf. Without auto-post, a slot that passes without approval is held, never published. | It is her name and her account. | `services/approvals.ts`, `services/publisher.ts`, `services/autopilot.ts`, `services/members.ts#disableTrusted` |
| **No fabricated claims, metrics, customers or testimonials.** Generated text may only state facts from the admin-maintained `tv_fact_bank`. Every number with a unit or above 10, and every quoted testimonial, must appear in the facts provided. The model must declare which fact ids it used. Placeholder facts are never used in production. | Truthfulness, and legal exposure from invented customer results. | `safety/rules.ts#checkClaims`, `services/generator.ts#pickFacts` |
| **Profiles are truthful.** The experience entry must state her real `role_title`. Profile kits make no claims beyond the fact bank. | Misrepresenting a role is a policy violation and a credibility risk. | `services/profileKit.ts#validateKit` |
| **Style.** No em dashes (or spaced en dashes or `--` used as one), no stock phrases ("thrilled to announce", "excited to share", "let that sink in", …), no generic motivational closings, at most 3 hashtags, a real hook line. **Links go in the first comment, never the post body.** | House voice, and posts that do not read as generated. | `safety/rules.ts` |
| **Tokens are secret.** AES-256-GCM at rest with a key from env, never logged, never returned by the API. | A leaked token can post as her for 60 days. | `crypto.ts`, `services/members.ts#getAccessToken` |

## Things Team Voice will never do

- Log in to LinkedIn as anyone, store passwords or cookies, or drive a browser.
- Scrape LinkedIn pages, profiles, feeds or analytics.
- Like, react to, repost, or comment on any post, other than adding **the author's own first
  comment (the link) to her own approved post**.
- Send connection requests, follow people, or message anyone on LinkedIn.
- Run or join an engagement pod, or schedule teammates to engage at set times.
- Publish a post its author has not approved, unless an admin enabled auto-post (trusted flag
  or autopilot), she consented by connecting, and nothing has gone wrong since.
- Automate engagement, even under autopilot. Autopilot switches teammate nudges off; it never
  replaces them with automated likes or comments.
- Publish when the global kill switch or a member's pause is on.
- Edit a LinkedIn profile. The self-serve API does not allow it, and Team Voice does not try.
  Profile kits are copy-paste text with deep links.
- Invent numbers, customers, quotes, results or roles, or use placeholder facts in production.
- Post the same or nearly the same text on two accounts.
- Retry a publish whose outcome is unknown (stale claim or no response). It is marked failed
  for a human to check, because a retry could double-post.
- Post links in the post body.

## Human review points

1. The fact bank: every fact carries `approved_by`, a source note and an optional expiry.
2. The voice profile: drafted by the model, confirmed by the member. Admin edits reset it to
   unconfirmed until she confirms again.
3. Every draft: approve, edit, skip or regenerate.
4. Every engagement: the teammate decides and writes it.
