"use client";

import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { TagInput } from "@/components/ui";
import { useTeam } from "../_lib/shell";
import { TV, VoiceProfile } from "../_lib/tv";

const EMPTY: VoiceProfile = {
  persona_name: "",
  tone_description: "",
  favorite_words: [],
  emoji_habits: "",
  sentence_length: "mixed",
  never_say: [],
  signature_formats: [],
  sample_posts: [],
};

const QUESTIONS = [
  ["how_friends_describe_you", "How would your friends describe the way you talk?"],
  ["words_you_overuse", "Words or phrases you overuse (lovingly)"],
  ["emoji_use", "Your emoji habits"],
  ["topics_you_love", "Work topics you could talk about forever"],
  ["things_you_would_never_post", "Things you would never post"],
] as const;

export default function VoicePage() {
  const { me, refresh } = useTeam();
  const [profile, setProfile] = useState<VoiceProfile>({ ...EMPTY, ...(me.voiceProfile ?? {}) });
  const [samples, setSamples] = useState<string[]>(["", "", ""]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<"samples" | "questionnaire">("samples");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  if (!me.member) return <main className="max-w-page mx-auto px-4 sm:px-8 py-10 text-sm text-ink-soft">You are not set up as a member yet.</main>;

  const draft = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const payload = mode === "samples" ? { samples: samples.map((s) => s.trim()).filter(Boolean) } : { samples: [], questionnaire: answers };
      const { draft } = await api.post<{ draft: VoiceProfile }>(`${TV}/voice-profile/draft`, payload);
      setProfile(draft);
      setMessage({ tone: "ok", text: "Here is a draft of your voice. Read it, fix anything that is not you, then confirm." });
    } catch (err) {
      setMessage({ tone: "error", text: errorMessage(err, "Could not draft a profile.") });
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await api.put(`${TV}/voice-profile`, { ...profile, confirmed: true });
      await refresh();
      setMessage({ tone: "ok", text: "Saved and confirmed. Drafts will now be written in this voice." });
    } catch (err) {
      setMessage({ tone: "error", text: errorMessage(err, "Could not save.") });
    } finally {
      setBusy(false);
    }
  };

  const field = (key: keyof VoiceProfile) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setProfile({ ...profile, [key]: e.target.value });

  return (
    <main className="max-w-form mx-auto px-4 sm:px-8 py-8 space-y-8">
      <header>
        <h1 className="font-display text-3xl text-navy">My voice</h1>
        <p className="text-sm text-ink-soft mt-1">How you write. Drafts imitate this, and you approve every one. {me.voiceProfile?.confirmed ? "Confirmed ✓" : "Not confirmed yet."}</p>
      </header>

      <section className="card p-5 space-y-4">
        <h2 className="font-display text-lg">Quick start</h2>
        <div className="flex gap-2 text-sm">
          <button className={mode === "samples" ? "btn-primary" : "btn-secondary"} onClick={() => setMode("samples")}>
            Paste 3-5 posts
          </button>
          <button className={mode === "questionnaire" ? "btn-primary" : "btn-secondary"} onClick={() => setMode("questionnaire")}>
            Answer 5 questions
          </button>
        </div>
        {mode === "samples" ? (
          <div className="space-y-2">
            {samples.map((s, i) => (
              <textarea key={i} aria-label={`Sample post ${i + 1}`} className="input-field min-h-[90px]" placeholder={`Something you wrote (post ${i + 1})`} value={s} onChange={(e) => setSamples(samples.map((x, j) => (j === i ? e.target.value : x)))} />
            ))}
            {samples.length < 5 && (
              <button className="btn-ghost text-xs" onClick={() => setSamples([...samples, ""])}>
                + another sample
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {QUESTIONS.map(([key, q]) => (
              <label key={key} className="block text-sm">
                <span className="text-navy font-medium">{q}</span>
                <input className="input-field mt-1" value={answers[key] ?? ""} onChange={(e) => setAnswers({ ...answers, [key]: e.target.value })} />
              </label>
            ))}
          </div>
        )}
        <button className="btn-secondary" disabled={busy} onClick={draft}>
          {busy ? "Thinking…" : "Draft my voice profile"}
        </button>
      </section>

      <section className="card p-5 space-y-4">
        <h2 className="font-display text-lg">Profile</h2>
        <label className="block text-sm">
          <span className="text-navy font-medium">Persona name</span>
          <input className="input-field mt-1" value={profile.persona_name} onChange={field("persona_name")} />
        </label>
        <label className="block text-sm">
          <span className="text-navy font-medium">Tone</span>
          <textarea className="input-field mt-1 min-h-[90px]" value={profile.tone_description} onChange={field("tone_description")} />
        </label>
        <label className="block text-sm">
          <span className="text-navy font-medium">Sentence length</span>
          <select className="input-field mt-1" value={profile.sentence_length} onChange={field("sentence_length")}>
            <option value="short">Short</option>
            <option value="mixed">Mixed</option>
            <option value="long">Long</option>
          </select>
        </label>
        <label className="block text-sm">
          <span className="text-navy font-medium">Emoji habits</span>
          <input className="input-field mt-1" value={profile.emoji_habits} onChange={field("emoji_habits")} />
        </label>
        <div className="text-sm">
          <span className="text-navy font-medium">Favorite words</span>
          <TagInput value={profile.favorite_words} onChange={(v) => setProfile({ ...profile, favorite_words: v })} max={30} />
        </div>
        <div className="text-sm">
          <span className="text-navy font-medium">Never say</span>
          <TagInput value={profile.never_say} onChange={(v) => setProfile({ ...profile, never_say: v })} max={50} />
        </div>
        <div className="text-sm">
          <span className="text-navy font-medium">Signature formats</span>
          <TagInput value={profile.signature_formats} onChange={(v) => setProfile({ ...profile, signature_formats: v })} max={15} />
        </div>
        {message && <p className={`text-sm ${message.tone === "ok" ? "text-verified" : "text-danger"}`} role="status">{message.text}</p>}
        <button className="btn-primary" disabled={busy || !profile.persona_name || !profile.tone_description} onClick={save}>
          Save & confirm
        </button>
      </section>
    </main>
  );
}
