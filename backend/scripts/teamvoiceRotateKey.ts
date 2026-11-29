/**
 * Re-encrypts every stored LinkedIn token with the current Team Voice key.
 *
 * Rotation (see docs/teamvoice/RUNBOOK.md):
 *   1. Set TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS = the old key,
 *      TEAMVOICE_TOKEN_ENCRYPTION_KEY = a new 64-char hex key. Deploy.
 *   2. npx tsx scripts/teamvoiceRotateKey.ts            (or --dry-run first)
 *   3. Remove TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS. Deploy.
 *
 * Each row is updated only if it still holds the ciphertext that was read, so running this
 * while the app is live is safe. Token values are never printed.
 */
import "dotenv/config";
import { pool } from "../src/lib/db";
import { decryptSecret, encryptSecret, needsReencryption } from "../src/teamvoice/crypto";

export async function rotateTokens(opts: { dryRun: boolean }): Promise<{ rotated: number; current: number; failed: string[] }> {
  const rows = (await pool.query("SELECT member_id, access_token_enc FROM tv_linkedin_tokens")).rows as { member_id: string; access_token_enc: string }[];
  let rotated = 0;
  let current = 0;
  const failed: string[] = [];
  for (const row of rows) {
    if (!needsReencryption(row.access_token_enc)) {
      current++;
      continue;
    }
    try {
      const fresh = encryptSecret(decryptSecret(row.access_token_enc));
      if (!opts.dryRun) {
        await pool.query("UPDATE tv_linkedin_tokens SET access_token_enc = $3 WHERE member_id = $1 AND access_token_enc = $2", [row.member_id, row.access_token_enc, fresh]);
      }
      rotated++;
    } catch {
      failed.push(row.member_id);
    }
  }
  return { rotated, current, failed };
}

if (require.main === module) {
  const dryRun = process.argv.includes("--dry-run");
  rotateTokens({ dryRun })
    .then((r) => {
      console.log(`${dryRun ? "[dry run] would re-encrypt" : "re-encrypted"} ${r.rotated} token(s); ${r.current} already on the current key.`);
      if (r.failed.length) {
        console.error(`Could not decrypt tokens for members: ${r.failed.join(", ")}. Set TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS or ask them to reconnect.`);
        process.exitCode = 1;
      }
    })
    .finally(() => pool.end());
}
