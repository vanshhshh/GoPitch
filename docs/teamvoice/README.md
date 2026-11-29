# Team Voice

Team Voice is an internal tool for the GoPitch growth team (10 to 15 people). It helps each
member post about GoPitch on LinkedIn **from her own account**, through the **official LinkedIn
API**, with **her approval on every post**. It drafts posts in her voice and handles scheduling
and publishing. It also nudges teammates by DM so they can engage, but they always do that
themselves, by hand. Everything runs on free tiers.

- Hard rules and the list of things it will never do: [SAFETY.md](SAFETY.md)
- First-time setup: [SETUP.md](SETUP.md)
- Operations (token expiry, failures, kill switch, key rotation, rollback): [RUNBOOK.md](RUNBOOK.md)
- Implementation plan and conflicts with existing code: [PLAN.md](PLAN.md)

## Architecture

```mermaid
flowchart LR
  subgraph GH[GitHub Actions]
    T[teamvoice-tick.yml<br/>every 10 min]
  end
  subgraph Render[Render free web service]
    API[Express app<br/>/internal/teamvoice]
    TICK[runTick]
  end
  DB[(Postgres<br/>tv_* tables)]
  LI[LinkedIn REST API<br/>OAuth, Posts, Images, Comments]
  SL[Slack<br/>Web API + interactivity]
  GM[Gemini free tier]
  WEB[Next.js<br/>/internal/team]

  T -- POST /tick + secret --> API --> TICK
  TICK -- claims rows<br/>SKIP LOCKED --> DB
  TICK -- drafts --> GM
  TICK -- publish approved posts<br/>+ author's link comment --> LI
  TICK -- approval cards, DMs, report --> SL
  SL -- signed button / modal payloads --> API
  WEB -- JWT + allowlist --> API
  API -- OAuth code flow --> LI
```

### Data flow of one post

1. **Plan** (first tick after 17:00 IST, once per day via `tv_job_runs`): pick members who
   should post tomorrow (weekly target, weekdays only), give each a staggered slot inside
   08:00 to 20:00 IST with jitter, and assign formats so no two accounts share one while
   formats remain. Learned format weights apply here. Empty `draft` rows are inserted.
2. **Generate** (a few drafts per tick): topic + facts from the fact bank + her voice profile go
   to the LLM. The safety pipeline checks the reply: em dashes, banned phrases, her never-say
   list, links in the body, length, the hook, hashtags, fact-bank-only numbers and quotes, and
   near-duplicates against every member's posts from the last 14 days. On violations the model
   retries with the reasons (up to `TEAMVOICE_MAX_REGENERATIONS`). If it still fails, the
   draft becomes `needs_human`.
3. **Approve** (skipped under **autopilot**, where an admin has made the team fully automatic:
   members only connect LinkedIn from an admin-sent link, drafts that pass every check publish at
   their slot, and members just get a heads-up with Skip): a Slack card goes to her DM with Approve / Edit / Skip / Regenerate (same actions
   on the dashboard). Only the author can approve. Edits are re-checked. A slot that passes
   without approval is **held**, never published, unless an admin turned on trusted auto-post
   for that account.
4. **Publish** (tick, inside the posting window): due approved posts are claimed atomically,
   the daily cap is re-checked under a per-member lock, the optional image card is uploaded,
   and the post is created via the Posts API. Errors are classified as: 401 (reconnect DM), 429
   (back off), 5xx (bounded retries), content errors (fail with reason), and no response
   (fail, never retried, to avoid double posts).
5. **First comment**: about 90 seconds later (next tick), her own comment with the GoPitch link
   is added to her own post.
6. **Engagement assistant**: 20 to 60 minutes after publishing, 3 or 4 teammates get a DM with
   the link and an editable starting point. Teammates are rotated so the same pairs do not
   repeat. They decide whether to engage and do it themselves.
7. **Analytics**: Friday DM to log numbers manually. Monday report to the report channel (by
   person, by format, top hooks, suggestions). Format weights are updated for planning.

### Module map

| Path | What |
|---|---|
| `backend/src/teamvoice/constants.ts` | Pinned `Linkedin-Version` / `X-Restli-Protocol-Version`, endpoints, hard caps |
| `backend/src/teamvoice/routes.ts` | Router, mounted at `/internal/teamvoice` |
| `backend/src/teamvoice/services/` | generator, approvals, publisher, engagement, analytics, profileKit, tick, … |
| `backend/src/teamvoice/safety/` | style rules, fact-bank claim validator, pipeline |
| `backend/src/teamvoice/worker.ts` | Standalone entrypoint: `npm run teamvoice:worker` (one tick) |
| `backend/sql/migrations/20250101000007_teamvoice.sql` | All `tv_*` tables (additive) |
| `frontend/app/internal/team/` | Dashboard: queue, voice, profile kit, reply helper, numbers, admin |
| `.github/workflows/teamvoice-tick.yml` | The scheduler |

### HTTP surface

| Route | Auth |
|---|---|
| `POST /internal/teamvoice/tick` | `X-TeamVoice-Tick-Secret` |
| `POST /internal/teamvoice/slack/interactions`, `/slack/commands` | Slack signature (v0 HMAC, 5 min window) |
| `GET /internal/teamvoice/linkedin/start`, `/linkedin/callback` | one-time OAuth state + httpOnly CSRF cookie |
| everything else | GoPitch JWT **and** email on `TEAMVOICE_ALLOWED_EMAILS`; `/admin/*` needs `TEAMVOICE_ADMIN_EMAILS`. Others get 404. |

## Environment variables

All are documented with defaults in [`backend/.env.example`](../../backend/.env.example).

| Variable | Required | Purpose |
|---|---|---|
| `TEAMVOICE_ALLOWED_EMAILS`, `TEAMVOICE_ADMIN_EMAILS` | yes | Who can open the tool / administer it |
| `TEAMVOICE_TOKEN_ENCRYPTION_KEY` | yes | 64-hex AES-256-GCM key for LinkedIn tokens |
| `TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS` | rotation only | Old key while re-encrypting |
| `TEAMVOICE_TICK_SECRET` | yes | Shared with the GitHub Action |
| `TEAMVOICE_PUBLIC_API_URL`, `TEAMVOICE_DASHBOARD_URL`, `TEAMVOICE_GOPITCH_LINK` | yes | Links in OAuth, Slack and first comments |
| `TEAMVOICE_LINKEDIN_CLIENT_ID`, `_CLIENT_SECRET`, `_REDIRECT_URI` | yes | LinkedIn app |
| `TEAMVOICE_SLACK_BOT_TOKEN`, `_SIGNING_SECRET` | yes | Slack app |
| `TEAMVOICE_SLACK_REPORT_CHANNEL`, `_ADMIN_CHANNEL` | recommended | Weekly report, alerts |
| `TEAMVOICE_GEMINI_API_KEY` (or `GEMINI_API_KEY`) | yes | LLM |
| `TEAMVOICE_LLM_DAILY_BUDGET` | no (200) | Hard cap on LLM calls per IST day |
| schedule / generation / publish knobs | no | See `.env.example` |
| Frontend `TEAMVOICE_HOST` | no (`team.gopitch.in`) | Host that maps onto `/internal/team` |

## Free-tier limits and what breaks when exceeded

| Service | Free limit (check current numbers) | Team Voice usage | When exceeded |
|---|---|---|---|
| **Render free web service** | Sleeps after ~15 min idle; 750 instance hours/month | Woken every 10 min by the tick, so effectively always on (~730 h/month) | Over 750 h the service is suspended until the month resets: nothing publishes, approvals still sit safely in the DB. A cold start can take ~1 min; the Action retries for that. |
| **GitHub Actions** | Unlimited minutes on public repos; 2,000 min/month on private (Free plan). Scheduled runs can be delayed under load. | ~4,400 runs/month at well under a minute each. **On a private repo each run bills as one minute, so this alone can exceed 2,000 min.** | Ticks stop: nothing plans, drafts or publishes. Fixes: make the tick interval 20 to 30 minutes (posts are only scheduled to the minute anyway), or move the trigger to a free external cron (for example cron-job.org) that calls the same endpoint with the same header. |
| **LinkedIn API** | Share on LinkedIn: 150 requests/member/day, 100,000/app/day. Comment creation is throttled per member per minute. | ≤ 2 posts + 2 comments + 2 image uploads per member per day | 429: backoff and retry; the post stays approved. |
| **LinkedIn tokens** | 60-day access tokens, no refresh tokens for self-serve apps | DM at day 50; dashboard badge | Expired: her posts are held (failed with "reconnect"), nothing else is affected. |
| **Gemini free tier** | Per-minute and per-day request caps per model (they change; see Google AI Studio) | ~1 to 4 calls per draft, 1 per teammate suggestion; capped by `TEAMVOICE_LLM_DAILY_BUDGET` | 429: the adapter backs off and retries. When the budget or quota is gone, drafts wait in `draft` and later ticks resume them; suggestions fall back to a neutral prompt. |
| **Slack free workspace** | 90-day message history; bot API rate limits (~1 msg/sec/channel) | A few messages per member per day | Old cards disappear from history: use the dashboard. Slack down: actions still work in the dashboard. |
| **Postgres (existing)** | Depends on the existing plan | Small tables; image cards are ~50 to 150 KB PNGs in `tv_image_assets` | Disable cards with `TEAMVOICE_IMAGES_ENABLED=false` if storage is tight. |

## Tests

```bash
cd backend
npm run lint && npm run typecheck && npm run typecheck:teamvoice
npm run test:teamvoice     # Team Voice only
npm test                   # whole backend suite
```

Unit tests cover encryption (including rotation), similarity, banned phrases and em dashes,
the fact-bank validator, stagger/jitter/quiet hours, cadence caps, format rotation, the state
machine, Slack signatures, LinkedIn error classification and little-text escaping. Integration
tests run the real app on PGlite with LinkedIn, Slack and Gemini mocked by msw. They cover the
OAuth flow, publishing, 401/429/5xx/content errors, duplicate and concurrent ticks, the kill
switch, caps and trusted auto-post. An end-to-end test runs seed → plan → generate → approve via
a signed Slack payload → publish → first comment → teammate pings.

On Windows, run Vitest from a path with an upper-case drive letter (`C:\...`).
