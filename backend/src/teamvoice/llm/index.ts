/**
 * LLM provider abstraction for Team Voice. Separate from lib/llmService.ts on purpose:
 * customer features keep their own providers, prompts and budgets.
 *
 * Default adapter: Gemini free tier. Every call passes through a per-day budget guard
 * stored in tv_llm_usage, so a runaway loop cannot burn the free quota.
 */
import { pool } from "../../lib/db";
import { tvConfig } from "../config";
import { localDateString } from "../scheduler";
import { now } from "../db";

export interface LlmRequest {
  system: string;
  prompt: string;
  /** Ask the model for a JSON object. */
  json?: boolean;
  temperature?: number;
  maxTokens?: number;
}

export interface LlmProvider {
  readonly id: string;
  generate(req: LlmRequest): Promise<string>;
}

export class LlmError extends Error {
  constructor(message: string, readonly kind: "rate_limited" | "budget_exhausted" | "unavailable" | "bad_response" | "not_configured") {
    super(message);
  }
}

export type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- Gemini ----------

export interface GeminiOptions {
  apiKey: string;
  model: string;
  maxRetries: number;
  timeoutMs: number;
  sleep?: Sleep;
}

export class GeminiProvider implements LlmProvider {
  readonly id = "gemini";
  constructor(private readonly opts: GeminiOptions) {}

  async generate(req: LlmRequest): Promise<string> {
    if (!this.opts.apiKey) throw new LlmError("TEAMVOICE_GEMINI_API_KEY is not set.", "not_configured");
    const sleep = this.opts.sleep ?? realSleep;
    let lastError: LlmError | null = null;
    for (let attempt = 0; attempt <= this.opts.maxRetries; attempt++) {
      let response: Response;
      try {
        // Key travels in a header, never in the URL, so it cannot leak into request logs.
        response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.opts.model)}:generateContent`,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-goog-api-key": this.opts.apiKey },
            signal: AbortSignal.timeout(this.opts.timeoutMs),
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: req.system }] },
              contents: [{ role: "user", parts: [{ text: req.prompt }] }],
              generationConfig: {
                temperature: req.temperature ?? 0.9,
                maxOutputTokens: req.maxTokens ?? 1500,
                ...(req.json ? { responseMimeType: "application/json" } : {}),
              },
            }),
          }
        );
      } catch (err) {
        lastError = new LlmError(`Gemini request failed: ${(err as Error).message}`, "unavailable");
        await sleep(backoffMs(attempt, null));
        continue;
      }
      if (response.ok) {
        const data = (await response.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
        const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
        if (!text) throw new LlmError("Gemini returned an empty response.", "bad_response");
        return text;
      }
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
      if (response.status === 429 || response.status >= 500) {
        lastError = new LlmError(`Gemini returned ${response.status}.`, response.status === 429 ? "rate_limited" : "unavailable");
        if (attempt < this.opts.maxRetries) await sleep(backoffMs(attempt, retryAfter));
        continue;
      }
      throw new LlmError(`Gemini returned ${response.status}: ${(await response.text()).slice(0, 200)}`, "bad_response");
    }
    throw lastError ?? new LlmError("Gemini failed.", "unavailable");
  }
}

export function backoffMs(attempt: number, retryAfterMs: number | null): number {
  if (retryAfterMs !== null) return Math.min(retryAfterMs, 60_000);
  return Math.min(1000 * 2 ** attempt, 30_000);
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const s = Number(header);
  return Number.isFinite(s) ? s * 1000 : null;
}

// ---------- mock ----------

/** Deterministic adapter for tests and local development. */
export class MockLlmProvider implements LlmProvider {
  readonly id = "mock";
  readonly calls: LlmRequest[] = [];
  constructor(private readonly responder: (req: LlmRequest, callIndex: number) => string) {}

  async generate(req: LlmRequest): Promise<string> {
    this.calls.push(req);
    return this.responder(req, this.calls.length - 1);
  }
}

// ---------- budget guard ----------

export class BudgetedProvider implements LlmProvider {
  constructor(private readonly inner: LlmProvider, private readonly dailyBudget: number, private readonly timeZone: string) {}

  get id() {
    return this.inner.id;
  }

  async generate(req: LlmRequest): Promise<string> {
    const day = localDateString(now(), this.timeZone);
    const result = await pool.query(
      `INSERT INTO tv_llm_usage (day, calls) VALUES ($1, 1)
       ON CONFLICT (day) DO UPDATE SET calls = tv_llm_usage.calls + 1 WHERE tv_llm_usage.calls < $2
       RETURNING calls`,
      [day, this.dailyBudget]
    );
    if (result.rows.length === 0 || this.dailyBudget <= 0) {
      throw new LlmError(`Daily LLM budget of ${this.dailyBudget} calls is used up. Resets at midnight.`, "budget_exhausted");
    }
    return this.inner.generate(req);
  }
}

let override: LlmProvider | null = null;

/** Tests inject a MockLlmProvider here; it is still wrapped by the budget guard. */
export function setLlmProvider(provider: LlmProvider | null) {
  override = provider;
}

export function getLlm(): LlmProvider {
  const cfg = tvConfig();
  let inner: LlmProvider;
  if (override) inner = override;
  else if (cfg.llm.provider === "gemini") {
    inner = new GeminiProvider({ apiKey: cfg.llm.geminiApiKey, model: cfg.llm.geminiModel, maxRetries: cfg.llm.maxRetries, timeoutMs: cfg.llm.timeoutMs });
  } else {
    throw new LlmError(`Unknown TEAMVOICE_LLM_PROVIDER "${cfg.llm.provider}".`, "not_configured");
  }
  return new BudgetedProvider(inner, cfg.llm.dailyBudget, cfg.schedule.timezone);
}

/** Parses a JSON object out of a model reply, tolerating ```json fences. */
export function parseJsonReply<T>(text: string): T {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) throw new LlmError("Model reply did not contain a JSON object.", "bad_response");
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as T;
  } catch {
    throw new LlmError("Model reply was not valid JSON.", "bad_response");
  }
}
