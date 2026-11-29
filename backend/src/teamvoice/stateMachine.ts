/**
 * Post lifecycle. Every status change in Team Voice goes through assertTransition, and the
 * SQL that applies it also re-checks the expected current status (optimistic concurrency).
 *
 *   draft ──generate ok──▶ pending_approval ──approve──▶ scheduled/approved ──claim──▶ publishing ──▶ published
 *     │                        │  ▲    │                       │                       │
 *     └─generate fails─▶ needs_human  edit/regenerate          skip/edit               ├─retryable─▶ approved
 *                              │       │                                               └─fatal─────▶ failed
 *                              └─skip/reject─▶ skipped / rejected
 */
export const POST_STATUSES = [
  "draft",
  "needs_human",
  "pending_approval",
  "approved",
  "scheduled",
  "publishing",
  "published",
  "skipped",
  "failed",
  "rejected",
] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

const TRANSITIONS: Record<PostStatus, readonly PostStatus[]> = {
  draft: ["pending_approval", "needs_human", "skipped"],
  needs_human: ["pending_approval", "draft", "skipped", "rejected"],
  pending_approval: ["pending_approval", "needs_human", "draft", "approved", "scheduled", "skipped", "rejected"],
  approved: ["publishing", "pending_approval", "skipped"],
  scheduled: ["publishing", "approved", "pending_approval", "skipped"],
  publishing: ["published", "approved", "scheduled", "failed"],
  failed: ["pending_approval", "skipped"],
  published: [],
  skipped: [],
  rejected: [],
};

export class InvalidTransitionError extends Error {
  constructor(readonly from: PostStatus, readonly to: PostStatus) {
    super(`A post cannot move from ${from} to ${to}.`);
  }
}

export function canTransition(from: PostStatus, to: PostStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(from: PostStatus, to: PostStatus) {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

/** Statuses the author can still act on (approve, edit, skip, regenerate). */
export const ACTIONABLE_STATUSES: readonly PostStatus[] = ["pending_approval", "needs_human", "approved", "scheduled", "failed"];
export const TERMINAL_STATUSES: readonly PostStatus[] = ["published", "skipped", "rejected"];
