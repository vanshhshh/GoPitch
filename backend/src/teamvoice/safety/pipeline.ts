/** Runs every safety check on a draft and reports violations plus the similarity score. */
import { pool } from "../../lib/db";
import { SIMILARITY_WINDOW_DAYS } from "../constants";
import { now } from "../db";
import { maxSimilarity } from "../similarity";
import { checkClaims, checkStructure, checkStyle, FactLike, Violation } from "./rules";

export interface DraftCandidate {
  body: string;
  firstComment: string;
  factIdsUsed: string[];
}

export interface SafetyContext {
  facts: FactLike[];
  neverSay: string[];
  gopitchLink: string;
  similarityThreshold: number;
  allowPlaceholderFacts: boolean;
  /** Recent posts from every member, excluding the post being checked. */
  recentPosts: { id: string; text: string }[];
}

export interface SafetyResult {
  ok: boolean;
  violations: Violation[];
  similarityScore: number;
  similarTo: string | null;
}

export function runSafetyChecks(draft: DraftCandidate, ctx: SafetyContext): SafetyResult {
  const violations: Violation[] = [
    ...checkStyle(draft.body, ctx.neverSay),
    ...checkStyle(draft.firstComment, ctx.neverSay).map((v) => ({ ...v, message: `First comment: ${v.message}` })),
    ...checkStructure(draft.body, draft.firstComment, ctx.gopitchLink),
    ...checkClaims(`${draft.body}\n${draft.firstComment}`, ctx.facts, draft.factIdsUsed, ctx.allowPlaceholderFacts),
  ];
  const match = maxSimilarity(draft.body, ctx.recentPosts);
  if (match.score >= ctx.similarityThreshold) {
    violations.push({
      code: "too_similar",
      message: `Too close to another recent post (similarity ${match.score.toFixed(2)}, limit ${ctx.similarityThreshold}). Write it from a different angle.`,
    });
  }
  return { ok: violations.length === 0, violations, similarityScore: match.score, similarTo: match.againstId };
}

/** Every member's post bodies from the last 14 days that are live or headed there. */
export async function loadRecentPosts(excludePostId: string | null): Promise<{ id: string; text: string }[]> {
  const since = new Date(now().getTime() - SIMILARITY_WINDOW_DAYS * 86_400_000);
  const rows = (
    await pool.query(
      `SELECT id, body FROM tv_posts
        WHERE created_at >= $1 AND body <> '' AND ($2::text IS NULL OR id <> $2)
          AND status NOT IN ('rejected','skipped','draft')`,
      [since, excludePostId]
    )
  ).rows;
  return rows.map((r) => ({ id: r.id, text: r.body }));
}
