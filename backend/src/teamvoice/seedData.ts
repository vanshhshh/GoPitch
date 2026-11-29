/**
 * Starter data for Team Voice. Members are fake (example.com). Every fact is marked
 * is_placeholder and prefixed [PLACEHOLDER]: the generator ignores placeholder facts in
 * production, so an admin must replace them with real, approved facts before go-live.
 */
import type { FactCategory, PostFormat } from "./constants";
import type { VoiceProfileInput } from "./services/voiceProfiles";

export interface SeedMember {
  name: string;
  email: string;
  role_title: string;
  profile: VoiceProfileInput;
}

export const SEED_MEMBERS: SeedMember[] = [
  {
    name: "Demo Deadpan",
    email: "deadpan.demo@example.com",
    role_title: "Growth Associate",
    profile: {
      persona_name: "Dry Wit Diary",
      tone_description: "Deadpan and understated. States absurd things flatly and lets the reader find the joke. Never uses exclamation marks.",
      favorite_words: ["apparently", "technically", "anyway", "noted"],
      emoji_habits: "Almost none. One 🫠 per month, maximum.",
      sentence_length: "short",
      never_say: ["amazing", "so excited", "crushing it"],
      signature_formats: ["three flat one-line observations, then a dry punchline", "a list where the last item undercuts the rest"],
      sample_posts: [],
    },
  },
  {
    name: "Demo Chaotic",
    email: "chaotic.demo@example.com",
    role_title: "Community and Content Lead",
    profile: {
      persona_name: "lowercase gremlin",
      tone_description: "chaotic, warm, all lowercase. thinks out loud, goes on tiny tangents and always lands back on a useful point.",
      favorite_words: ["genuinely", "okay but", "unhinged", "tiny"],
      emoji_habits: "Two or three per post, mostly 🐈 ✨ 🫶, never in the first line.",
      sentence_length: "mixed",
      never_say: ["synergy", "leverage", "circle back"],
      signature_formats: ["okay but hear me out: opener", "ratings out of 10 cats"],
      sample_posts: [],
    },
  },
  {
    name: "Demo Cozy",
    email: "cozy.demo@example.com",
    role_title: "Founder Success Manager",
    profile: {
      persona_name: "Cozy Storyteller",
      tone_description: "Gentle, observant storyteller. Opens with a small scene (chai, a late call, a messy notebook) and ends with one practical takeaway.",
      favorite_words: ["quietly", "small", "the thing is", "honestly"],
      emoji_habits: "One soft emoji at the end at most (☕ or 🌱).",
      sentence_length: "long",
      never_say: ["hustle", "grind", "beast mode"],
      signature_formats: ["scene, tension, small lesson", "a short story followed by one question to the reader"],
      sample_posts: [],
    },
  },
];

export const SEED_FACTS: { category: FactCategory; text: string }[] = [
  { category: "stat", text: "[PLACEHOLDER] Replace with a real usage stat, e.g. how many founders signed up last month." },
  { category: "stat", text: "[PLACEHOLDER] Replace with a real outreach stat, e.g. the median reply rate on GoPitch campaigns." },
  { category: "stat", text: "[PLACEHOLDER] Replace with the real size of the verified investor database." },
  { category: "customer_win", text: "[PLACEHOLDER] Replace with a real customer win the founder agreed to share publicly." },
  { category: "customer_win", text: "[PLACEHOLDER] Replace with a second consented customer story, anonymised if needed." },
  { category: "customer_win", text: "[PLACEHOLDER] Replace with a real example of a founder who got an investor meeting through GoPitch." },
  { category: "product_update", text: "[PLACEHOLDER] Replace with the latest shipped feature and what it does in one sentence." },
  { category: "product_update", text: "[PLACEHOLDER] Replace with how investor matching scores work, in plain words." },
  { category: "product_update", text: "[PLACEHOLDER] Replace with how GoPitch helps founders personalise each investor email." },
  { category: "lesson", text: "[PLACEHOLDER] Replace with a lesson the team learned from reading founder cold emails." },
  { category: "lesson", text: "[PLACEHOLDER] Replace with a lesson about follow-ups that the team has actually seen work." },
  { category: "lesson", text: "[PLACEHOLDER] Replace with a lesson about subject lines from real campaign reviews." },
  { category: "story", text: "[PLACEHOLDER] Replace with a true behind-the-scenes moment from building GoPitch." },
  { category: "story", text: "[PLACEHOLDER] Replace with a true story about a support call that changed the product." },
  { category: "story", text: "[PLACEHOLDER] Replace with a true story about why GoPitch was started." },
];

export const SEED_TOPICS: { theme: string; angle: string; format: PostFormat }[] = [
  { theme: "Cold email openers", angle: "Autopsy of the 'I hope this finds you well' opener and what to write instead", format: "cold_email_autopsy" },
  { theme: "Cold email length", angle: "Autopsy of a very long investor email and the few lines that mattered", format: "cold_email_autopsy" },
  { theme: "Cold email asks", angle: "Autopsy of an email with no clear ask", format: "cold_email_autopsy" },
  { theme: "Cold email subject lines", angle: "Autopsy of vague subject lines versus specific ones", format: "cold_email_autopsy" },
  { theme: "Follow-ups", angle: "Rating follow-up timing habits out of 10 cats", format: "rating" },
  { theme: "Pitch decks", angle: "Rating deck slide habits out of 10 cats", format: "rating" },
  { theme: "Investor research", angle: "Rating ways founders research investors out of 10", format: "rating" },
  { theme: "Inbox hygiene", angle: "Rating how founders track replies, from sticky notes to spreadsheets", format: "rating" },
  { theme: "Building GoPitch", angle: "What a normal Tuesday looks like on the growth team", format: "behind_the_scenes" },
  { theme: "Reading founder emails", angle: "What we notice after reading a lot of founder outreach", format: "behind_the_scenes" },
  { theme: "Product decisions", angle: "A small product decision and why we made it", format: "behind_the_scenes" },
  { theme: "Warm intros", angle: "Warm intros are overrated for first-time founders: an opinion", format: "hot_take" },
  { theme: "Personalisation", angle: "Personalisation is not the investor's first name", format: "hot_take" },
  { theme: "Fundraising timelines", angle: "Starting outreach the week you need money is too late", format: "hot_take" },
  { theme: "Founder habits", angle: "One-line-answer question: what is the first thing you check in a reply?", format: "poll" },
  { theme: "Investor meetings", angle: "One-line-answer question: worst question an investor asked you", format: "poll" },
  { theme: "Outreach tools", angle: "One-line-answer question: spreadsheet or CRM for investor tracking?", format: "poll" },
  { theme: "A founder's first round", angle: "A story about a founder who rewrote their email after zero replies", format: "story" },
  { theme: "Rejections", angle: "A story about turning a polite no into a useful conversation", format: "story" },
  { theme: "Before and after", angle: "An investor email before and after cutting it to five lines", format: "before_after" },
];
