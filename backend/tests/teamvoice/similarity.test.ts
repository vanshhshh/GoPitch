import { describe, expect, it } from "vitest";
import { maxSimilarity, normalizeText, similarity } from "../../src/teamvoice/similarity";

const POST =
  "Most investor cold emails die in the first line.\nWe read hundreds of them this month and the pattern is boring: the opener is about the sender, not the reader. Lead with why this investor, then the one number that matters.";

describe("similarity checker", () => {
  it("normalizes case, punctuation and links", () => {
    expect(normalizeText("Hello, WORLD!! https://x.com/a  ok")).toBe("hello world ok");
  });

  it("scores identical text as 1 regardless of formatting", () => {
    expect(similarity(POST, POST.toUpperCase().replace(/\n/g, " "))).toBeCloseTo(1, 5);
  });

  it("flags light rewording as near-duplicate", () => {
    const reworded = POST.replace("this month", "recently").replace("boring", "dull").replace("Most", "So many");
    expect(similarity(POST, reworded)).toBeGreaterThan(0.5);
  });

  it("scores different posts on the same topic low", () => {
    const other =
      "okay but hear me out: subject lines are tiny job interviews 🐈\nrated a week of founder subject lines out of 10 cats and the winners all named a specific investor thesis.";
    expect(similarity(POST, other)).toBeLessThan(0.3);
  });

  it("finds the closest document in a corpus", () => {
    const match = maxSimilarity(POST, [
      { id: "a", text: "Something unrelated about chai and spreadsheets." },
      { id: "b", text: POST },
    ]);
    expect(match.againstId).toBe("b");
    expect(match.score).toBeCloseTo(1, 5);
  });
});
