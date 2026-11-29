"use client";

import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Modal } from "@/components/Modal";
import { errorMessage } from "@/lib/api";
import { Connection, FORMAT_LABELS, Post, STATUS_LABELS, Violation, fetchImageUrl, formatIst, linkedinPostUrl, tv, violationsOf } from "./tv";

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn-secondary !py-1 !px-2.5 text-xs inline-flex items-center gap-1"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
      {done ? "Copied" : label}
    </button>
  );
}

export function ViolationList({ violations }: { violations: Violation[] }) {
  if (!violations.length) return null;
  return (
    <ul className="text-xs text-danger bg-danger-soft border border-danger/20 rounded px-3 py-2 space-y-1" role="alert">
      {violations.map((v, i) => (
        <li key={i}>• {v.message}</li>
      ))}
    </ul>
  );
}

const STATUS_TONE: Record<string, string> = {
  needs_human: "bg-signal-soft text-signal",
  pending_approval: "bg-[#FBE7EC] text-[#9C2F52]",
  scheduled: "bg-teal-soft text-teal",
  approved: "bg-teal-soft text-teal",
  published: "bg-verified-soft text-verified",
  failed: "bg-danger-soft text-danger",
};

export function StatusPill({ status }: { status: string }) {
  return <span className={`text-[10px] uppercase tracking-wide font-medium px-2 py-0.5 rounded ${STATUS_TONE[status] ?? "bg-line-soft text-ink-soft"}`}>{STATUS_LABELS[status] ?? status}</span>;
}

export function ConnectionBadge({ connection }: { connection: Connection | null }) {
  if (!connection) return null;
  const map: Record<Connection["status"], { label: string; cls: string }> = {
    connected: { label: `LinkedIn connected · ${connection.daysLeft} days left`, cls: "bg-verified-soft text-verified" },
    expiring: { label: `LinkedIn expires in ${connection.daysLeft} days · reconnect`, cls: "bg-signal-soft text-signal" },
    expired: { label: "LinkedIn expired · reconnect", cls: "bg-danger-soft text-danger" },
    invalid: { label: "LinkedIn revoked · reconnect", cls: "bg-danger-soft text-danger" },
    not_connected: { label: "LinkedIn not connected", cls: "bg-line-soft text-ink-soft" },
  };
  const s = map[connection.status];
  return <span className={`inline-block text-xs font-medium px-2.5 py-1 rounded-2xl ${s.cls}`}>{s.label}</span>;
}

function PostImage({ id }: { id: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let revoked = false;
    let objectUrl: string | null = null;
    fetchImageUrl(id)
      .then((u) => {
        objectUrl = u;
        if (!revoked) setUrl(u);
      })
      .catch(() => setUrl(null));
    return () => {
      revoked = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id]);
  return url ? <img src={url} alt="Image card that will be attached to the post" className="rounded border border-line w-40 h-40 object-cover" /> : null;
}

/** One post with every action the author can take. Admin views pass readOnly. */
export function PostCard({ post, onChange, readOnly = false }: { post: Post; onChange: () => void; readOnly?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(post.body);
  const [comment, setComment] = useState(post.first_comment);
  const [editViolations, setEditViolations] = useState<Violation[]>([]);
  const [hint, setHint] = useState("");

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
      onChange();
    } catch (err) {
      setError(errorMessage(err, "That did not work. Try again."));
    } finally {
      setBusy(null);
    }
  };

  const save = async (approve: boolean) => {
    setBusy("save");
    setEditViolations([]);
    try {
      await tv.edit(post.id, body, comment, approve);
      setEditing(false);
      onChange();
    } catch (err) {
      setEditViolations(violationsOf(err));
      setError(errorMessage(err, "Could not save."));
    } finally {
      setBusy(null);
    }
  };

  const actionable = ["pending_approval", "needs_human", "approved", "scheduled", "failed"].includes(post.status);
  return (
    <article className="card p-5 space-y-3" id={`post-${post.id}`}>
      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-soft">
        <StatusPill status={post.status} />
        <span className="chip">{FORMAT_LABELS[post.format] ?? post.format}</span>
        <span>{post.published_at ? `Published ${formatIst(post.published_at)}` : `Slot ${formatIst(post.scheduled_for)}`}</span>
        {post.similarity_score !== null && <span>similarity {post.similarity_score.toFixed(2)}</span>}
        {readOnly && <span className="font-medium text-ink">{post.member_name}</span>}
      </div>
      <div className="flex gap-4">
        <p className="whitespace-pre-wrap text-sm leading-relaxed flex-1">{post.body || <em className="text-ink-soft">Being written…</em>}</p>
        {post.image_asset_id && <PostImage id={post.image_asset_id} />}
      </div>
      {post.first_comment && (
        <p className="text-xs text-ink-soft border-l-2 border-[#F2B8C6] pl-3">
          <span className="font-medium text-ink">First comment (posted by you):</span> {post.first_comment}
        </p>
      )}
      {post.status === "needs_human" && <ViolationList violations={post.violations} />}
      {post.error && <p className="text-xs text-danger">{post.error}</p>}
      {post.first_comment_error && <p className="text-xs text-danger">Link comment failed: {post.first_comment_error}. Add it yourself.</p>}
      {post.linkedin_post_urn && (
        <a className="text-sm text-teal underline" href={linkedinPostUrl(post.linkedin_post_urn)} target="_blank" rel="noreferrer">
          Open on LinkedIn
        </a>
      )}
      {error && <p className="text-xs text-danger" role="alert">{error}</p>}

      {!readOnly && actionable && (
        <div className="flex flex-wrap gap-2 pt-1">
          {post.status === "pending_approval" && (
            <button className="btn-primary" disabled={!!busy} onClick={() => run("approve", () => tv.action(post.id, "approve"))}>
              {busy === "approve" ? "Approving…" : "Approve"}
            </button>
          )}
          {post.status === "failed" ? (
            <button className="btn-secondary" disabled={!!busy} onClick={() => run("requeue", () => tv.action(post.id, "requeue"))}>
              Requeue for approval
            </button>
          ) : (
            <button className="btn-secondary" disabled={!!busy} onClick={() => setEditing(true)}>
              Edit
            </button>
          )}
          <button className="btn-secondary" disabled={!!busy} onClick={() => run("regenerate", () => tv.regenerate(post.id, hint || undefined))}>
            {busy === "regenerate" ? "Rewriting…" : "Regenerate"}
          </button>
          <input className="input-field !w-56 text-xs" placeholder="Optional note for the rewrite" value={hint} onChange={(e) => setHint(e.target.value)} aria-label="Note for the rewrite" />
          <button className="btn-ghost" disabled={!!busy} onClick={() => run("skip", () => tv.action(post.id, "skip"))}>
            Skip
          </button>
        </div>
      )}

      <Modal open={editing} onClose={() => setEditing(false)} labelledBy={`edit-${post.id}`}>
        <div className="space-y-3">
          <h2 id={`edit-${post.id}`} className="font-display text-xl">
            Edit post
          </h2>
          <label className="block text-sm font-medium text-navy" htmlFor={`body-${post.id}`}>
            Post
          </label>
          <textarea id={`body-${post.id}`} className="input-field min-h-[220px]" value={body} onChange={(e) => setBody(e.target.value)} />
          <p className="text-xs text-ink-soft">{body.length} characters. No em dashes, no links in the post, no numbers or quotes that are not in the fact bank.</p>
          <label className="block text-sm font-medium text-navy" htmlFor={`comment-${post.id}`}>
            First comment (keep the GoPitch link here)
          </label>
          <textarea id={`comment-${post.id}`} className="input-field min-h-[80px]" value={comment} onChange={(e) => setComment(e.target.value)} />
          <ViolationList violations={editViolations} />
          <div className="flex gap-2 justify-end">
            <button className="btn-ghost" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button className="btn-secondary" disabled={!!busy} onClick={() => save(false)}>
              Save
            </button>
            <button className="btn-primary" disabled={!!busy} onClick={() => save(true)}>
              Save & approve
            </button>
          </div>
        </div>
      </Modal>
    </article>
  );
}
