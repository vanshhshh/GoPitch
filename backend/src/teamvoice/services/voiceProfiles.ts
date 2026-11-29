/** Voice profiles: how each member writes. Drafted from samples or a questionnaire, confirmed by her. */
import { z } from "zod";
import { pool } from "../../lib/db";
import { audit, now } from "../db";
import { getLlm, parseJsonReply } from "../llm";

export const voiceProfileSchema = z.object({
  persona_name: z.string().trim().max(80),
  tone_description: z.string().trim().max(1000),
  favorite_words: z.array(z.string().trim().min(1).max(40)).max(30),
  emoji_habits: z.string().trim().max(300),
  sentence_length: z.enum(["short", "mixed", "long"]),
  never_say: z.array(z.string().trim().min(1).max(80)).max(50),
  signature_formats: z.array(z.string().trim().min(1).max(120)).max(15),
  sample_posts: z.array(z.string().trim().min(1).max(3000)).max(8),
});
export type VoiceProfileInput = z.infer<typeof voiceProfileSchema>;
export type VoiceProfile = VoiceProfileInput & { member_id: string; confirmed: boolean; updated_at: Date };

export async function getVoiceProfile(memberId: string): Promise<VoiceProfile | null> {
  return (await pool.query("SELECT * FROM tv_voice_profiles WHERE member_id = $1", [memberId])).rows[0] ?? null;
}

export async function saveVoiceProfile(memberId: string, input: VoiceProfileInput, opts: { confirmed: boolean; actor: string }): Promise<VoiceProfile> {
  const p = voiceProfileSchema.parse(input);
  const row = (
    await pool.query(
      `INSERT INTO tv_voice_profiles (member_id, persona_name, tone_description, favorite_words, emoji_habits, sentence_length, never_say, signature_formats, sample_posts, confirmed, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (member_id) DO UPDATE SET persona_name = EXCLUDED.persona_name, tone_description = EXCLUDED.tone_description,
         favorite_words = EXCLUDED.favorite_words, emoji_habits = EXCLUDED.emoji_habits, sentence_length = EXCLUDED.sentence_length,
         never_say = EXCLUDED.never_say, signature_formats = EXCLUDED.signature_formats, sample_posts = EXCLUDED.sample_posts,
         confirmed = EXCLUDED.confirmed, updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [memberId, p.persona_name, p.tone_description, p.favorite_words, p.emoji_habits, p.sentence_length, p.never_say, p.signature_formats, p.sample_posts, opts.confirmed, now()]
    )
  ).rows[0];
  await audit(opts.actor, opts.confirmed ? "voice_profile_confirmed" : "voice_profile_saved", "voice_profile", memberId);
  return row;
}

export const onboardingSchema = z
  .object({
    samples: z.array(z.string().trim().min(40).max(3000)).max(5).default([]),
    questionnaire: z
      .object({
        how_friends_describe_you: z.string().trim().max(500).default(""),
        words_you_overuse: z.string().trim().max(300).default(""),
        emoji_use: z.string().trim().max(200).default(""),
        topics_you_love: z.string().trim().max(500).default(""),
        things_you_would_never_post: z.string().trim().max(500).default(""),
      })
      .optional(),
  })
  .refine((v) => v.samples.length >= 3 || !!v.questionnaire, { message: "Give 3 to 5 sample posts or fill in the questionnaire." });
export type OnboardingInput = z.infer<typeof onboardingSchema>;

const ONBOARDING_SYSTEM = `You analyse how a person writes and describe her voice so a writing assistant can imitate it.
Describe only what the material shows. Do not invent biography, achievements or employers.
Reply with a JSON object with exactly these keys:
persona_name (2-4 word nickname for the voice), tone_description (2-4 sentences), favorite_words (array of words or short phrases she uses),
emoji_habits (one sentence), sentence_length ("short" | "mixed" | "long"), never_say (array of phrases that would sound wrong from her),
signature_formats (array of recurring structures she uses, e.g. "numbered list of 3", "one-line punchline at the end").
Never use em dashes in your output.`;

/** Drafts a profile for the member to review. Not saved as confirmed; she confirms it. */
export async function draftVoiceProfile(input: OnboardingInput): Promise<VoiceProfileInput> {
  const parsed = onboardingSchema.parse(input);
  const material = [
    parsed.samples.length ? `Sample posts:\n${parsed.samples.map((s, i) => `--- sample ${i + 1} ---\n${s}`).join("\n")}` : "",
    parsed.questionnaire ? `Questionnaire answers:\n${Object.entries(parsed.questionnaire).map(([k, v]) => `${k.replace(/_/g, " ")}: ${v}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const reply = await getLlm().generate({ system: ONBOARDING_SYSTEM, prompt: material, json: true, temperature: 0.4 });
  const raw = parseJsonReply<Partial<VoiceProfileInput>>(reply);
  // The profile must respect the house style it is used to enforce: no em dashes.
  const clean = (s: unknown) =>
    String(s ?? "")
      .replace(/\s*—\s*|\s–\s|\s--\s/g, ", ")
      .trim();
  const arr = (a: unknown, max: number) => (Array.isArray(a) ? a.map(clean).filter(Boolean).slice(0, max) : []);
  const draft: VoiceProfileInput = {
    persona_name: clean(raw.persona_name).slice(0, 80),
    tone_description: clean(raw.tone_description).slice(0, 1000),
    favorite_words: arr(raw.favorite_words, 30).map((w) => w.slice(0, 40)),
    emoji_habits: clean(raw.emoji_habits).slice(0, 300),
    sentence_length: (["short", "mixed", "long"] as const).find((v) => v === raw.sentence_length) ?? "mixed",
    never_say: arr(raw.never_say, 50).map((w) => w.slice(0, 80)),
    signature_formats: arr(raw.signature_formats, 15).map((w) => w.slice(0, 120)),
    sample_posts: parsed.samples,
  };
  return draft;
}
