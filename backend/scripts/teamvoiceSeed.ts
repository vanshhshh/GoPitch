/**
 * Seeds Team Voice with 3 fake members, sample voice profiles, 15 placeholder facts and 20
 * topics. Idempotent: members are matched by email, facts/topics by text.
 *
 *   npx tsx scripts/teamvoiceSeed.ts
 *
 * The facts are placeholders and are ignored by the generator in production until an admin
 * replaces them with real, approved facts.
 */
import "dotenv/config";
import { pool } from "../src/lib/db";
import { seedTeamVoice } from "../src/teamvoice/seed";

if (require.main === module) {
  seedTeamVoice()
    .then((r) => console.log(`Team Voice seed: ${r.members} members, ${r.facts} facts, ${r.topics} topics added.`))
    .catch((err) => {
      console.error("Team Voice seed failed:", (err as Error).message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
