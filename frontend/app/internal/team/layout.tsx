import type { Metadata } from "next";
import { TeamShell } from "./_lib/shell";

// Internal tool for the GoPitch growth team. Not linked from any public page and never indexed.
export const metadata: Metadata = {
  title: "Team Voice",
  robots: { index: false, follow: false, nocache: true },
};

export default function TeamLayout({ children }: { children: React.ReactNode }) {
  return <TeamShell>{children}</TeamShell>;
}
