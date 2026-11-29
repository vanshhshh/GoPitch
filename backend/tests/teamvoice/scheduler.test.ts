import { describe, expect, it } from "vitest";
import {
  assignFormats,
  effectiveDailyCap,
  isoWeekKey,
  isWithinPostingWindow,
  localDateString,
  localParts,
  nextWindowOpening,
  planSlots,
  shouldPostOn,
  underDailyCap,
  zonedTimeToUtc,
} from "../../src/teamvoice/scheduler";
import { POST_FORMATS } from "../../src/teamvoice/constants";

const IST = { timezone: "Asia/Kolkata", quietStartHour: 8, quietEndHour: 20, allowWeekends: false };
// 2026-12-01 is a Tuesday.
const TUESDAY = "2026-12-01";

describe("time zone helpers", () => {
  it("converts IST wall time to UTC and back", () => {
    const at = zonedTimeToUtc(TUESDAY, 8, 0, "Asia/Kolkata");
    expect(at.toISOString()).toBe("2026-12-01T02:30:00.000Z");
    expect(localParts(at, "Asia/Kolkata")).toMatchObject({ hour: 8, minute: 0, weekday: 2 });
    expect(localDateString(new Date("2026-11-30T19:00:00Z"), "Asia/Kolkata")).toBe(TUESDAY);
  });

  it("handles DST zones", () => {
    const summer = zonedTimeToUtc("2026-07-01", 9, 0, "Europe/London");
    expect(summer.toISOString()).toBe("2026-07-01T08:00:00.000Z");
    const winter = zonedTimeToUtc("2026-12-01", 9, 0, "Europe/London");
    expect(winter.toISOString()).toBe("2026-12-01T09:00:00.000Z");
  });

  it("computes ISO weeks", () => {
    expect(isoWeekKey(TUESDAY)).toBe("2026-W49");
    expect(isoWeekKey("2027-01-01")).toBe("2026-W53");
  });
});

describe("quiet hours", () => {
  it("allows 08:00-19:59 IST on weekdays only", () => {
    expect(isWithinPostingWindow(zonedTimeToUtc(TUESDAY, 8, 0, "Asia/Kolkata"), IST)).toBe(true);
    expect(isWithinPostingWindow(zonedTimeToUtc(TUESDAY, 19, 59, "Asia/Kolkata"), IST)).toBe(true);
    expect(isWithinPostingWindow(zonedTimeToUtc(TUESDAY, 7, 59, "Asia/Kolkata"), IST)).toBe(false);
    expect(isWithinPostingWindow(zonedTimeToUtc(TUESDAY, 20, 0, "Asia/Kolkata"), IST)).toBe(false);
    expect(isWithinPostingWindow(zonedTimeToUtc("2026-12-05", 10, 0, "Asia/Kolkata"), IST)).toBe(false); // Saturday
    expect(isWithinPostingWindow(zonedTimeToUtc("2026-12-05", 10, 0, "Asia/Kolkata"), { ...IST, allowWeekends: true })).toBe(true);
  });

  it("finds the next window opening, skipping the weekend", () => {
    const fridayNight = zonedTimeToUtc("2026-12-04", 21, 0, "Asia/Kolkata");
    expect(nextWindowOpening(fridayNight, IST).toISOString()).toBe(zonedTimeToUtc("2026-12-07", 8, 0, "Asia/Kolkata").toISOString());
    const early = zonedTimeToUtc(TUESDAY, 6, 0, "Asia/Kolkata");
    expect(nextWindowOpening(early, IST).toISOString()).toBe(zonedTimeToUtc(TUESDAY, 8, 0, "Asia/Kolkata").toISOString());
    const inside = zonedTimeToUtc(TUESDAY, 11, 0, "Asia/Kolkata");
    expect(nextWindowOpening(inside, IST)).toBe(inside);
  });
});

describe("stagger and jitter", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `m${i}`);
  const slots = planSlots({ memberIds: ids, dateStr: TUESDAY, window: IST, maxJitterMinutes: 35, seed: "s" });

  it("gives every member exactly one slot inside the window", () => {
    expect(slots.size).toBe(12);
    for (const at of slots.values()) expect(isWithinPostingWindow(at, IST)).toBe(true);
  });

  it("keeps slots apart (gap minus two jitter bounds) and spread across the day", () => {
    const times = [...slots.values()].map((d) => d.getTime()).sort((a, b) => a - b);
    const gapMin = (12 * 60) / 12;
    for (let i = 1; i < times.length; i++) expect((times[i]! - times[i - 1]!) / 60_000).toBeGreaterThanOrEqual(gapMin / 3 - 1);
    expect((times[times.length - 1]! - times[0]!) / 3_600_000).toBeGreaterThan(9);
  });

  it("separates small teams by hours", () => {
    const three = [...planSlots({ memberIds: ["a", "b", "c"], dateStr: TUESDAY, window: IST, maxJitterMinutes: 35, seed: "s" }).values()]
      .map((d) => d.getTime())
      .sort((a, b) => a - b);
    expect((three[1]! - three[0]!) / 3_600_000).toBeGreaterThanOrEqual(2.8);
    expect((three[2]! - three[1]!) / 3_600_000).toBeGreaterThanOrEqual(2.8);
  });

  it("is deterministic per day and varies across days", () => {
    const again = planSlots({ memberIds: ids, dateStr: TUESDAY, window: IST, maxJitterMinutes: 35, seed: "s" });
    expect([...again.entries()].map(([k, v]) => [k, v.getTime()])).toEqual([...slots.entries()].map(([k, v]) => [k, v.getTime()]));
    const nextDay = planSlots({ memberIds: ids, dateStr: "2026-12-02", window: IST, maxJitterMinutes: 35, seed: "s" });
    const firstToday = [...slots.entries()].sort((a, b) => a[1].getTime() - b[1].getTime())[0]![0];
    const firstTomorrow = [...nextDay.entries()].sort((a, b) => a[1].getTime() - b[1].getTime())[0]![0];
    const timeOfDay = (d: Date) => localParts(d, "Asia/Kolkata").hour * 60 + localParts(d, "Asia/Kolkata").minute;
    expect(firstToday !== firstTomorrow || timeOfDay(slots.get(firstToday)!) !== timeOfDay(nextDay.get(firstTomorrow)!)).toBe(true);
  });
});

describe("cadence caps", () => {
  it("defaults to 1 and never exceeds the hard cap of 2", () => {
    expect(effectiveDailyCap(1)).toBe(1);
    expect(effectiveDailyCap(2)).toBe(2);
    expect(effectiveDailyCap(5)).toBe(2);
    expect(effectiveDailyCap(0)).toBe(1);
    expect(underDailyCap(0, 1)).toBe(true);
    expect(underDailyCap(1, 1)).toBe(false);
    expect(underDailyCap(1, 9)).toBe(true);
    expect(underDailyCap(2, 9)).toBe(false);
  });

  it("never schedules weekends or beyond the weekly target", () => {
    const base = { memberId: "m", weeklyTarget: 3, window: IST, seed: "x" };
    expect(shouldPostOn({ ...base, dateStr: "2026-12-05", postsThisWeek: 0 })).toBe(false);
    expect(shouldPostOn({ ...base, dateStr: TUESDAY, postsThisWeek: 3 })).toBe(false);
    // Friday with one post still needed: must post.
    expect(shouldPostOn({ ...base, dateStr: "2026-12-04", postsThisWeek: 2 })).toBe(true);
  });

  it("hits the weekly target exactly over a week", () => {
    for (const seed of ["a", "b", "c", "d"]) {
      let posts = 0;
      for (const day of ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]) {
        if (shouldPostOn({ memberId: "m", dateStr: day, weeklyTarget: 3, postsThisWeek: posts, window: IST, seed })) posts++;
      }
      expect(posts).toBe(3);
    }
  });
});

describe("format rotation", () => {
  it("gives every member a different format while formats remain and avoids her last format", () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g"];
    const formats = assignFormats({ memberIds: ids, weights: {}, lastFormatByMember: { a: "story" }, seed: "day1" });
    expect(new Set(formats.values()).size).toBe(7);
    expect(formats.get("a")).not.toBe("story");
  });

  it("only repeats once every format is used", () => {
    const ids = Array.from({ length: 10 }, (_, i) => `m${i}`);
    const counts = new Map<string, number>();
    for (const f of assignFormats({ memberIds: ids, weights: {}, lastFormatByMember: {}, seed: "x" }).values()) counts.set(f, (counts.get(f) ?? 0) + 1);
    expect(counts.size).toBe(POST_FORMATS.length);
    expect(Math.max(...counts.values())).toBeLessThanOrEqual(2);
  });
});
