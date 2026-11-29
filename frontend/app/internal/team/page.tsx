"use client";

import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { api, errorMessage } from "@/lib/api";
import { useTeam } from "./_lib/shell";
import { ConnectionBadge, CopyButton, PostCard } from "./_lib/ui";
import { Post, TV, linkedinPostUrl, tv } from "./_lib/tv";

interface Ping {
  id: string;
  suggested_comment: string;
  author_name: string;
  linkedin_post_urn: string;
  body: string;
}

function LinkedInBanner() {
  const params = useSearchParams();
  const status = params.get("linkedin");
  if (status === "connected") return <p className="text-sm bg-verified-soft text-verified rounded px-3 py-2">LinkedIn connected. You are all set.</p>;
  if (status === "error") return <p className="text-sm bg-danger-soft text-danger rounded px-3 py-2" role="alert">{params.get("reason") ?? "LinkedIn connection failed."}</p>;
  return null;
}

export default function TeamHome() {
  const { me, refresh } = useTeam();
  const [posts, setPosts] = useState<Post[] | null>(null);
  const [pings, setPings] = useState<Ping[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!me.member) return;
    try {
      const [p, g] = await Promise.all([tv.posts(), api.get<{ pings: Ping[] }>(`${TV}/pings`)]);
      setPosts(p.posts);
      setPings(g.pings);
    } catch (err) {
      setError(errorMessage(err, "Could not load your queue."));
    }
  }, [me.member]);

  useEffect(() => {
    load();
  }, [load]);

  const connect = async () => {
    try {
      const { url } = await api.post<{ url: string }>(`${TV}/linkedin/connect`);
      window.location.href = url;
    } catch (err) {
      setError(errorMessage(err, "Could not start the LinkedIn connection."));
    }
  };

  if (!me.member) {
    return (
      <main className="max-w-page mx-auto px-4 sm:px-8 py-10">
        <h1 className="font-display text-2xl mb-2">Hi! 👋</h1>
        <p className="text-sm text-ink-soft">You are not set up as a Team Voice member yet. {me.isAdmin ? "Add yourself from the Admin tab." : "Ask an admin to add you."}</p>
      </main>
    );
  }

  const awaiting = posts?.filter((p) => ["pending_approval", "needs_human"].includes(p.status)) ?? [];
  const upcoming = posts?.filter((p) => ["draft", "approved", "scheduled", "publishing", "failed"].includes(p.status)) ?? [];
  const done = posts?.filter((p) => ["published", "skipped", "rejected"].includes(p.status)).slice(0, 10) ?? [];
  const needsConnect = me.connection && me.connection.status !== "connected";

  return (
    <main className="max-w-page mx-auto px-4 sm:px-8 py-8 space-y-8">
      <Suspense>
        <LinkedInBanner />
      </Suspense>
      <section className="flex flex-col sm:flex-row sm:items-center gap-3 justify-between">
        <div>
          <h1 className="font-display text-3xl text-navy">Hi {me.member.name.split(" ")[0]} ✨</h1>
          <p className="text-sm text-ink-soft mt-1">Nothing posts until you approve it. Links always go in your first comment.</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <ConnectionBadge connection={me.connection} />
          <button className={needsConnect ? "btn-primary" : "btn-secondary"} onClick={connect}>
            {me.connection?.status === "not_connected" ? "Connect LinkedIn" : "Reconnect LinkedIn"}
          </button>
        </div>
      </section>

      {!me.voiceProfile?.confirmed && (
        <p className="text-sm bg-signal-soft text-signal rounded px-3 py-2">
          Your voice profile is not confirmed yet, so no drafts will be written for you. <a className="underline" href="/internal/team/voice">Set it up</a>.
        </p>
      )}
      {error && <p className="text-sm text-danger" role="alert">{error}</p>}

      <section className="space-y-3">
        <h2 className="font-display text-xl">Waiting for you ({awaiting.length})</h2>
        {posts === null ? <p className="text-sm text-ink-soft">Loading…</p> : awaiting.length === 0 ? <p className="text-sm text-ink-soft">Nothing to approve right now. 🌱</p> : awaiting.map((p) => <PostCard key={p.id} post={p} onChange={load} />)}
      </section>

      {pings.length > 0 && (
        <section className="space-y-3">
          <h2 className="font-display text-xl">Teammates just posted</h2>
          <p className="text-xs text-ink-soft">Only comment if you have something real to add, in your own words. Team Voice never comments, likes or reacts for you.</p>
          {pings.map((ping) => (
            <div key={ping.id} className="card p-4 space-y-2">
              <p className="text-sm">
                <span className="font-medium">{ping.author_name}</span>: {ping.body.split("\n")[0]}
              </p>
              <p className="text-sm bg-surface-muted rounded px-3 py-2">{ping.suggested_comment}</p>
              <div className="flex flex-wrap gap-2">
                <a className="btn-primary" href={linkedinPostUrl(ping.linkedin_post_urn)} target="_blank" rel="noreferrer">
                  Open post
                </a>
                <CopyButton text={ping.suggested_comment} label="Copy starting point" />
                <button className="btn-secondary" onClick={() => api.post(`${TV}/pings/${ping.id}/done`).then(load)}>
                  I commented
                </button>
                <button className="btn-ghost" onClick={() => api.post(`${TV}/pings/${ping.id}/dismiss`).then(load)}>
                  Not this one
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="space-y-3">
        <h2 className="font-display text-xl">Coming up</h2>
        {upcoming.length === 0 ? <p className="text-sm text-ink-soft">Nothing scheduled.</p> : upcoming.map((p) => <PostCard key={p.id} post={p} onChange={load} />)}
      </section>

      {done.length > 0 && (
        <section className="space-y-3">
          <h2 className="font-display text-xl">Recent</h2>
          {done.map((p) => (
            <PostCard key={p.id} post={p} onChange={load} />
          ))}
        </section>
      )}
      <button className="btn-ghost text-xs" onClick={refresh}>
        Refresh status
      </button>
    </main>
  );
}
