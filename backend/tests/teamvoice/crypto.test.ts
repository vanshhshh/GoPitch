import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, needsReencryption } from "../../src/teamvoice/crypto";

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

describe("Team Voice token encryption", () => {
  beforeEach(() => {
    process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY = KEY_A;
    delete process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS;
  });
  afterEach(() => {
    delete process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS;
  });

  it("round-trips a token", () => {
    const token = "AQX_linkedin_access_token_example";
    const enc = encryptSecret(token);
    expect(enc).not.toContain(token);
    expect(enc.split(":")).toHaveLength(4);
    expect(decryptSecret(enc)).toBe(token);
  });

  it("uses a random IV so equal inputs encrypt differently", () => {
    expect(encryptSecret("same")).not.toBe(encryptSecret("same"));
  });

  it("detects tampering via the GCM auth tag", () => {
    const [kid, iv, tag, ct] = encryptSecret("secret-token").split(":");
    const flipped = ct!.slice(0, -1) + (ct!.endsWith("0") ? "1" : "0");
    expect(() => decryptSecret([kid, iv, tag, flipped].join(":"))).toThrow();
  });

  it("rejects malformed values and bad keys", () => {
    expect(() => decryptSecret("nope")).toThrow(/Malformed/);
    process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY = "short";
    expect(() => encryptSecret("x")).toThrow(/64-character hex/);
    delete process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY;
    expect(() => encryptSecret("x")).toThrow(/not set/);
  });

  it("decrypts with the previous key during a rotation and flags re-encryption", () => {
    const oldValue = encryptSecret("rotate-me");
    process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY = KEY_B;
    expect(() => decryptSecret(oldValue)).toThrow(/No configured/);
    process.env.TEAMVOICE_TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_A;
    expect(decryptSecret(oldValue)).toBe("rotate-me");
    expect(needsReencryption(oldValue)).toBe(true);
    expect(needsReencryption(encryptSecret("rotate-me"))).toBe(false);
  });
});
