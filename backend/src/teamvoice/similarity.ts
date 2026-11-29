/**
 * Near-duplicate detection without embeddings: Jaccard similarity over word 3-shingles of
 * normalized text, combined with a word-set overlap so that light rewording of the same
 * post ("we" ↔ "our team", reordered sentences) is still caught.
 *
 * HARD RULE: no identical or near-identical text across accounts. The generator compares
 * every draft against all members' posts from the last SIMILARITY_WINDOW_DAYS days.
 */

const STOPWORDS = new Set(
  "a an the and or but of to in on at for with is are was were be been it this that i we you she he they my our your me us so just".split(" ")
);

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function words(text: string): string[] {
  return normalizeText(text).split(" ").filter(Boolean);
}

export function shingles(text: string, size = 3): Set<string> {
  const w = words(text);
  const out = new Set<string>();
  if (w.length < size) {
    if (w.length) out.add(w.join(" "));
    return out;
  }
  for (let i = 0; i <= w.length - size; i++) out.add(w.slice(i, i + size).join(" "));
  return out;
}

export function jaccard<T>(a: Set<T>, b: Set<T>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** 0 (unrelated) .. 1 (identical after normalization). */
export function similarity(a: string, b: string): number {
  const shingleScore = jaccard(shingles(a), shingles(b));
  const contentA = new Set(words(a).filter((w) => !STOPWORDS.has(w)));
  const contentB = new Set(words(b).filter((w) => !STOPWORDS.has(w)));
  const wordScore = jaccard(contentA, contentB);
  // Word overlap alone over-flags posts on the same topic, so it is damped.
  return Math.max(shingleScore, wordScore * 0.75);
}

export interface SimilarityMatch {
  score: number;
  againstId: string | null;
}

export function maxSimilarity(candidate: string, corpus: { id: string; text: string }[]): SimilarityMatch {
  let best: SimilarityMatch = { score: 0, againstId: null };
  for (const doc of corpus) {
    if (!doc.text) continue;
    const score = similarity(candidate, doc.text);
    if (score > best.score) best = { score, againstId: doc.id };
  }
  return best;
}
