# Team Voice setup

Do these steps once, in order. Free tiers only. Replace `api.gopitch.example` and
`gopitch.example` with the real API and frontend origins.

## 1. LinkedIn developer app

1. Go to <https://www.linkedin.com/developers/apps> and click **Create app**.
   - App name: `GoPitch Team Voice`.
   - LinkedIn Page: the **GoPitch company page**. The app must be associated with it.
   - Privacy policy URL: `https://gopitch.example/privacy` (required).
   - App logo: the GoPitch logo.
2. **Verify the app with the company page.** On the app's *Settings* tab, click **Verify**
   next to the company and send the generated link to a **super admin of the GoPitch page**.
   They open it while signed in and approve. Until then some products stay unavailable.
3. **Products** tab: request both of these. Both are self-serve and usually approved at once.
   - **Sign In with LinkedIn using OpenID Connect** (gives `openid`, `profile`)
   - **Share on LinkedIn** (gives `w_member_social`)
4. **Auth** tab:
   - Authorized redirect URL: `https://api.gopitch.example/internal/teamvoice/linkedin/callback`
     (exactly; add `http://localhost:4000/internal/teamvoice/linkedin/callback` for local dev).
   - Under *OAuth 2.0 scopes*, confirm `openid`, `profile` and `w_member_social` are listed.
     If the Comments API asks for `w_member_social_feed` on your app, set
     `TEAMVOICE_LINKEDIN_SCOPES="openid profile w_member_social w_member_social_feed"` once
     that scope appears on the Auth tab.
   - Copy the **Client ID** and **Primary Client Secret** into `TEAMVOICE_LINKEDIN_CLIENT_ID` /
     `TEAMVOICE_LINKEDIN_CLIENT_SECRET`.
5. Self-serve apps get 60-day tokens and **no refresh tokens**. Team Voice handles this with a
   day-50 Slack reminder. Nothing to configure.

The API version is pinned in `backend/src/teamvoice/constants.ts` (`LINKEDIN_VERSION = "202610"`).
LinkedIn supports each version for at least a year. Bump it deliberately after reading the
migration notes.

## 2. Slack app

1. Go to <https://api.slack.com/apps>, click **Create New App**, choose **From scratch**, name it
   `Team Voice`, and pick the team workspace (the free plan is fine).
2. **OAuth & Permissions**, then Bot Token Scopes:
   - `chat:write` (cards, DMs, report)
   - `im:write` (open DMs with members)
   - `commands` (the `/teamvoice` slash command)
3. **Interactivity & Shortcuts**: turn it on. Request URL:
   `https://api.gopitch.example/internal/teamvoice/slack/interactions`
4. **Slash Commands**, then **Create New Command**: command `/teamvoice`, request URL
   `https://api.gopitch.example/internal/teamvoice/slack/commands`, usage hint `reply <comment text>`.
5. **App Home**: enable the Messages tab and tick "Allow users to send Slash commands and
   messages from the messages tab".
6. **Install to Workspace**. Copy the **Bot User OAuth Token** (`xoxb-…`) into
   `TEAMVOICE_SLACK_BOT_TOKEN`, and the **Signing Secret** (Basic Information) into
   `TEAMVOICE_SLACK_SIGNING_SECRET`.
7. Create `#teamvoice-report` and `#teamvoice-admin`, invite the bot to both (`/invite @Team Voice`),
   and put their channel ids (right-click the channel, *View channel details*, bottom of the dialog)
   into `TEAMVOICE_SLACK_REPORT_CHANNEL` / `TEAMVOICE_SLACK_ADMIN_CHANNEL`.
8. Each member's Slack user id: click her profile, open **⋮**, then **Copy member ID** (`U…`).

## 3. Gemini key

1. Go to <https://aistudio.google.com/apikey> and create an API key in a project **without billing**,
   so it stays on the free tier.
2. Put it in `TEAMVOICE_GEMINI_API_KEY`. Keep `TEAMVOICE_LLM_DAILY_BUDGET` under the free daily
   request quota shown in AI Studio for `gemini-2.5-flash` (the default of 200 suits a 15-person team).

## 4. Secrets and env on Render

Generate the two secrets:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # TEAMVOICE_TOKEN_ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"  # TEAMVOICE_TICK_SECRET
```

In the Render dashboard, open the existing API service, go to **Environment**, and add every
`TEAMVOICE_*` variable from `backend/.env.example`. At minimum:
`TEAMVOICE_ALLOWED_EMAILS`, `TEAMVOICE_ADMIN_EMAILS`, `TEAMVOICE_TOKEN_ENCRYPTION_KEY`,
`TEAMVOICE_TICK_SECRET`, `TEAMVOICE_PUBLIC_API_URL`, `TEAMVOICE_DASHBOARD_URL`, the LinkedIn,
Slack and Gemini values.

If you use `team.gopitch.in`, add `https://team.gopitch.in` to the API's `FRONTEND_URL`
(comma-separated) so CORS allows it. Then point the domain at the frontend host and set
`TEAMVOICE_DASHBOARD_URL=https://team.gopitch.in`. Without a subdomain, use
`https://gopitch.example/internal/team`.

## 5. Deploy and migrate

```bash
cd backend
npm run migrate          # applies 20250101000007_teamvoice.sql (additive, idempotent)
npm run teamvoice:seed   # optional: 3 demo members, 15 PLACEHOLDER facts, 20 topics
```

Deploy the backend and frontend as usual. Check: `POST /internal/teamvoice/tick` without the header
returns 401.

**Replace the placeholder facts before go-live.** They are marked `[PLACEHOLDER]`, and the
generator ignores them in production, so with no real facts posts make no factual claims at all.
Delete the demo members (Admin, Members: set inactive) once real members exist.

## 6. GitHub Actions secret

Go to the repository's **Settings**, then **Secrets and variables**, then **Actions**, then **New repository secret**:

- `TEAMVOICE_TICK_URL` = `https://api.gopitch.example/internal/teamvoice/tick`
- `TEAMVOICE_TICK_SECRET` = the same value as on Render

Open **Actions**, then **teamvoice-tick**, then **Run workflow**, to test. The log prints the step summary.
Scheduled runs start automatically on the default branch. On a **private** repo, read the
GitHub Actions row in the free-tier table in [README.md](README.md) first.

## 7. Onboarding with autopilot (members only connect LinkedIn)

1. Admin: **Admin, Turn autopilot on** (once).
2. **Admin, Members, Add a member**: name, email, real role title (Slack member id optional).
3. Her connect link appears in her row as soon as she is added (or click **Get connect link**).
   Copy it (or **Copy link + message**, which explains that posts publish automatically) and send
   it to her yourself. Slack id is optional. The link works once and expires in 7 days.
4. She taps it, approves on LinkedIn, and sees "You're all set". She needs no GoPitch login and
   does not go on `TEAMVOICE_ALLOWED_EMAILS`.
5. Team Voice gives her a distinct persona (editable in Admin, Voice) and turns on auto-posting.
   Before each post she gets a Slack heads-up with Skip; she never has to act.
6. Every ~50 days she gets a one-tap reconnect DM. LinkedIn does not allow automatic refresh.

Autopilot turns off the weekly numbers form, teammate engagement nudges and profile-kit
reminders. Drafts that fail the safety checks never post; they are reported to the admin channel.

## 8. Onboarding without autopilot (approval mode)

1. Admin: add her email to `TEAMVOICE_ALLOWED_EMAILS` on Render (and redeploy), then
   **Admin, Members, Add a member** with her real role title and Slack member id.
2. She signs in to GoPitch with that email and opens `/internal/team` (or `team.gopitch.in`).
3. **My queue, Connect LinkedIn**: she approves the LinkedIn consent screen with her own account.
4. **My voice**: she pastes 3 to 5 of her posts (or answers the questionnaire), clicks **Draft my
   voice profile**, fixes anything that is not her, and clicks **Save & confirm**.
5. **Profile kit, Generate my kit**: she copies each block into LinkedIn using the links, then
   clicks **I pasted everything** and runs the profile audit.
6. From the next plan (17:00 IST) she gets Slack approval cards. Nothing posts until she approves.
7. Only after a few weeks of clean approvals should an admin consider trusted auto-post for her,
   and only if she asks for it.
