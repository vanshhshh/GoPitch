/** Prompt text for post generation. Kept separate so the rules are easy to audit. */
import { PostFormat } from "../constants";
import type { VoiceProfile } from "./voiceProfiles";

export const HOUSE_RULES = `House rules (breaking any of them means the draft is thrown away):
- Write as her, first person, about her real work at GoPitch. Her real role is given below. Never claim a different role, seniority or achievement.
- Facts: you may only state facts from the FACT BANK list below. Do not invent numbers, percentages, money amounts, customer names, results, quotes or testimonials. If a number is not in a fact, do not use a number.
- No em dashes (the long dash). No spaced en dashes or double hyphens either. Use periods, commas or colons.
- No "thrilled to announce", "excited to share", "humbled", "game changer", "let that sink in", "agree?", "thoughts?" or any other stock LinkedIn phrase.
- No generic motivational closing ("keep pushing", "dream big", "the journey continues"). End on something specific.
- No links, URLs or domain names in the post. The GoPitch link goes only in first_comment.
- The first line is the hook: specific, under 150 characters, followed by a line break.
- 120 to 1200 characters total. At most 2 hashtags, or none.
- Do not ask people to like, comment, share or tag anyone.`;

const FORMAT_GUIDES: Record<PostFormat, string> = {
  cold_email_autopsy: "Cold email autopsy: take a (generic, anonymised, made-up-for-illustration and clearly framed as such) bad fundraising cold email pattern and dissect what goes wrong line by line, then what works. Never present an invented email as a real person's email.",
  rating: "Rated out of 10 (cats, plants, coffee, whatever fits her voice): rate a fundraising habit or outreach practice with a playful scale and a short reason per point.",
  behind_the_scenes: "Behind the scenes: a small, true-to-life moment from working on GoPitch. Use only the facts given; keep invented detail to mood and setting, not events or results.",
  hot_take: "Hot take: one clear opinion about founder outreach or fundraising, argued in a few short lines. Opinionated, not mean.",
  poll: "One-line-answer question: a question founders can answer in one line, with 2 to 4 example options in the post. It is a text post, not a LinkedIn poll.",
  story: "Story: a short narrative built only from the story/customer facts given, with a specific turning point and a concrete takeaway.",
  before_after: "Before / after: contrast how founders did something before and after a better approach (or GoPitch feature), using only the given facts for any result.",
};

export interface PromptFact {
  id: string;
  category: string;
  text: string;
}

export function generationPrompt(opts: {
  memberName: string;
  roleTitle: string;
  profile: VoiceProfile;
  format: PostFormat;
  topic: { theme: string; angle: string };
  facts: PromptFact[];
  gopitchLink: string;
  recentHooks: string[];
  previousViolations: string[];
  humanHint?: string;
}): { system: string; prompt: string } {
  const p = opts.profile;
  const system = `You ghost-write LinkedIn posts for one specific person, in her own voice, for her own account. ${HOUSE_RULES}
Reply with a JSON object: {"body": string, "first_comment": string, "fact_ids_used": string[], "image_title": string}.
first_comment: one or two short sentences in her voice plus the link ${opts.gopitchLink}. image_title: at most 8 words summarising the hook, no numbers unless from a fact.`;

  const prompt = [
    `WHO: ${opts.memberName}, ${opts.roleTitle} at GoPitch (a fundraising platform for founders).`,
    `VOICE: persona "${p.persona_name}". ${p.tone_description}`,
    `Sentence length: ${p.sentence_length}. Emoji habits: ${p.emoji_habits || "sparing"}.`,
    p.favorite_words.length ? `Words she likes: ${p.favorite_words.join(", ")}.` : "",
    p.never_say.length ? `She would never say: ${p.never_say.join(", ")}.` : "",
    p.signature_formats.length ? `Structures she uses: ${p.signature_formats.join("; ")}.` : "",
    p.sample_posts.length ? `Her real posts, for voice only (do not copy sentences):\n${p.sample_posts.slice(0, 3).map((s) => `> ${s.replace(/\n/g, "\n> ")}`).join("\n\n")}` : "",
    `FORMAT: ${FORMAT_GUIDES[opts.format]}`,
    `TOPIC: ${opts.topic.theme}. Angle: ${opts.topic.angle}.`,
    `FACT BANK (the only facts you may state; cite the ids you use in fact_ids_used):\n${opts.facts.length ? opts.facts.map((f) => `[${f.id}] (${f.category}) ${f.text}`).join("\n") : "(none today: make no factual claims about results, customers or numbers)"}`,
    opts.recentHooks.length ? `Teammates and she recently opened with these hooks. Do not resemble them:\n${opts.recentHooks.map((h) => `- ${h}`).join("\n")}` : "",
    opts.humanHint ? `Her note for this version: ${opts.humanHint}` : "",
    opts.previousViolations.length ? `Your previous draft was rejected for:\n${opts.previousViolations.map((v) => `- ${v}`).join("\n")}\nFix every one of these.` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { system, prompt };
}

export const FORMAT_FACT_CATEGORIES: Record<PostFormat, string[]> = {
  cold_email_autopsy: ["lesson", "story", "stat"],
  rating: ["lesson", "product_update"],
  behind_the_scenes: ["story", "product_update"],
  hot_take: ["lesson", "stat"],
  poll: ["lesson"],
  story: ["story", "customer_win"],
  before_after: ["customer_win", "product_update", "stat"],
};
