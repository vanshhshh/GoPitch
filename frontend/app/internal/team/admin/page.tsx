"use client";

import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { TagInput } from "@/components/ui";
import { Modal } from "@/components/Modal";
import { useTeam } from "../_lib/shell";
import { ConnectionBadge, CopyButton, PostCard } from "../_lib/ui";
import { Connection, FORMAT_LABELS, Member, Post, TV, VoiceProfile, formatIst } from "../_lib/tv";

type AdminMember = Member & { connection: Connection; awaiting_approval: number; queued: number; failed: number };
interface Overview {
  globallyPaused: boolean;
  autopilot: boolean;
  members: AdminMember[];
  queue: Post[];
  failures: Post[];
  recent: Post[];
}
interface Fact {
  id: string;
  category: string;
  text: string;
  source_note: string;
  approved_by: string;
  is_placeholder: boolean;
  active: boolean;
  expires_at: string | null;
}
interface Topic {
  id: string;
  theme: string;
  angle: string;
  format: string;
  active: boolean;
  last_used_at: string | null;
}
interface AuditEntry {
  id: string;
  actor: string;
  action: string;
  entity: string;
  entity_id: string | null;
  at: string;
}

const TABS = ["members", "queue", "facts", "topics", "audit"] as const;
type Tab = (typeof TABS)[number];
const CATEGORIES = ["customer_win", "stat", "product_update", "lesson", "story"];

export default function AdminPage() {
  const { me, refresh } = useTeam();
  const [tab, setTab] = useState<Tab>("members");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setOverview(await api.get<Overview>(`${TV}/admin/overview`));
    } catch (err) {
      setError(errorMessage(err, "Could not load the admin overview."));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (!me.isAdmin) return <main className="max-w-page mx-auto px-4 sm:px-8 py-10 text-sm text-ink-soft">Admins only.</main>;

  const togglePause = async () => {
    if (!overview) return;
    const next = !overview.globallyPaused;
    if (next && !window.confirm("Pause all generation and publishing for everyone?")) return;
    await api.post(`${TV}/admin/pause`, { paused: next });
    await Promise.all([load(), refresh()]);
  };

  return (
    <main className="max-w-page mx-auto px-4 sm:px-8 py-8 space-y-6">
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl text-navy">Admin</h1>
          <p className="text-sm text-ink-soft">Members, queue, fact bank, topics and the kill switch.</p>
        </div>
        {overview && (
          <button className={overview.globallyPaused ? "btn-primary" : "btn-danger"} onClick={togglePause}>
            {overview.globallyPaused ? "Resume Team Voice" : "Kill switch: pause everything"}
          </button>
        )}
      </header>
      {overview && <AutopilotCard enabled={overview.autopilot} onChange={load} />}
      <nav className="flex flex-wrap gap-1" aria-label="Admin sections">
        {TABS.map((t) => (
          <button key={t} onClick={() => setTab(t)} aria-pressed={tab === t} className={`px-3 py-1.5 rounded-full text-sm capitalize ${tab === t ? "bg-[#FBE7EC] text-[#9C2F52] font-medium" : "text-ink-soft hover:bg-surface-muted"}`}>
            {t}
          </button>
        ))}
      </nav>
      {error && <p className="text-sm text-danger" role="alert">{error}</p>}
      {tab === "members" && overview && <Members members={overview.members} reload={load} />}
      {tab === "queue" && overview && <Queue overview={overview} reload={load} />}
      {tab === "facts" && <Facts />}
      {tab === "topics" && <Topics />}
      {tab === "audit" && <AuditLog />}
    </main>
  );
}

function AutopilotCard({ enabled, onChange }: { enabled: boolean; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const toggle = async () => {
    const next = !enabled;
    const question = next
      ? "Turn on autopilot? Members only connect LinkedIn. Posts that pass every safety check publish automatically at their slot, with a Slack heads-up and Skip button."
      : "Turn off autopilot? Every post will need its author's approval again.";
    if (!window.confirm(question)) return;
    setBusy(true);
    try {
      const r = await api.post<{ activated: number }>(`${TV}/admin/autopilot`, { enabled: next });
      setMsg(next ? `Autopilot on. ${r.activated} connected member(s) switched to auto-posting.` : "Autopilot off. Approvals required again.");
      onChange();
    } catch (err) {
      setMsg(errorMessage(err, "Could not change autopilot."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={`card p-4 flex flex-col sm:flex-row sm:items-center gap-3 ${enabled ? "border-[#E0567A]/40 bg-[#FFF8FA]" : ""}`}>
      <div className="flex-1">
        <h2 className="font-display text-lg">Autopilot {enabled ? "is on 🤖" : "is off"}</h2>
        <p className="text-sm text-ink-soft">
          {enabled
            ? "Members only connect LinkedIn. Personas are assigned automatically, posts that pass every check publish on schedule, and members get a heads-up with Skip. No approval, numbers form or nudges."
            : "Every post waits for its author's approval in Slack or the dashboard."}
        </p>
        {msg && <p className="text-sm text-teal mt-1">{msg}</p>}
      </div>
      <button className={enabled ? "btn-secondary" : "btn-primary"} disabled={busy} onClick={toggle}>
        {enabled ? "Turn autopilot off" : "Turn autopilot on"}
      </button>
    </section>
  );
}

interface Invite {
  url: string;
  message: string;
}

/** The connect link, shown to admins only. The admin sends it to the member herself. */
function InviteLink({ link, name, onClose }: { link: Invite; name: string; onClose: () => void }) {
  return (
    <div className="mt-2 p-2.5 rounded border border-[#F2B8C6] bg-[#FFF8FA] space-y-2 max-w-[22rem]">
      <p className="text-[11px] text-ink-soft">Send this to {name.split(" ")[0]}. It works once and expires in 7 days.</p>
      <input readOnly value={link.url} onFocus={(e) => e.currentTarget.select()} className="input-field !py-1 text-[11px] font-mono" aria-label={`Connect link for ${name}`} />
      <div className="flex flex-wrap gap-1.5">
        <CopyButton text={link.url} label="Copy link" />
        <CopyButton text={link.message} label="Copy link + message" />
        <button className="btn-ghost !px-2 !py-1 text-xs" onClick={onClose}>
          Hide
        </button>
      </div>
    </div>
  );
}

function Members({ members, reload }: { members: AdminMember[]; reload: () => void }) {
  const [form, setForm] = useState({ name: "", email: "", role_title: "", slack_user_id: "" });
  const [msg, setMsg] = useState<string | null>(null);
  const [voiceFor, setVoiceFor] = useState<AdminMember | null>(null);
  const [links, setLinks] = useState<Record<string, Invite>>({});

  const patch = async (id: string, body: Record<string, unknown>) => {
    try {
      await api.patch(`${TV}/admin/members/${id}`, body);
      reload();
    } catch (err) {
      setMsg(errorMessage(err, "Update failed."));
    }
  };
  const setTrusted = async (id: string, trusted: boolean) => {
    try {
      await api.post(`${TV}/admin/members/${id}/trusted`, { trusted });
      reload();
    } catch (err) {
      setMsg(errorMessage(err, "Could not change trusted auto-post."));
    }
  };
  const getLink = async (id: string) => {
    try {
      const r = await api.post<Invite>(`${TV}/admin/members/${id}/invite`, { dm: false });
      setLinks((prev) => ({ ...prev, [id]: r }));
      setMsg(null);
    } catch (err) {
      setMsg(errorMessage(err, "Could not create a connect link."));
    }
  };
  const add = async () => {
    try {
      const { member } = await api.post<{ member: AdminMember }>(`${TV}/admin/members`, { ...form, slack_user_id: form.slack_user_id || null });
      setForm({ name: "", email: "", role_title: "", slack_user_id: "" });
      setMsg(`${member.name} added. Her connect link is in her row below: send it to her. Connecting LinkedIn is all she has to do.`);
      await getLink(member.id);
      reload();
    } catch (err) {
      setMsg(errorMessage(err, "Could not add member."));
    }
  };

  return (
    <section className="space-y-4">
      <div className="overflow-x-auto card">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-ink-soft">
            <tr>
              {["Member", "LinkedIn", "Queue", "Cadence", "Trusted auto-post", "State", ""].map((h) => (
                <th key={h} className="px-3 py-2 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.id} className="border-t border-line align-top">
                <td className="px-3 py-2">
                  <p className="font-medium">{m.name}</p>
                  <p className="text-xs text-ink-soft">{m.role_title}</p>
                  <p className="text-xs text-ink-soft">{m.email}{m.slack_user_id ? ` · ${m.slack_user_id}` : ""}</p>
                  {links[m.id] && <InviteLink link={links[m.id]!} name={m.name} onClose={() => setLinks(({ [m.id]: _, ...rest }) => rest)} />}
                </td>
                <td className="px-3 py-2">
                  <ConnectionBadge connection={m.connection} />
                  {m.connection.expiresAt && <p className="text-xs text-ink-soft mt-1">expires {formatIst(m.connection.expiresAt)}</p>}
                </td>
                <td className="px-3 py-2 text-xs">
                  {m.awaiting_approval} awaiting · {m.queued} queued · <span className={m.failed ? "text-danger" : ""}>{m.failed} failed</span>
                </td>
                <td className="px-3 py-2 text-xs space-y-1">
                  <label className="block">
                    per week
                    <input type="number" min={0} max={10} className="input-field !w-16 !py-1 ml-1" defaultValue={m.posts_per_week_target} onBlur={(e) => patch(m.id, { posts_per_week_target: Number(e.target.value) })} />
                  </label>
                  <label className="block">
                    per day
                    <select className="input-field !w-16 !py-1 ml-1" defaultValue={m.max_posts_per_day} onChange={(e) => patch(m.id, { max_posts_per_day: Number(e.target.value) })}>
                      <option value={1}>1</option>
                      <option value={2}>2</option>
                    </select>
                  </label>
                </td>
                <td className="px-3 py-2">
                  <label className="inline-flex items-center gap-2 text-xs">
                    <input type="checkbox" checked={m.trusted_autopost} onChange={(e) => setTrusted(m.id, e.target.checked)} />
                    {m.trusted_autopost ? "on" : "off"}
                  </label>
                  <p className="text-[11px] text-ink-soft">Turns itself off after any skip, rejection or error.</p>
                </td>
                <td className="px-3 py-2 text-xs space-y-1">
                  <label className="flex items-center gap-1">
                    <input type="checkbox" checked={m.paused} onChange={(e) => patch(m.id, { paused: e.target.checked })} /> paused
                  </label>
                  <label className="flex items-center gap-1">
                    <input type="checkbox" checked={m.active} onChange={(e) => patch(m.id, { active: e.target.checked })} /> active
                  </label>
                </td>
                <td className="px-3 py-2 text-xs space-y-1">
                  <button className={m.connection.status === "connected" ? "btn-ghost !px-2 !py-1" : "btn-primary !px-2 !py-1 text-xs"} onClick={() => getLink(m.id)}>
                    {m.connection.status === "not_connected" ? "Get connect link" : "Get reconnect link"}
                  </button>
                  <button className="btn-ghost !px-2 !py-1" onClick={() => setVoiceFor(m)}>
                    Voice
                  </button>
                  <button className="btn-ghost !px-2 !py-1" onClick={() => api.post(`${TV}/admin/members/${m.id}/kit/generate`).then(() => setMsg(`Profile kit sent to ${m.name}.`), (err) => setMsg(errorMessage(err, "Kit failed.")))}>
                    Send kit
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {msg && <p className="text-sm text-teal" role="status">{msg}</p>}
      <div className="card p-4 space-y-3">
        <h2 className="font-display text-lg">Add a member</h2>
        <div className="grid sm:grid-cols-4 gap-2">
          <input className="input-field" placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} aria-label="Name" />
          <input className="input-field" placeholder="Work email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} aria-label="Email" />
          <input className="input-field" placeholder="Real role title" value={form.role_title} onChange={(e) => setForm({ ...form, role_title: e.target.value })} aria-label="Role title" />
          <input className="input-field" placeholder="Slack user id (optional)" value={form.slack_user_id} onChange={(e) => setForm({ ...form, slack_user_id: e.target.value })} aria-label="Slack user id (optional)" />
        </div>
        <button className="btn-primary" disabled={!form.name || !form.email || !form.role_title} onClick={add}>
          Add member
        </button>
      </div>
      {voiceFor && <VoiceEditor member={voiceFor} onClose={() => setVoiceFor(null)} />}
    </section>
  );
}

function VoiceEditor({ member, onClose }: { member: AdminMember; onClose: () => void }) {
  const [profile, setProfile] = useState<VoiceProfile | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    api.get<{ profile: VoiceProfile | null }>(`${TV}/admin/members/${member.id}/voice-profile`).then((r) =>
      setProfile(r.profile ?? { persona_name: "", tone_description: "", favorite_words: [], emoji_habits: "", sentence_length: "mixed", never_say: [], signature_formats: [], sample_posts: [] })
    );
  }, [member.id]);
  if (!profile) return null;
  const save = async () => {
    try {
      const { confirmed: _confirmed, ...body } = profile;
      await api.put(`${TV}/admin/members/${member.id}/voice-profile`, body);
      setMsg("Saved. She needs to confirm it on her My voice page before drafts resume.");
    } catch (err) {
      setMsg(errorMessage(err, "Could not save."));
    }
  };
  return (
    <Modal open onClose={onClose} labelledBy="voice-editor">
      <div className="space-y-3">
        <h2 id="voice-editor" className="font-display text-xl">
          Voice profile: {member.name}
        </h2>
        <input className="input-field" aria-label="Persona name" value={profile.persona_name} onChange={(e) => setProfile({ ...profile, persona_name: e.target.value })} />
        <textarea className="input-field min-h-[100px]" aria-label="Tone" value={profile.tone_description} onChange={(e) => setProfile({ ...profile, tone_description: e.target.value })} />
        <div className="text-sm">
          Never say
          <TagInput value={profile.never_say} onChange={(v) => setProfile({ ...profile, never_say: v })} max={50} />
        </div>
        {msg && <p className="text-sm text-teal">{msg}</p>}
        <div className="flex justify-end gap-2">
          <button className="btn-ghost" onClick={onClose}>
            Close
          </button>
          <button className="btn-primary" onClick={save}>
            Save
          </button>
        </div>
      </div>
    </Modal>
  );
}

function Queue({ overview, reload }: { overview: Overview; reload: () => void }) {
  const adminAction = async (id: string, action: "skip" | "requeue") => {
    await api.post(`${TV}/posts/${id}/${action}`);
    reload();
  };
  return (
    <section className="space-y-6">
      <div className="space-y-3">
        <h2 className="font-display text-xl">Failures ({overview.failures.length})</h2>
        {overview.failures.map((p) => (
          <div key={p.id} className="space-y-2">
            <PostCard post={p} onChange={reload} readOnly />
            <div className="flex gap-2">
              <button className="btn-secondary" onClick={() => adminAction(p.id, "requeue")}>
                Requeue for her approval
              </button>
              <button className="btn-ghost" onClick={() => adminAction(p.id, "skip")}>
                Skip
              </button>
            </div>
          </div>
        ))}
      </div>
      <div className="space-y-3">
        <h2 className="font-display text-xl">Queue ({overview.queue.length})</h2>
        <p className="text-xs text-ink-soft">Admins can skip posts but only the author can approve her own.</p>
        {overview.queue.map((p) => (
          <div key={p.id} className="space-y-2">
            <PostCard post={p} onChange={reload} readOnly />
            <button className="btn-ghost" onClick={() => adminAction(p.id, "skip")}>
              Skip
            </button>
          </div>
        ))}
      </div>
      <div className="space-y-3">
        <h2 className="font-display text-xl">Recent</h2>
        {overview.recent.map((p) => (
          <PostCard key={p.id} post={p} onChange={reload} readOnly />
        ))}
      </div>
    </section>
  );
}

function Facts() {
  const [facts, setFacts] = useState<Fact[]>([]);
  const [form, setForm] = useState({ category: "lesson", text: "", source_note: "", expires_at: "" });
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(() => api.get<{ facts: Fact[] }>(`${TV}/admin/facts`).then((r) => setFacts(r.facts)), []);
  useEffect(() => {
    load();
  }, [load]);
  const add = async () => {
    try {
      await api.post(`${TV}/admin/facts`, { ...form, expires_at: form.expires_at || null });
      setForm({ category: form.category, text: "", source_note: "", expires_at: "" });
      setMsg(null);
      load();
    } catch (err) {
      setMsg(errorMessage(err, "Could not add the fact."));
    }
  };
  return (
    <section className="space-y-4">
      <p className="text-sm text-ink-soft">Posts may only state facts from this list. Every number, customer and quote must be here, sourced and true.</p>
      <div className="card p-4 space-y-2">
        <div className="grid sm:grid-cols-[160px_1fr] gap-2">
          <select className="input-field" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} aria-label="Category">
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c.replace("_", " ")}
              </option>
            ))}
          </select>
          <textarea className="input-field" placeholder="The fact, exactly as it may be stated" value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} aria-label="Fact text" />
        </div>
        <div className="grid sm:grid-cols-[1fr_200px] gap-2">
          <input className="input-field" placeholder="Source (where this is verified)" value={form.source_note} onChange={(e) => setForm({ ...form, source_note: e.target.value })} aria-label="Source" />
          <input className="input-field" type="date" value={form.expires_at} onChange={(e) => setForm({ ...form, expires_at: e.target.value })} aria-label="Expires on" />
        </div>
        {msg && <p className="text-sm text-danger">{msg}</p>}
        <button className="btn-primary" disabled={form.text.length < 10} onClick={add}>
          Add fact
        </button>
      </div>
      {facts.map((f) => (
        <div key={f.id} className={`card p-3 text-sm flex gap-3 items-start ${f.active ? "" : "opacity-50"}`}>
          <span className="chip shrink-0">{f.category.replace("_", " ")}</span>
          <div className="flex-1">
            <p>{f.text}</p>
            <p className="text-xs text-ink-soft">
              {f.is_placeholder && <span className="text-danger font-medium">PLACEHOLDER · </span>}
              {f.source_note || "no source"} · approved by {f.approved_by}
              {f.expires_at && ` · expires ${formatIst(f.expires_at)}`}
            </p>
          </div>
          {f.active && (
            <button className="btn-ghost text-xs" onClick={() => api.delete(`${TV}/admin/facts/${f.id}`).then(load)}>
              Retire
            </button>
          )}
        </div>
      ))}
    </section>
  );
}

function Topics() {
  const [topics, setTopics] = useState<Topic[]>([]);
  const [form, setForm] = useState({ theme: "", angle: "", format: "hot_take" });
  const load = useCallback(() => api.get<{ topics: Topic[] }>(`${TV}/admin/topics`).then((r) => setTopics(r.topics)), []);
  useEffect(() => {
    load();
  }, [load]);
  return (
    <section className="space-y-4">
      <div className="card p-4 grid sm:grid-cols-[1fr_2fr_180px_auto] gap-2">
        <input className="input-field" placeholder="Theme" value={form.theme} onChange={(e) => setForm({ ...form, theme: e.target.value })} aria-label="Theme" />
        <input className="input-field" placeholder="Angle" value={form.angle} onChange={(e) => setForm({ ...form, angle: e.target.value })} aria-label="Angle" />
        <select className="input-field" value={form.format} onChange={(e) => setForm({ ...form, format: e.target.value })} aria-label="Format">
          {Object.entries(FORMAT_LABELS).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <button className="btn-primary" disabled={form.theme.length < 3 || form.angle.length < 3} onClick={() => api.post(`${TV}/admin/topics`, form).then(() => (setForm({ ...form, theme: "", angle: "" }), load()))}>
          Add
        </button>
      </div>
      {topics.map((t) => (
        <div key={t.id} className={`card p-3 text-sm flex gap-3 items-center ${t.active ? "" : "opacity-50"}`}>
          <span className="chip shrink-0">{FORMAT_LABELS[t.format] ?? t.format}</span>
          <p className="flex-1">
            <span className="font-medium">{t.theme}</span>: {t.angle}
          </p>
          <span className="text-xs text-ink-soft">{t.last_used_at ? `used ${formatIst(t.last_used_at)}` : "unused"}</span>
          {t.active && (
            <button className="btn-ghost text-xs" onClick={() => api.delete(`${TV}/admin/topics/${t.id}`).then(load)}>
              Retire
            </button>
          )}
        </div>
      ))}
    </section>
  );
}

function AuditLog() {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  useEffect(() => {
    api.get<{ entries: AuditEntry[] }>(`${TV}/admin/audit?limit=200`).then((r) => setEntries(r.entries));
  }, []);
  return (
    <section className="card overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="text-left text-ink-soft">
          <tr>
            {["When", "Actor", "Action", "Entity"].map((h) => (
              <th key={h} className="px-3 py-2 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.id} className="border-t border-line">
              <td className="px-3 py-1.5 whitespace-nowrap">{formatIst(e.at)}</td>
              <td className="px-3 py-1.5">{e.actor}</td>
              <td className="px-3 py-1.5 font-mono">{e.action}</td>
              <td className="px-3 py-1.5">
                {e.entity} {e.entity_id?.slice(0, 8)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
