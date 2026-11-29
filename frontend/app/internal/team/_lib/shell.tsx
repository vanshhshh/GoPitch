"use client";

/**
 * Team Voice shell: requires a GoPitch login, then asks the API whether this email is on the
 * Team Voice allowlist. Anyone else sees a plain "not found" (the tool does not advertise itself).
 */
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { ApiError, getToken } from "@/lib/api";
import { Me, tv } from "./tv";

interface TeamContextValue {
  me: Me;
  refresh: () => Promise<void>;
}

const TeamContext = createContext<TeamContextValue | null>(null);

export function useTeam(): TeamContextValue {
  const ctx = useContext(TeamContext);
  if (!ctx) throw new Error("useTeam must be used inside TeamShell");
  return ctx;
}

const BASE = "/internal/team";
const NAV = [
  { href: BASE, label: "My queue" },
  { href: `${BASE}/voice`, label: "My voice" },
  { href: `${BASE}/kit`, label: "Profile kit" },
  { href: `${BASE}/replies`, label: "Reply helper" },
  { href: `${BASE}/metrics`, label: "Numbers" },
];

export function TeamShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "hidden">("loading");

  const refresh = useCallback(async () => {
    try {
      setMe(await tv.me());
      setState("ready");
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setState("hidden");
      else if (!(err instanceof ApiError && err.status === 401)) setState("hidden");
    }
  }, []);

  useEffect(() => {
    if (!getToken()) {
      router.replace(`/login?next=${encodeURIComponent(pathname)}`);
      return;
    }
    refresh();
  }, [refresh, router, pathname]);

  if (state === "hidden") {
    return (
      <main className="min-h-screen flex items-center justify-center bg-paper px-4">
        <p className="text-ink-soft text-sm">This page could not be found.</p>
      </main>
    );
  }
  if (state === "loading" || !me) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-paper">
        <p className="text-ink-soft text-sm">Loading Team Voice…</p>
      </main>
    );
  }

  const nav = me.isAdmin ? [...NAV, { href: `${BASE}/admin`, label: "Admin" }] : NAV;
  return (
    <TeamContext.Provider value={{ me, refresh }}>
      <div className="min-h-screen bg-[#FBF7F4]">
        <header className="border-b border-line bg-white/80 backdrop-blur sticky top-0 z-20">
          <div className="max-w-page mx-auto px-4 sm:px-8 flex flex-wrap items-center gap-x-6 gap-y-2 py-3">
            <Link href={BASE} className="font-display text-lg text-navy flex items-center gap-2">
              <span aria-hidden className="inline-block w-2.5 h-2.5 rounded-full bg-[#E0567A]" />
              Team Voice
            </Link>
            <nav aria-label="Team Voice" className="flex flex-wrap gap-1 text-sm">
              {nav.map((item) => {
                const active = item.href === BASE ? pathname === BASE : pathname.startsWith(item.href);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={`px-3 py-1.5 rounded-full transition-colors ${active ? "bg-[#FBE7EC] text-[#9C2F52] font-medium" : "text-ink-soft hover:text-ink hover:bg-surface-muted"}`}
                  >
                    {item.label}
                  </Link>
                );
              })}
            </nav>
            <span className="ml-auto text-xs text-ink-soft">{me.email}</span>
          </div>
          {me.globallyPaused && (
            <div className="bg-danger-soft text-danger text-sm text-center py-1.5" role="status">
              Team Voice is paused by an admin. Nothing will be generated or published until it is resumed.
            </div>
          )}
        </header>
        {children}
      </div>
    </TeamContext.Provider>
  );
}
