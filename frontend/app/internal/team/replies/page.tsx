"use client";

import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { CopyButton } from "../_lib/ui";
import { TV } from "../_lib/tv";

interface Reply {
  comment: string;
  reply: string;
  warnings: string[];
}

export default function RepliesPage() {
  const [postBody, setPostBody] = useState("");
  const [comments, setComments] = useState("");
  const [replies, setReplies] = useState<Reply[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const draft = async () => {
    setBusy(true);
    setError(null);
    try {
      const list = comments
        .split(/\n\s*\n/)
        .map((c) => c.trim())
        .filter(Boolean)
        .slice(0, 10);
      setReplies((await api.post<{ replies: Reply[] }>(`${TV}/replies/draft`, { comments: list, post_body: postBody })).replies);
    } catch (err) {
      setError(errorMessage(err, "Could not draft replies."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="max-w-form mx-auto px-4 sm:px-8 py-8 space-y-6">
      <header>
        <h1 className="font-display text-3xl text-navy">Reply helper</h1>
        <p className="text-sm text-ink-soft mt-1">Paste comments people left on your post. You get draft replies to edit and post yourself. Nothing is posted for you. In Slack: /teamvoice reply &lt;comment&gt;.</p>
      </header>
      <label className="block text-sm">
        <span className="text-navy font-medium">Your post (optional, helps the replies stay accurate)</span>
        <textarea className="input-field mt-1 min-h-[100px]" value={postBody} onChange={(e) => setPostBody(e.target.value)} />
      </label>
      <label className="block text-sm">
        <span className="text-navy font-medium">Comments (separate each with a blank line)</span>
        <textarea className="input-field mt-1 min-h-[160px]" value={comments} onChange={(e) => setComments(e.target.value)} />
      </label>
      <button className="btn-primary" disabled={busy || !comments.trim()} onClick={draft}>
        {busy ? "Drafting…" : "Draft replies"}
      </button>
      {error && <p className="text-sm text-danger" role="alert">{error}</p>}
      {replies.map((r, i) => (
        <div key={i} className="card p-4 space-y-2">
          <p className="text-xs text-ink-soft">“{r.comment}”</p>
          <p className="text-sm">{r.reply}</p>
          {r.warnings.length > 0 && <p className="text-xs text-signal">Check before posting: {r.warnings.join(" ")}</p>}
          <CopyButton text={r.reply} />
        </div>
      ))}
    </main>
  );
}
