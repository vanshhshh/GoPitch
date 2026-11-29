/**
 * Style and claim rules applied to every piece of generated copy (posts, first comments,
 * suggested comments, profile kits).
 *
 * HARD RULES: no em dashes, no generic motivational closings, no "thrilled to announce"
 * tone, links only in the first comment, and no claim, metric, customer or testimonial
 * that is not in the admin-maintained fact bank.
 */
import { normalizeText } from "../similarity";
import { FIRST_COMMENT_MAX_CHARS, HOOK_MAX_CHARS, MAX_HASHTAGS, POST_MAX_CHARS, POST_MIN_CHARS } from "../constants";

export interface Violation {
  code:
    | "em_dash"
    | "banned_phrase"
    | "never_say"
    | "unbacked_number"
    | "unbacked_quote"
    | "unknown_fact"
    | "placeholder_fact"
    | "link_in_body"
    | "too_short"
    | "too_long"
    | "weak_hook"
    | "too_many_hashtags"
    | "first_comment_missing_link"
    | "first_comment_too_long"
    | "too_similar";
  message: string;
}

/** Em dash, plus the spaced en dash / double hyphen people use as an em dash. */
const DASH_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /—/, label: "em dash (—)" },
  { re: /\s–\s/, label: "spaced en dash used as an em dash" },
  { re: /\s--\s|\w--\w/, label: "double hyphen used as an em dash" },
];

export const BANNED_PHRASES = [
  "thrilled to announce",
  "excited to announce",
  "excited to share",
  "thrilled to share",
  "proud to announce",
  "humbled to",
  "i'm humbled",
  "game changer",
  "game-changer",
  "let that sink in",
  "agree?",
  "thoughts?",
  "dream big",
  "never give up",
  "keep hustling",
  "hustle harder",
  "the journey continues",
  "onwards and upwards",
  "sky is the limit",
  "believe in yourself",
  "success is a journey",
  "rise and grind",
  "stay tuned",
  "guaranteed",
  "revolutionize",
  "revolutionary",
  "disrupt the",
  "in today's fast-paced world",
  "unlock your potential",
  "synergy",
  "#blessed",
  // Company decision: never mention how outreach is delivered (sending via the founder's Gmail).
  "gmail",
];

/** Generic openers that waste the hook. */
const WEAK_OPENERS = [/^hello (linkedin|everyone|all)/i, /^hey (linkedin|everyone|all|folks)/i, /^i('m| am) (so )?(thrilled|excited|happy|proud)/i, /^as (a|an) /i, /^today i want to/i];

export function checkStyle(text: string, neverSay: string[] = []): Violation[] {
  const out: Violation[] = [];
  for (const { re, label } of DASH_PATTERNS) {
    if (re.test(text)) out.push({ code: "em_dash", message: `Contains an ${label}. Use a period, comma or colon instead.` });
  }
  const lower = text.toLowerCase().replace(/[‘’]/g, "'");
  for (const phrase of BANNED_PHRASES) {
    if (lower.includes(phrase)) out.push({ code: "banned_phrase", message: `Contains banned phrase "${phrase}".` });
  }
  const normalized = ` ${normalizeText(text)} `;
  for (const phrase of neverSay) {
    const p = normalizeText(phrase);
    if (p && normalized.includes(` ${p} `)) out.push({ code: "never_say", message: `Uses "${phrase}", which is on her never-say list.` });
  }
  return out;
}

const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+|\b[a-z0-9-]+\.(com|in|io|co|ai|app|org|net)(\/\S*)?\b/i;

export function checkStructure(body: string, firstComment: string, gopitchLink: string): Violation[] {
  const out: Violation[] = [];
  const trimmed = body.trim();
  if (trimmed.length < POST_MIN_CHARS) out.push({ code: "too_short", message: `Post is ${trimmed.length} characters; minimum is ${POST_MIN_CHARS}.` });
  if (trimmed.length > POST_MAX_CHARS) out.push({ code: "too_long", message: `Post is ${trimmed.length} characters; maximum is ${POST_MAX_CHARS}.` });
  if (URL_RE.test(body)) out.push({ code: "link_in_body", message: "Links belong in the first comment, not the post body." });

  // The hook is the first line: short, and followed by a line break before LinkedIn's
  // "...see more" cut-off so it stands on its own instead of being buried in a paragraph.
  const lines = trimmed.split(/\n/).map((l) => l.trim()).filter(Boolean);
  const firstBreak = trimmed.indexOf("\n");
  if (!lines[0] || lines[0].length > 150 || firstBreak === -1 || firstBreak > HOOK_MAX_CHARS) {
    out.push({ code: "weak_hook", message: `Open with a hook line under 150 characters, then a line break within the first ${HOOK_MAX_CHARS} characters.` });
  } else if (WEAK_OPENERS.some((re) => re.test(lines[0]!))) {
    out.push({ code: "weak_hook", message: "The first line is a generic opener. Lead with the specific, interesting bit." });
  }

  const hashtags = body.match(/(^|\s)#[\p{L}\p{N}_]+/gu) ?? [];
  if (hashtags.length > MAX_HASHTAGS) out.push({ code: "too_many_hashtags", message: `Use at most ${MAX_HASHTAGS} hashtags.` });

  const linkHost = hostOf(gopitchLink);
  if (!firstComment.toLowerCase().includes(linkHost)) {
    out.push({ code: "first_comment_missing_link", message: `The first comment must contain the GoPitch link (${gopitchLink}).` });
  }
  if (firstComment.length > FIRST_COMMENT_MAX_CHARS) {
    out.push({ code: "first_comment_too_long", message: `First comment must be under ${FIRST_COMMENT_MAX_CHARS} characters.` });
  }
  return out;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase().replace(/^www\./, "");
  } catch {
    return url.toLowerCase();
  }
}

// ---------- fact-bank claim validator ----------

/**
 * Numbers that carry a claim: anything with a unit/currency/percent/multiplier, and any
 * bare number above 10. Small bare integers ("3 things", "7/10 cats") are framing, not
 * claims, and are allowed.
 */
const NUMBER_RE = /(?:[₹$€£]\s?)?\d[\d,]*(?:\.\d+)?\s?(?:%|x\b|k\b|m\b|cr\b|crore|lakh|l\b|\+)?/gi;

export function normalizeNumberToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\s,]/g, "")
    .replace(/crore$/, "cr")
    .replace(/lakh$/, "l");
}

function isClaimNumber(raw: string, text: string, index: number): boolean {
  const token = normalizeNumberToken(raw);
  const digits = Number(token.replace(/[^\d.]/g, ""));
  const hasUnit = /[₹$€£%xkm+]|cr$|l$/.test(token);
  // "7/10", "8 out of 10": ratings are a format device, not a claim.
  const after = text.slice(index + raw.length, index + raw.length + 12).toLowerCase();
  if (/^\s?(\/|out of)\s?10\b/.test(after)) return false;
  const before = text.slice(Math.max(0, index - 1), index);
  if (before === "/" && digits === 10) return false;
  return hasUnit || digits > 10;
}

export function extractClaimNumbers(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(NUMBER_RE)) {
    const raw = match[0].trim();
    if (isClaimNumber(raw, text, match.index ?? 0)) out.push(normalizeNumberToken(raw));
  }
  return out;
}

const QUOTE_RE = /["“]([^"”]{12,})["”]/g;

export function extractQuotes(text: string): string[] {
  return [...text.matchAll(QUOTE_RE)].map((m) => m[1]!.trim()).filter((q) => q.split(/\s+/).length >= 4);
}

export interface FactLike {
  id: string;
  text: string;
  is_placeholder?: boolean;
}

/**
 * Every claim number and every quoted testimonial in the text must appear in one of the
 * facts the generator was given. The model must also declare which facts it used, and
 * those ids must be ones it was offered.
 */
export function checkClaims(text: string, facts: FactLike[], declaredFactIds: string[] = [], allowPlaceholders = false): Violation[] {
  const out: Violation[] = [];
  const offered = new Map(facts.map((f) => [f.id, f]));
  for (const id of declaredFactIds) {
    const fact = offered.get(id);
    if (!fact) out.push({ code: "unknown_fact", message: `Refers to fact ${id}, which is not in the fact bank set provided.` });
    else if (fact.is_placeholder && !allowPlaceholders) {
      out.push({ code: "placeholder_fact", message: "Uses a placeholder fact. Replace it with a real, approved fact first." });
    }
  }

  const factNumbers = new Set(facts.flatMap((f) => extractClaimNumbers(f.text).concat(allNumbers(f.text))));
  for (const n of extractClaimNumbers(text)) {
    if (!factNumbers.has(n) && !factNumbers.has(n.replace(/[^\d.]/g, ""))) {
      out.push({ code: "unbacked_number", message: `The figure "${n}" is not in the fact bank. Remove it or add an approved fact.` });
    }
  }

  const factCorpus = facts.map((f) => normalizeText(f.text)).join(" | ");
  for (const quote of extractQuotes(text)) {
    if (!factCorpus.includes(normalizeText(quote))) {
      out.push({ code: "unbacked_quote", message: `The quote "${quote.slice(0, 60)}" is not in the fact bank. No invented testimonials.` });
    }
  }
  return out;
}

function allNumbers(text: string): string[] {
  return [...text.matchAll(NUMBER_RE)].map((m) => normalizeNumberToken(m[0].trim()));
}
