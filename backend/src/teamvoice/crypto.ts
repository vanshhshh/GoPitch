/**
 * AES-256-GCM encryption for LinkedIn access tokens at rest.
 *
 * Stored format: "<keyId>:<iv>:<authTag>:<ciphertext>" (hex). keyId is the first 8 hex
 * chars of sha256(key), so after a rotation the decryptor picks the right key and
 * scripts/teamvoiceRotateKey.ts can re-encrypt rows still on the previous key.
 *
 * Keys: TEAMVOICE_TOKEN_ENCRYPTION_KEY (current, 64 hex chars) and, during a rotation only,
 * TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS. Tokens and plaintext are never logged.
 */
import * as crypto from "crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;

interface Key {
  id: string;
  bytes: Buffer;
}

function parseKey(hex: string, name: string): Key {
  const bytes = Buffer.from(hex, "hex");
  if (bytes.length !== 32 || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(`${name} must be a 64-character hex string (32 bytes).`);
  }
  return { id: crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 8), bytes };
}

function currentKey(): Key {
  const hex = process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY;
  if (!hex) {
    throw new Error(
      "TEAMVOICE_TOKEN_ENCRYPTION_KEY is not set. Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\""
    );
  }
  return parseKey(hex, "TEAMVOICE_TOKEN_ENCRYPTION_KEY");
}

function allKeys(): Key[] {
  const keys = [currentKey()];
  const previous = process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS;
  if (previous) keys.push(parseKey(previous, "TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS"));
  return keys;
}

export function encryptSecret(plaintext: string): string {
  const key = currentKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key.bytes, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
  return [key.id, iv.toString("hex"), cipher.getAuthTag().toString("hex"), ciphertext.toString("hex")].join(":");
}

export function decryptSecret(stored: string): string {
  const parts = stored.split(":");
  if (parts.length !== 4 || parts.some((p) => !p)) {
    throw new Error("Malformed encrypted value: expected keyId:iv:authTag:ciphertext.");
  }
  const [keyId, ivHex, tagHex, ctHex] = parts as [string, string, string, string];
  const key = allKeys().find((k) => k.id === keyId);
  if (!key) throw new Error(`No configured Team Voice encryption key matches key id ${keyId}.`);
  const decipher = crypto.createDecipheriv(ALGORITHM, key.bytes, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(ctHex, "hex")), decipher.final()]).toString("utf-8");
}

/** True when the value was encrypted with an older key and should be re-encrypted. */
export function needsReencryption(stored: string): boolean {
  return stored.split(":")[0] !== currentKey().id;
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
