import { afterEach, describe, expect, it, vi } from "vitest";

// emailDelivery imports lib/auth, which requires JWT_SECRET at import time. Set a test value
// before the import so the suite does not depend on a developer's local .env (CI has none).
vi.hoisted(() => {
  process.env.JWT_SECRET ||= "email_delivery_test_jwt_secret";
});

import { sendViaSmtpFallback } from "../src/lib/emailDelivery";

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

describe("sendViaSmtpFallback", () => {
  it("is disabled in production even when fallback env is set", async () => {
    process.env.NODE_ENV = "production";
    process.env.SMTP_FALLBACK_ENABLED = "true";
    process.env.SMTP_USER = "sender@example.com";
    process.env.SMTP_APP_PASSWORD = "secret";

    const result = await sendViaSmtpFallback({
      to: "investor@example.com",
      subject: "Hello",
      body: "Body",
    });

    expect(result.delivered).toBe(false);
    expect(result.via).toBe("none");
    expect(result.error).toMatch(/disabled in production/i);
  });
});
