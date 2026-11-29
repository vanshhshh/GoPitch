"use client";

import { useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { useTeam } from "../_lib/shell";
import { CopyButton, ViolationList } from "../_lib/ui";
import { TV, Violation, violationsOf } from "../_lib/tv";

interface Kit {
  headline: string;
  about: string;
  featured_ideas: string[];
  banner_concept: string;
  experience_entry: string;
  version: number;
  status: string;
  completed_at: string | null;
}

interface Audit {
  score: number;
  gaps: string[];
  strengths: string[];
}

// LinkedIn does not allow profile edits through its self-serve API: copy, open, paste.
const LINKS = {
  headline: "https://www.linkedin.com/in/me/edit/forms/intro/new/",
  about: "https://www.linkedin.com/in/me/edit/forms/summary/new/",
  experience: "https://www.linkedin.com/in/me/edit/forms/position/new/",
  profile: "https://www.linkedin.com/in/me/",
};

export default function KitPage() {
  const { me } = useTeam();
  const [kit, setKit] = useState<Kit | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [violations, setViolations] = useState<Violation[]>([]);
  const [pasted, setPasted] = useState("");
  const [audit, setAudit] = useState<Audit | null>(null);

  useEffect(() => {
    if (me.member) api.get<{ kit: Kit | null }>(`${TV}/kit`).then((r) => setKit(r.kit));
  }, [me.member]);

  if (!me.member) return <main className="max-w-page mx-auto px-4 sm:px-8 py-10 text-sm text-ink-soft">You are not set up as a member yet.</main>;

  const generate = async () => {
    setBusy(true);
    setError(null);
    setViolations([]);
    try {
      setKit((await api.post<{ kit: Kit }>(`${TV}/kit/generate`)).kit);
    } catch (err) {
      setError(errorMessage(err, "Could not generate a kit."));
      setViolations(violationsOf(err));
    } finally {
      setBusy(false);
    }
  };

  const item = (title: string, text: string, link: string) => (
    <div className="card p-4 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium text-navy">☐ {title}</h3>
        <div className="flex gap-2">
          <CopyButton text={text} />
          <a className="btn-secondary !py-1 !px-2.5 text-xs" href={link} target="_blank" rel="noreferrer">
            Open on LinkedIn
          </a>
        </div>
      </div>
      <p className="text-sm whitespace-pre-wrap">{text}</p>
    </div>
  );

  return (
    <main className="max-w-form mx-auto px-4 sm:px-8 py-8 space-y-6">
      <header>
        <h1 className="font-display text-3xl text-navy">Profile kit</h1>
        <p className="text-sm text-ink-soft mt-1">Copy-paste text for your LinkedIn profile, in your voice and true to your role ({me.member.role_title}). Nothing is changed on LinkedIn for you.</p>
      </header>
      <div className="flex gap-2">
        <button className="btn-primary" disabled={busy} onClick={generate}>
          {busy ? "Writing…" : kit ? "Regenerate kit" : "Generate my kit"}
        </button>
        {kit && kit.status !== "completed" && (
          <button className="btn-secondary" onClick={() => api.post<{ kit: Kit }>(`${TV}/kit/complete`).then((r) => setKit(r.kit))}>
            I pasted everything
          </button>
        )}
      </div>
      {error && <p className="text-sm text-danger" role="alert">{error}</p>}
      <ViolationList violations={violations} />

      {kit && (
        <section className="space-y-3">
          <p className="text-xs text-ink-soft">Version {kit.version} · {kit.status === "completed" ? "done ✓" : "to do"}</p>
          {item("Headline", kit.headline, LINKS.headline)}
          {item("About", kit.about, LINKS.about)}
          {item("Experience: GoPitch", kit.experience_entry, LINKS.experience)}
          {item("Featured ideas", kit.featured_ideas.map((f) => `• ${f}`).join("\n"), LINKS.profile)}
          {item("Banner concept", kit.banner_concept, LINKS.profile)}
        </section>
      )}

      <section className="card p-5 space-y-3">
        <h2 className="font-display text-lg">Profile audit</h2>
        <p className="text-xs text-ink-soft">Paste your headline, About and GoPitch experience from LinkedIn. It is scored here and not stored.</p>
        <textarea className="input-field min-h-[160px]" value={pasted} onChange={(e) => setPasted(e.target.value)} aria-label="Your current LinkedIn profile text" />
        <button className="btn-secondary" disabled={pasted.length < 20} onClick={() => api.post<{ audit: Audit }>(`${TV}/kit/audit`, { text: pasted }).then((r) => setAudit(r.audit))}>
          Score my profile
        </button>
        {audit && (
          <div className="space-y-2">
            <p className="font-display text-3xl">{audit.score}/100</p>
            {audit.gaps.length > 0 && (
              <ul className="text-sm text-signal space-y-1">
                {audit.gaps.map((g) => (
                  <li key={g}>• {g}</li>
                ))}
              </ul>
            )}
            {audit.strengths.length > 0 && (
              <ul className="text-sm text-verified space-y-1">
                {audit.strengths.map((s) => (
                  <li key={s}>✓ {s}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>
    </main>
  );
}
