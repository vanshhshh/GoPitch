import { describe, expect, it } from "vitest";
import { checkClaims, checkStructure, checkStyle, extractClaimNumbers, extractQuotes } from "../../src/teamvoice/safety/rules";
import { runSafetyChecks } from "../../src/teamvoice/safety/pipeline";

const LINK = "https://gopitch.in";
const GOOD_BODY =
  "Your cold email opener is about you. It should be about them.\nI spent the week reading founder outreach and the best ones started with the investor's own thesis, not the founder's backstory. Swap the first sentence and see what happens.";
const GOOD_COMMENT = `If you want a second pair of eyes on yours, this is what we built: ${LINK}`;

describe("banned phrase and em dash checker", () => {
  it("flags em dashes and dash substitutes", () => {
    expect(checkStyle("This is it — really").map((v) => v.code)).toContain("em_dash");
    expect(checkStyle("This is it—really").map((v) => v.code)).toContain("em_dash");
    expect(checkStyle("This is it – really").map((v) => v.code)).toContain("em_dash");
    expect(checkStyle("This is it -- really").map((v) => v.code)).toContain("em_dash");
  });

  it("allows hyphens and ranges", () => {
    expect(checkStyle("A well-known 2-3 day turnaround, 10-15 founders")).toEqual([]);
  });

  it("flags banned phrases case-insensitively, including curly apostrophes", () => {
    const codes = (t: string) => checkStyle(t).map((v) => v.code);
    expect(codes("I'm THRILLED TO ANNOUNCE our launch")).toContain("banned_phrase");
    expect(codes("Dream big, friends.")).toContain("banned_phrase");
    expect(codes("Let that sink in.")).toContain("banned_phrase");
    expect(codes("In today’s fast-paced world")).toContain("banned_phrase");
    expect(codes("Outreach goes out from your own Gmail inbox.")).toContain("banned_phrase");
  });

  it("applies her never-say list on word boundaries", () => {
    expect(checkStyle("That was amazing.", ["amazing"]).map((v) => v.code)).toEqual(["never_say"]);
    expect(checkStyle("Amazingly dull.", ["amazing"])).toEqual([]);
  });
});

describe("structure checks", () => {
  it("passes a well-formed post", () => {
    expect(checkStructure(GOOD_BODY, GOOD_COMMENT, LINK)).toEqual([]);
  });

  it("rejects links in the body and a first comment without the link", () => {
    const codes = checkStructure(`${GOOD_BODY} Try gopitch.in today.`, "no link here", LINK).map((v) => v.code);
    expect(codes).toContain("link_in_body");
    expect(codes).toContain("first_comment_missing_link");
  });

  it("enforces length limits and the hook", () => {
    expect(checkStructure("Too short.", GOOD_COMMENT, LINK).map((v) => v.code)).toContain("too_short");
    expect(checkStructure("x ".repeat(800), GOOD_COMMENT, LINK).map((v) => v.code)).toContain("too_long");
    const longHook = `${"a very long opening line ".repeat(8)}\n${"rest of it ".repeat(20)}`;
    expect(checkStructure(longHook, GOOD_COMMENT, LINK).map((v) => v.code)).toContain("weak_hook");
    const wallOfText = "One single paragraph that never breaks. ".repeat(6);
    expect(checkStructure(wallOfText, GOOD_COMMENT, LINK).map((v) => v.code)).toContain("weak_hook");
    const generic = `Hello LinkedIn! Today is a big day.\n${"Something specific happened at work. ".repeat(5)}`;
    expect(checkStructure(generic, GOOD_COMMENT, LINK).map((v) => v.code)).toContain("weak_hook");
  });

  it("caps hashtags", () => {
    expect(checkStructure(`${GOOD_BODY}\n#a #b #c #d`, GOOD_COMMENT, LINK).map((v) => v.code)).toContain("too_many_hashtags");
  });
});

describe("fact-bank claim validator", () => {
  const facts = [
    { id: "f1", text: "Founders on GoPitch sent 1,240 investor emails in October." },
    { id: "f2", text: 'A founder told us: "the matching saved me a week of spreadsheet work"' },
    { id: "ph", text: "[PLACEHOLDER] replace me", is_placeholder: true },
  ];

  it("extracts only claim-like numbers", () => {
    expect(extractClaimNumbers("3 things. Rated 7/10. Also 8 out of 10 cats.")).toEqual([]);
    expect(extractClaimNumbers("We hit 40% and ₹5 lakh and 3x and 1,240 emails")).toEqual(["40%", "₹5lakh".replace("lakh", "l"), "3x", "1240"]);
  });

  it("accepts numbers and quotes that are in the fact bank", () => {
    const text = 'Founders sent 1,240 investor emails. One said "the matching saved me a week of spreadsheet work".';
    expect(checkClaims(text, facts, ["f1", "f2"])).toEqual([]);
  });

  it("rejects invented numbers, testimonials and unknown fact ids", () => {
    const codes = checkClaims('We grew 300% and a VC said "this is the best tool I have ever used".', facts, ["nope"]).map((v) => v.code);
    expect(codes).toContain("unbacked_number");
    expect(codes).toContain("unbacked_quote");
    expect(codes).toContain("unknown_fact");
  });

  it("rejects placeholder facts unless explicitly allowed", () => {
    expect(checkClaims("text", facts, ["ph"]).map((v) => v.code)).toEqual(["placeholder_fact"]);
    expect(checkClaims("text", facts, ["ph"], true)).toEqual([]);
  });

  it("finds quoted testimonials of four words or more", () => {
    expect(extractQuotes('He said "ok" and then "this changed how we fundraise forever".')).toEqual(["this changed how we fundraise forever"]);
  });
});

describe("safety pipeline", () => {
  it("combines style, structure, claims and similarity", () => {
    const ctx = { facts: [], neverSay: [], gopitchLink: LINK, similarityThreshold: 0.3, allowPlaceholderFacts: false, recentPosts: [{ id: "old", text: GOOD_BODY }] };
    const dup = runSafetyChecks({ body: GOOD_BODY, firstComment: GOOD_COMMENT, factIdsUsed: [] }, ctx);
    expect(dup.ok).toBe(false);
    expect(dup.violations.map((v) => v.code)).toEqual(["too_similar"]);
    expect(dup.similarTo).toBe("old");

    const fresh = runSafetyChecks({ body: GOOD_BODY, firstComment: GOOD_COMMENT, factIdsUsed: [] }, { ...ctx, recentPosts: [] });
    expect(fresh.ok).toBe(true);
  });
});
