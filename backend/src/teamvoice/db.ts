/** Shared persistence helpers: clock, audit log, settings (kill switch), job-run claims. */
import { pool, Queryable } from "../lib/db";

let nowFn: () => Date = () => new Date();

/** Current time. Tests replace it with setClock so schedules are deterministic. */
export function now(): Date {
  return nowFn();
}

export function setClock(fn: (() => Date) | null) {
  nowFn = fn ?? (() => new Date());
}

export async function audit(
  actor: string,
  action: string,
  entity: string,
  entityId: string | null,
  meta: Record<string, unknown> = {},
  db: Queryable = pool
) {
  await db.query("INSERT INTO tv_audit_log (actor, action, entity, entity_id, meta, at) VALUES ($1, $2, $3, $4, $5, $6)", [
    actor,
    action,
    entity,
    entityId,
    JSON.stringify(meta),
    now(),
  ]);
}

export async function isGloballyPaused(db: Queryable = pool): Promise<boolean> {
  const row = (await db.query("SELECT value FROM tv_settings WHERE key = 'global_pause'")).rows[0];
  return row?.value === true;
}

export async function setGlobalPause(paused: boolean, actor: string) {
  await pool.query(
    `INSERT INTO tv_settings (key, value, updated_at) VALUES ('global_pause', $1::jsonb, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [JSON.stringify(paused), now()]
  );
  await audit(actor, paused ? "kill_switch_on" : "kill_switch_off", "settings", "global_pause");
}

/**
 * Claims (job, runKey) exactly once across any number of concurrent ticks. Returns true
 * for the single caller that inserted the row.
 */
export async function claimJobRun(job: string, runKey: string, db: Queryable = pool): Promise<boolean> {
  const result = await db.query(
    "INSERT INTO tv_job_runs (job, run_key, started_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING job",
    [job, runKey, now()]
  );
  return result.rows.length === 1;
}
