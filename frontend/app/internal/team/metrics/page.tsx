"use client";

import { useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { FORMAT_LABELS, TV, formatIst } from "../_lib/tv";

interface RecentPost {
  id: string;
  body: string;
  published_at: string;
  format: string;
}

interface Report {
  periodStart: string;
  periodEnd: string;
  posts: number;
  withMetrics: number;
  byPerson: { name: string; posts: number; avgImpressions: number | null; avgEngagements: number }[];
  byFormat: { format: string; posts: number; avgImpressions: number | null; avgEngagements: number }[];
  topHooks: { hook: string; name: string; engagements: number }[];
  suggestions: string[];
}

const FIELDS = ["impressions", "reactions", "comments", "reposts"] as const;
type Field = (typeof FIELDS)[number];

export default function MetricsPage() {
  const [posts, setPosts] = useState<RecentPost[]>([]);
  const [values, setValues] = useState<Record<string, Partial<Record<Field, string>>>>({});
  const [report, setReport] = useState<Report | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    api.get<{ posts: RecentPost[] }>(`${TV}/metrics/recent`).then((r) => setPosts(r.posts)).catch(() => setPosts([]));
    api.get<{ report: Report }>(`${TV}/analytics/summary`).then((r) => setReport(r.report));
  }, []);

  const save = async (postId: string) => {
    const v = values[postId] ?? {};
    const body = Object.fromEntries(FIELDS.map((f) => [f, v[f] === undefined || v[f] === "" ? null : Number(v[f])]));
    try {
      await api.post(`${TV}/posts/${postId}/metrics`, body);
      setMessage("Saved. Thank you!");
    } catch (err) {
      setMessage(errorMessage(err, "Could not save."));
    }
  };

  return (
    <main className="max-w-page mx-auto px-4 sm:px-8 py-8 space-y-8">
      <header>
        <h1 className="font-display text-3xl text-navy">Numbers</h1>
        <p className="text-sm text-ink-soft mt-1">LinkedIn does not share personal post analytics with our app, so we log them by hand (also in the Friday Slack form). They steer which formats show up more.</p>
      </header>

      <section className="space-y-3">
        <h2 className="font-display text-xl">My last two weeks</h2>
        {posts.length === 0 && <p className="text-sm text-ink-soft">No published posts yet.</p>}
        {posts.map((p) => (
          <div key={p.id} className="card p-4 space-y-3">
            <p className="text-sm">
              <span className="text-xs text-ink-soft mr-2">{formatIst(p.published_at)}</span>
              {p.body.split("\n")[0]}
            </p>
            <div className="flex flex-wrap gap-2 items-end">
              {FIELDS.map((f) => (
                <label key={f} className="text-xs text-ink-soft">
                  {f}
                  <input
                    type="number"
                    min={0}
                    className="input-field !w-28 mt-1"
                    value={values[p.id]?.[f] ?? ""}
                    onChange={(e) => setValues({ ...values, [p.id]: { ...values[p.id], [f]: e.target.value } })}
                  />
                </label>
              ))}
              <button className="btn-secondary" onClick={() => save(p.id)}>
                Save
              </button>
            </div>
          </div>
        ))}
        {message && <p className="text-sm text-verified" role="status">{message}</p>}
      </section>

      {report && (
        <section className="space-y-4">
          <h2 className="font-display text-xl">Team, last 7 days</h2>
          <p className="text-sm text-ink-soft">
            {report.posts} posts, {report.withMetrics} with numbers.
          </p>
          <div className="grid sm:grid-cols-2 gap-4">
            <div className="card p-4">
              <h3 className="label mb-2">By format</h3>
              {report.byFormat.map((f) => (
                <p key={f.format} className="text-sm flex justify-between">
                  <span>{FORMAT_LABELS[f.format] ?? f.format}</span>
                  <span className="font-mono text-xs">
                    {f.posts} · {f.avgImpressions ?? "n/a"} imp · {f.avgEngagements} eng
                  </span>
                </p>
              ))}
            </div>
            <div className="card p-4">
              <h3 className="label mb-2">Top hooks</h3>
              {report.topHooks.length === 0 ? <p className="text-sm text-ink-soft">Log some numbers first.</p> : report.topHooks.map((h) => <p key={h.hook} className="text-sm">“{h.hook}” <span className="text-ink-soft">({h.name})</span></p>)}
            </div>
          </div>
          {report.suggestions.length > 0 && (
            <ul className="text-sm space-y-1">
              {report.suggestions.map((s) => (
                <li key={s}>• {s}</li>
              ))}
            </ul>
          )}
        </section>
      )}
    </main>
  );
}
