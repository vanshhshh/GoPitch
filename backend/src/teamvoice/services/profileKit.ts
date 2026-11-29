/**
 * Profile kit: headline, About, Featured ideas, banner concept and a truthful GoPitch
 * experience entry, in her voice and distinct from teammates' kits.
 *
 * HARD RULES: LinkedIn does not allow profile edits through the self-serve API, so nothing
 * here edits a profile. Members get copy-paste text plus deep links to the edit forms. The
 * experience entry must state her real role_title; claims must come from the fact bank.
 */
import { pool } from "../../lib/db";
import { tvConfig } from "../config";
import { audit, now } from "../db";
import { getLlm, parseJsonReply } from "../llm";
import { checkClaims, checkStyle, Violation } from "../safety/rules";
import { normalizeText, similarity } from "../similarity";
import { profileKitBlocks } from "../slack/blocks";
import { postMessage } from "../slack/client";
import { getVoiceProfile } from "./voiceProfiles";

export interface KitContent {
  headline: string;
  about: string;
  featured_ideas: string[];
  banner_concept: string;
  experience_entry: string;
}

const KIT_SYSTEM = `You write LinkedIn profile copy for one person, in her voice, about her real job.
Rules: her role at GoPitch is exactly the role given. Never inflate it, never invent past employers, degrees, awards, numbers, customers or quotes. Only use facts from the FACT BANK.
No em dashes, no "passionate about", no "thrilled", no motivational slogans, no buzzword soup.
headline: under 220 characters. about: 600-1600 characters, first person, specific. featured_ideas: 3 ideas for her Featured section (things she could pin), each one line.
banner_concept: a one-paragraph description of a simple banner design (colours, words on it) that matches her persona. experience_entry: 2-4 sentences describing what she actually does as her role at GoPitch, starting with the role title.
Reply with JSON: {"headline": string, "about": string, "featured_ideas": string[], "banner_concept": string, "experience_entry": string}`;

const DISTINCT_THRESHOLD = 0.35;

export function validateKit(kit: KitContent, opts: { roleTitle: string; facts: { id: string; text: string }[]; neverSay: string[]; teammateKits: KitContent[] }): Violation[] {
  const all = [kit.headline, kit.about, kit.banner_concept, kit.experience_entry, ...kit.featured_ideas].join("\n");
  const violations: Violation[] = [...checkStyle(all, opts.neverSay), ...checkClaims(all, opts.facts)];
  if (!normalizeText(kit.experience_entry).includes(normalizeText(opts.roleTitle))) {
    violations.push({ code: "unknown_fact", message: `The experience entry must state her real role, "${opts.roleTitle}".` });
  }
  if (kit.headline.length > 220) violations.push({ code: "too_long", message: "Headline must be under 220 characters." });
  if (kit.about.length > 2600) violations.push({ code: "too_long", message: "About must be under 2600 characters." });
  for (const other of opts.teammateKits) {
    const score = Math.max(similarity(kit.headline, other.headline), similarity(kit.about, other.about));
    if (score >= DISTINCT_THRESHOLD) {
      violations.push({ code: "too_similar", message: `Too close to a teammate's profile kit (similarity ${score.toFixed(2)}). Make it unmistakably hers.` });
      break;
    }
  }
  return violations;
}

export async function getKit(memberId: string) {
  return (await pool.query("SELECT * FROM tv_profile_kits WHERE member_id = $1", [memberId])).rows[0] ?? null;
}

export class KitError extends Error {
  constructor(message: string, readonly violations: Violation[] = []) {
    super(message);
  }
}

export async function generateKit(memberId: string, actor: string) {
  const cfg = tvConfig();
  const member = (await pool.query("SELECT * FROM tv_members WHERE id = $1", [memberId])).rows[0];
  if (!member) throw new KitError("Member not found.");
  const profile = await getVoiceProfile(memberId);
  const facts = (
    await pool.query("SELECT id, text FROM tv_fact_bank WHERE active AND (expires_at IS NULL OR expires_at > $1) AND ($2 OR NOT is_placeholder) LIMIT 10", [
      now(),
      cfg.generation.allowPlaceholderFacts,
    ])
  ).rows;
  const teammateKits = (await pool.query("SELECT * FROM tv_profile_kits WHERE member_id <> $1", [memberId])).rows as KitContent[];

  let previous: string[] = [];
  let kit: KitContent | null = null;
  let violations: Violation[] = [];
  for (let attempt = 0; attempt <= cfg.generation.maxRegenerations; attempt++) {
    const reply = await getLlm().generate({
      system: KIT_SYSTEM,
      prompt: [
        `WHO: ${member.name}. Real role: ${member.role_title} at GoPitch (a fundraising platform that helps founders find investors and run personalised outreach).`,
        `VOICE: ${profile?.persona_name ?? ""}. ${profile?.tone_description ?? ""}`,
        profile?.favorite_words.length ? `Words she likes: ${profile.favorite_words.join(", ")}` : "",
        `FACT BANK:\n${facts.map((f) => `[${f.id}] ${f.text}`).join("\n") || "(none: make no claims about results)"}`,
        teammateKits.length ? `Teammates' headlines (yours must feel clearly different):\n${teammateKits.map((k) => `- ${k.headline}`).join("\n")}` : "",
        previous.length ? `Your last attempt was rejected for:\n${previous.map((p) => `- ${p}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
      json: true,
      temperature: 0.8,
    });
    const raw = parseJsonReply<Partial<KitContent>>(reply);
    kit = {
      headline: String(raw.headline ?? "").trim(),
      about: String(raw.about ?? "").trim(),
      featured_ideas: Array.isArray(raw.featured_ideas) ? raw.featured_ideas.map((f) => String(f).trim()).filter(Boolean).slice(0, 5) : [],
      banner_concept: String(raw.banner_concept ?? "").trim(),
      experience_entry: String(raw.experience_entry ?? "").trim(),
    };
    violations = validateKit(kit, { roleTitle: member.role_title, facts, neverSay: profile?.never_say ?? [], teammateKits });
    if (violations.length === 0) break;
    previous = violations.map((v) => v.message);
  }
  if (!kit || violations.length) throw new KitError("Could not produce a kit that passes the rules. Try again or edit the voice profile.", violations);

  const row = (
    await pool.query(
      `INSERT INTO tv_profile_kits (member_id, headline, about, featured_ideas, banner_concept, experience_entry, version, status, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, 'draft', $7)
       ON CONFLICT (member_id) DO UPDATE SET headline = EXCLUDED.headline, about = EXCLUDED.about, featured_ideas = EXCLUDED.featured_ideas,
         banner_concept = EXCLUDED.banner_concept, experience_entry = EXCLUDED.experience_entry, version = tv_profile_kits.version + 1,
         status = 'draft', completed_at = NULL, updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [memberId, kit.headline, kit.about, kit.featured_ideas, kit.banner_concept, kit.experience_entry, now()]
    )
  ).rows[0];
  await audit(actor, "profile_kit_generated", "profile_kit", memberId, { version: row.version });
  if (member.slack_user_id) {
    const sent = await postMessage(member.slack_user_id, "Your LinkedIn profile kit is ready", profileKitBlocks(row, cfg.dashboardUrl));
    if (sent) await pool.query("UPDATE tv_profile_kits SET status = 'sent' WHERE member_id = $1 AND status = 'draft'", [memberId]);
  }
  return getKit(memberId);
}

export async function markKitCompleted(memberId: string, actor: string) {
  const row = (await pool.query("UPDATE tv_profile_kits SET status = 'completed', completed_at = $2 WHERE member_id = $1 RETURNING *", [memberId, now()])).rows[0];
  if (row) await audit(actor, "profile_kit_completed", "profile_kit", memberId);
  return row ?? null;
}

export interface AuditResult {
  score: number;
  gaps: string[];
  strengths: string[];
}

/**
 * Scores pasted profile text against her kit. Deterministic (no LLM), so it costs nothing
 * and gives the same answer every time.
 */
export function auditProfileText(pasted: string, kit: KitContent | null, roleTitle: string): AuditResult {
  const text = normalizeText(pasted);
  const gaps: string[] = [];
  const strengths: string[] = [];
  let score = 0;

  const check = (ok: boolean, points: number, good: string, gap: string) => {
    if (ok) {
      score += points;
      strengths.push(good);
    } else gaps.push(gap);
  };
  check(text.includes("gopitch"), 20, "Mentions GoPitch.", "GoPitch is not mentioned anywhere. Add it to your headline or experience.");
  check(text.includes(normalizeText(roleTitle)), 20, `States your role (${roleTitle}).`, `Your role "${roleTitle}" is missing. Add the GoPitch experience entry.`);
  check(pasted.length >= 600, 10, "About section has real substance.", "The profile looks thin. Paste your full About section or expand it with the kit's About.");
  check(!/—/.test(pasted), 5, "No em dashes.", "Contains em dashes. Swap them for periods or commas.");
  const stylePenalties = checkStyle(pasted).filter((v) => v.code === "banned_phrase");
  check(stylePenalties.length === 0, 5, "No stock phrases.", `Stock phrases found: ${stylePenalties.map((v) => v.message.replace(/^Contains banned phrase /, "")).join(", ")}.`);

  if (kit) {
    const headlineScore = similarity(pasted, kit.headline) > 0.05 || text.includes(normalizeText(kit.headline).slice(0, 40));
    check(headlineScore, 15, "Headline matches the kit.", "Your headline does not match the kit yet.");
    const aboutOverlap = similarity(pasted, kit.about);
    check(aboutOverlap >= 0.15, 15, "About section follows the kit.", "Your About section is far from the kit. Paste the kit's About and adjust.");
    const expOk = text.includes(normalizeText(kit.experience_entry).slice(0, 50));
    check(expOk, 10, "GoPitch experience entry is in place.", "The GoPitch experience entry from the kit is not there yet.");
  } else {
    gaps.push("No profile kit yet. Generate one to get a full score.");
  }
  return { score: Math.min(100, score), gaps, strengths };
}

/** Members whose kit is older than 90 days (or never completed) get a refresh nudge. */
export async function sendQuarterlyKitReminders(): Promise<number> {
  const cutoff = new Date(now().getTime() - 90 * 86_400_000);
  const rows = (
    await pool.query(
      `SELECT m.id, m.slack_user_id FROM tv_members m LEFT JOIN tv_profile_kits k ON k.member_id = m.id
        WHERE m.active AND m.slack_user_id IS NOT NULL AND (k.member_id IS NULL OR k.updated_at < $1)`,
      [cutoff]
    )
  ).rows;
  let sent = 0;
  for (const r of rows) {
    const text = "Quarterly profile refresh: your LinkedIn profile kit is due for a fresh pass. Regenerate it from the dashboard and run the profile audit.";
    if (await postMessage(r.slack_user_id, text, [{ type: "section", text: { type: "mrkdwn", text } }])) sent++;
  }
  return sent;
}
