/**
 * Standalone Team Voice worker. Runs one tick and exits (for a Render cron job, a manual
 * run, or debugging), or loops locally with --loop. Production scheduling is the GitHub
 * Actions workflow calling POST /internal/teamvoice/tick; this entrypoint does the same work
 * without HTTP.
 *
 *   npx tsx src/teamvoice/worker.ts           # one tick
 *   npx tsx src/teamvoice/worker.ts --loop    # every 10 minutes (local development only)
 */
import "dotenv/config";
import { pool } from "../lib/db";
import { runTick } from "./services/tick";

const LOOP_INTERVAL_MS = 10 * 60 * 1000;

async function once() {
  const result = await runTick();
  console.log(JSON.stringify({ at: new Date().toISOString(), ...result }));
  return result;
}

async function main() {
  if (!process.argv.includes("--loop")) {
    const result = await once();
    await pool.end();
    process.exitCode = Object.keys(result.errors).length ? 1 : 0;
    return;
  }
  await once();
  setInterval(() => {
    once().catch((err) => console.error("[teamvoice] tick failed:", (err as Error).message));
  }, LOOP_INTERVAL_MS);
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error("[teamvoice] worker failed:", (err as Error).message);
    await pool.end();
    process.exit(1);
  });
}
