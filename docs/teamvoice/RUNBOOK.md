# Team Voice runbook

Everything below can be done from the dashboard (`/internal/team/admin`) unless it says SQL.
The audit log (Admin, Audit) records every action with actor and time.

## Stop everything now (kill switch)

**Admin, then Kill switch: pause everything.** Ticks return `{"paused": true}`: no planning, no
generation, no publishing, no comments, no pings. Approvals still work, so nothing is lost.
Click **Resume Team Voice** to undo it.

If the dashboard is down:

```sql
INSERT INTO tv_settings (key, value) VALUES ('global_pause', 'true')
ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = now();
```

Pause a single person: **Admin, Members, paused**. Her approved posts wait and are not dropped.
For a harder stop, disable the `teamvoice-tick` workflow (Actions, then the workflow, then ⋯, then Disable).

## LinkedIn token expiry

- Tokens last about 60 days and cannot be refreshed. At day 50 she gets a Slack DM. The dashboard
  badge turns amber when fewer than 10 days are left and red when the token has expired or been revoked.
- When it expires, or LinkedIn answers 401, her token is marked invalid and her due post fails
  with "Reconnect LinkedIn". She gets a DM and trusted auto-post is switched off.
- Fix: she clicks **Reconnect LinkedIn** on her dashboard, then **Requeue for approval** on the
  failed post, then **Approve**.

## Failed posts

**Admin, then Queue, then Failures** shows the error from LinkedIn.

| Error | Meaning | Action |
|---|---|---|
| `LinkedIn token expired or was revoked` | 401 | She reconnects, then requeues |
| `LinkedIn refused the permission` | 403: app lost a product/scope | Check the Products and Auth tabs in the LinkedIn app; alert also goes to the admin channel |
| `LinkedIn refused the request (422): … duplicate` | LinkedIn saw it as a duplicate | Edit the text, requeue |
| `LinkedIn server error 5xx` after max attempts | Outage | Requeue later |
| `Publishing was interrupted, so it may or may not be live` | Process died mid-publish | **Check her LinkedIn profile first.** If live, skip it. If not, requeue. |
| `No response from LinkedIn … Check the profile before retrying` | Timeout with unknown outcome | Same as above |
| `Link comment failed` | Post is live, comment failed | She adds the comment herself (the DM includes the text) |

`429` is never a failure: the post goes back to approved with `next_attempt_at` and retries
automatically.

## Drafts not appearing

1. Admin, then Audit: look for `day_planned` today. If it is missing, check the GitHub Action is running
   (Actions tab) and the tick returns 200.
2. Look at the tick JSON in the Action log: `errors.generate` shows LLM problems. `budget_exhausted`
   means `TEAMVOICE_LLM_DAILY_BUDGET` is used up. Drafts resume after midnight IST.
3. The member needs: active, not paused, LinkedIn connected and not expiring before the slot, and a
   **confirmed** voice profile.
4. `needs_human` drafts are waiting for her edit. The card lists the failed checks.

## Rotating the encryption key

1. Generate a new key: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
2. On Render set `TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS` = current key and
   `TEAMVOICE_TOKEN_ENCRYPTION_KEY` = new key. Deploy. Both keys decrypt, and new tokens use the new key.
3. With the production env loaded (Render Shell):
   ```bash
   cd backend
   npm run teamvoice:rotate-key -- --dry-run
   npm run teamvoice:rotate-key
   ```
   Safe while live: each row is only replaced if it still holds the ciphertext that was read.
4. Remove `TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS`. Deploy.

If the old key is lost, tokens cannot be decrypted. Delete them
(`DELETE FROM tv_linkedin_tokens;`) and ask everyone to reconnect. No posts are lost.

## Rotating other secrets

- Tick secret: update the Render env and the GitHub secret together. Ticks fail with 401 between the two changes, which is harmless.
- Slack signing secret / bot token: regenerate in the Slack app, then update Render.
- LinkedIn client secret: generate a new one on the Auth tab, update Render. Existing member tokens
  keep working.

## Rolling back

- **Code**: redeploy the previous commit. Team Voice is isolated under `/internal/teamvoice`; the
  only shared change is two lines in `backend/src/app.ts` mounting the router.
- **Data**: the migration is additive (`tv_*` tables only). To remove Team Voice completely
  (destroys its data):
  ```sql
  DROP TABLE IF EXISTS tv_engagement_pings, tv_post_metrics, tv_posts, tv_image_assets, tv_profile_kits,
    tv_linkedin_tokens, tv_oauth_states, tv_voice_profiles, tv_fact_bank, tv_topics, tv_settings,
    tv_job_runs, tv_llm_usage, tv_format_weights, tv_audit_log, tv_members CASCADE;
  DELETE FROM schema_migrations WHERE filename = '20250101000007_teamvoice.sql';
  ```
  Ask members to remove the app under LinkedIn, then Settings, then Data privacy, then Permitted services.

## Re-running a periodic job

Jobs run once per period, keyed in `tv_job_runs`. To force a re-run (for example re-planning tomorrow
after adding members):

```sql
DELETE FROM tv_job_runs WHERE job = 'plan' AND run_key = '2026-12-01';
```

The next tick runs it again. Planning never duplicates a member's slot (unique on member + day + slot).
