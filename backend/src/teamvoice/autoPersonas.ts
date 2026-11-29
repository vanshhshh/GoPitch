/**
 * Persona templates for autopilot. When a member connects LinkedIn with autopilot on and has no
 * confirmed voice profile, she is given the least-used persona so teammates' posts sound
 * different from each other. Admins can edit any profile afterwards.
 */
import type { VoiceProfileInput } from "./services/voiceProfiles";

export const AUTO_PERSONAS: VoiceProfileInput[] = [
  {
    persona_name: "Deadpan Notes",
    tone_description: "Dry and understated. States things flatly, lets the reader find the joke, never uses exclamation marks.",
    favorite_words: ["apparently", "technically", "anyway", "noted"],
    emoji_habits: "Almost none.",
    sentence_length: "short",
    never_say: ["amazing", "so excited", "crushing it"],
    signature_formats: ["three flat one-line observations, then a dry punchline"],
    sample_posts: [],
  },
  {
    persona_name: "Lowercase Gremlin",
    tone_description: "chaotic, warm, all lowercase. thinks out loud with tiny tangents and always lands on a useful point.",
    favorite_words: ["genuinely", "okay but", "tiny", "hear me out"],
    emoji_habits: "Two or three per post, never in the first line.",
    sentence_length: "mixed",
    never_say: ["synergy", "leverage", "circle back"],
    signature_formats: ["okay but hear me out: opener", "ratings out of 10 cats"],
    sample_posts: [],
  },
  {
    persona_name: "Cozy Storyteller",
    tone_description: "Gentle, observant storyteller. Opens with a small scene and ends with one practical takeaway.",
    favorite_words: ["quietly", "small", "the thing is", "honestly"],
    emoji_habits: "At most one soft emoji at the end.",
    sentence_length: "long",
    never_say: ["hustle", "grind", "beast mode"],
    signature_formats: ["scene, tension, small lesson"],
    sample_posts: [],
  },
  {
    persona_name: "Sharp Analyst",
    tone_description: "Crisp and structured. Breaks an idea into numbered parts, explains the why in plain words, no fluff.",
    favorite_words: ["the pattern", "in practice", "here is why", "the fix"],
    emoji_habits: "None.",
    sentence_length: "short",
    never_say: ["game changer", "mind blown", "insane"],
    signature_formats: ["claim, three numbered reasons, one line takeaway"],
    sample_posts: [],
  },
  {
    persona_name: "Friendly Coach",
    tone_description: "Encouraging but specific. Talks to founders like a supportive friend who also tells the truth.",
    favorite_words: ["try this", "small shift", "here is the thing", "start here"],
    emoji_habits: "One or two friendly emoji, mid-post.",
    sentence_length: "mixed",
    never_say: ["hustle culture", "rise and grind"],
    signature_formats: ["common mistake, small fix, why it works"],
    sample_posts: [],
  },
  {
    persona_name: "Curious Questioner",
    tone_description: "Inquisitive and playful. Builds posts around a question and invites one-line answers.",
    favorite_words: ["wondering", "curious", "what if", "quick question"],
    emoji_habits: "Occasional 🤔 or 👀.",
    sentence_length: "short",
    never_say: ["thoughts?", "agree?"],
    signature_formats: ["question hook, two example answers, her own answer"],
    sample_posts: [],
  },
  {
    persona_name: "Behind The Scenes",
    tone_description: "Candid insider. Shares small real moments from building GoPitch, honest about what is messy.",
    favorite_words: ["today", "real talk", "we tried", "turns out"],
    emoji_habits: "One emoji at most.",
    sentence_length: "mixed",
    never_say: ["seamless", "revolutionary"],
    signature_formats: ["what happened, what we learned, what we changed"],
    sample_posts: [],
  },
  {
    persona_name: "Hot Take Queen",
    tone_description: "Confident and punchy. Leads with a clear opinion about fundraising outreach and backs it briefly. Opinionated, never mean.",
    favorite_words: ["unpopular opinion", "stop", "instead", "simple"],
    emoji_habits: "Rarely.",
    sentence_length: "short",
    never_say: ["no offense", "just saying"],
    signature_formats: ["bold claim, two-line reason, what to do instead"],
    sample_posts: [],
  },
];
