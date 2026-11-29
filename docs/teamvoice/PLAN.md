# Team Voice: implementation plan

Internal tool that helps GoPitch growth team members post on LinkedIn from their own
accounts through the official LinkedIn API, with author approval on every post. See
[README.md](README.md) for architecture and [SAFETY.md](SAFETY.md) for the hard rules.

## What the repo looks like (findings)

| Area | Existing convention | Team Voice follows it by |
|---|---|---|
| Backend | Express 5, TypeScript (CommonJS), hand-written SQL via `pg` (`src/lib/db.ts`) | New module `backend/src/teamvoice/`, plain SQL, `pool` / `withUserLock` from `lib/db` |
| Migrations | `backend/sql/migrations/*.sql`, applied in filename order by `scripts/migrate.ts`, every file idempotent | One additive migration `20250101000007_teamvoice.sql`, `IF NOT EXISTS` everywhere, only `tv_*` tables |
| Auth | JWT bearer (`requireAuth`), role re-checked from DB for admins | Reuses `requireAuth`, then an email allowlist (`TEAMVOICE_ALLOWED_EMAILS`) and admin list (`TEAMVOICE_ADMIN_EMAILS`) |
| Env | `dotenv`, `backend/.env.example` | All Team Voice vars are prefixed `TEAMVOICE_` and documented in `.env.example` |
| Encryption | AES-256-GCM in `lib/tokenEncryption.ts` | Separate key (`TEAMVOICE_TOKEN_ENCRYPTION_KEY`) with a key id prefix so the key can be rotated without touching Gmail tokens |
| Tests | Vitest; integration tests run the real app on PGlite (`tests/integration/testDb.ts`) | `backend/tests/teamvoice/`, same PGlite shim, `msw` for LinkedIn/Slack/Gemini HTTP |
| Frontend | Next.js 14 App Router, Tailwind, `lib/api.ts` bearer client | Pages under `frontend/app/internal/team/`, not linked from any public page, `noindex` |
| LLM | `lib/llmService.ts` multi-provider router for customer features | Separate `LlmProvider` interface in Team Voice so customer AI budgets and prompts are never shared |

## Module layout

```
backend/src/teamvoice/
  constants.ts        LinkedIn version headers, endpoints, hard caps (single source of truth)
  config.ts           env parsing (TEAMVOICE_*)
  crypto.ts           AES-256-GCM with key ids + rotation support
  clock.ts            injectable clock (tests control time)
  db.ts               settings, audit log, job-run claims
  stateMachine.ts     post status transitions
  similarity.ts       word-shingle Jaccard similarity
  scheduler.ts        quiet hours, stagger + jitter, cadence caps, format rotation
  safety/             banned phrases, fact-bank claim validator, pipeline
  llm/                LlmProvider, Gemini adapter (backoff + daily budget), mock adapter
  linkedin/           OAuth, Posts/Images/Comments client, little-text escaping, error classification
  slack/              signature verification, Web API client, Block Kit builders
  services/           members, voice profiles, generator, approvals, publisher, engagement,
                      analytics, profile kit, images, jobs, tick
  routes.ts           /internal/teamvoice router (dashboard API, OAuth, Slack, tick)
  worker.ts           standalone entrypoint: runs one tick (or loops locally)
backend/scripts/teamvoiceSeed.ts, teamvoiceRotateKey.ts
frontend/app/internal/team/...   dashboard, profile, kit, replies, metrics, admin
.github/workflows/teamvoice-tick.yml, .github/workflows/ci.yml
```

## Migration

`20250101000007_teamvoice.sql` creates the tables from the brief (`tv_members`,
`tv_linkedin_tokens`, `tv_voice_profiles`, `tv_fact_bank`, `tv_topics`, `tv_posts`,
`tv_post_metrics`, `tv_engagement_pings`, `tv_profile_kits`, `tv_audit_log`) plus supporting
tables the features need:

- `tv_oauth_states`: LinkedIn OAuth state (kept separate from the customer `oauth_states`
  table, whose CHECK constraint lists only customer purposes).
- `tv_settings`: global kill switch.
- `tv_job_runs`: one row per (job, period) so daily/weekly jobs run exactly once no matter
  how many ticks fire concurrently.
- `tv_llm_usage`: per-day LLM call counter for the budget guard.
- `tv_image_assets`: generated PNG cards (bytea; cards are small).
- `tv_format_weights`: learned format weights from the analytics loop.

Extra columns over the brief: `tv_members.paused`, `max_posts_per_day`; `tv_posts.slot_date`,
`needs_human` status, claim/attempt/backoff columns, first-comment tracking.

## Conflicts with existing code and how they are resolved

1. **Raw body for Slack signatures.** `app.ts` installs `express.json()` globally. The Team
   Voice router is mounted *before* it, with its own parsers (raw for Slack, JSON elsewhere)
   and its own rate limiter. This is a two-line change to `app.ts`; no customer route moves.
2. **No lint config exists.** ESLint (flat config, typescript-eslint) is added to the backend
   and scoped to Team Voice files so existing customer code is not reformatted or touched.
3. **In-process cron.** The existing Gmail watcher uses `setInterval`; Team Voice does not,
   because Render free instances sleep. Scheduling is the `/tick` endpoint called by GitHub
   Actions.
4. **PGlite is single-connection.** Concurrency safety therefore does not depend on holding
   locks across awaits: every claim is a single atomic `UPDATE ... WHERE id IN (SELECT ...
   FOR UPDATE SKIP LOCKED) AND status = ... RETURNING`, and job runs are claimed with
   `INSERT ... ON CONFLICT DO NOTHING`. Concurrent-tick tests run real interleaved ticks.
5. **Vitest on Windows** needs the working directory path with an upper-case drive letter
   (`C:\...`); a lower-case `c:\` path makes Vitest fail to find its runner. CI is Linux and
   unaffected.

## Slices (build order)

migrations + encryption → LinkedIn connect → voice profiles → generator + safety →
Slack approvals → publisher + tick + GitHub Action → engagement assistant → analytics →
profile kit → admin dashboard → seeds → docs. Typecheck, lint and tests after each slice.
6. **Test memory.** Each integration suite boots its own PGlite instance (several hundred MB).
   `backend/vitest.config.ts` caps Vitest at 2 workers (`VITEST_MAX_WORKERS` overrides, CI uses 3)
   so the full suite does not run out of memory on smaller machines.
