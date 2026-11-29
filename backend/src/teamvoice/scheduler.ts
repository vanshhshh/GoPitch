/**
 * Pure scheduling logic: local time in a named time zone, the posting window (quiet hours),
 * staggered slots with jitter, cadence caps and format rotation. No I/O, fully unit-tested.
 *
 * HARD RULES: at most max_posts_per_day per account (default 1, never above
 * HARD_DAILY_POST_CAP), weekdays only by default, staggered by hours across accounts, and
 * nothing goes out outside the posting window (default 08:00-20:00 IST).
 */
import { HARD_DAILY_POST_CAP, POST_FORMATS, PostFormat } from "./constants";

// ---------- seeded randomness ----------

export function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32: small, fast, deterministic PRNG in [0, 1). */
export function seededRandom(seed: number | string): () => number {
  let a = typeof seed === "string" ? hashSeed(seed) : seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: T[], rand: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// ---------- time zones ----------

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday .. 6 = Saturday */
  weekday: number;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function localParts(date: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    weekday: WEEKDAYS[get("weekday")] ?? 0,
  };
}

/** "YYYY-MM-DD" of the instant in the given zone. */
export function localDateString(date: Date, timeZone: string): string {
  const p = localParts(date, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** UTC instant for a wall-clock time in the zone (handles DST by re-checking the offset). */
export function zonedTimeToUtc(dateStr: string, hour: number, minute: number, timeZone: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d, hour, minute);
  let ts = guess;
  for (let i = 0; i < 2; i++) {
    const p = localParts(new Date(ts), timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    ts += guess - asUtc;
  }
  return new Date(ts);
}

export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

export function weekdayOf(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** ISO week key, e.g. "2026-W48". */
export function isoWeekKey(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** Monday of the ISO week containing dateStr. */
export function weekStart(dateStr: string): string {
  const wd = weekdayOf(dateStr) || 7;
  return addDays(dateStr, 1 - wd);
}

// ---------- posting window ----------

export interface WindowConfig {
  timezone: string;
  quietStartHour: number; // window opens (inclusive)
  quietEndHour: number; // window closes (exclusive)
  allowWeekends: boolean;
}

export function isPostingDay(dateStr: string, cfg: WindowConfig): boolean {
  const wd = weekdayOf(dateStr);
  return cfg.allowWeekends || (wd >= 1 && wd <= 5);
}

export function isWithinPostingWindow(at: Date, cfg: WindowConfig): boolean {
  const p = localParts(at, cfg.timezone);
  if (!isPostingDay(localDateString(at, cfg.timezone), cfg)) return false;
  return p.hour >= cfg.quietStartHour && p.hour < cfg.quietEndHour;
}

/** The next instant at or after `at` that is inside the posting window. */
export function nextWindowOpening(at: Date, cfg: WindowConfig): Date {
  if (isWithinPostingWindow(at, cfg)) return at;
  let dateStr = localDateString(at, cfg.timezone);
  for (let i = 0; i < 8; i++) {
    const open = zonedTimeToUtc(dateStr, cfg.quietStartHour, 0, cfg.timezone);
    if (open.getTime() >= at.getTime() && isPostingDay(dateStr, cfg)) return open;
    dateStr = addDays(dateStr, 1);
  }
  throw new Error("No posting window found in the next week; check TEAMVOICE_POST_WINDOW_* settings.");
}

// ---------- staggered slots ----------

export interface SlotPlanInput {
  memberIds: string[];
  dateStr: string;
  window: WindowConfig;
  maxJitterMinutes: number;
  seed: string;
}

/**
 * Spreads members evenly across the window, in a per-day shuffled order (so nobody is always
 * first), then adds bounded jitter. Jitter never exceeds a third of the gap, so slots keep
 * their order and stay inside the window.
 */
export function planSlots(input: SlotPlanInput): Map<string, Date> {
  const { memberIds, dateStr, window, maxJitterMinutes } = input;
  const out = new Map<string, Date>();
  if (memberIds.length === 0) return out;
  const rand = seededRandom(`${input.seed}:${dateStr}`);
  const order = shuffle([...memberIds].sort(), rand);
  const windowMinutes = (window.quietEndHour - window.quietStartHour) * 60;
  const gap = windowMinutes / order.length;
  const jitterBound = Math.min(maxJitterMinutes, gap / 3);
  const open = zonedTimeToUtc(dateStr, window.quietStartHour, 0, window.timezone).getTime();
  order.forEach((id, i) => {
    const base = gap * (i + 0.5);
    const jitter = (rand() * 2 - 1) * jitterBound;
    const minute = Math.min(windowMinutes - 1, Math.max(0, base + jitter));
    out.set(id, new Date(open + Math.round(minute) * 60_000));
  });
  return out;
}

// ---------- cadence ----------

export function effectiveDailyCap(maxPostsPerDay: number): number {
  return Math.max(1, Math.min(Math.trunc(maxPostsPerDay) || 1, HARD_DAILY_POST_CAP));
}

export function underDailyCap(postsToday: number, maxPostsPerDay: number): boolean {
  return postsToday < effectiveDailyCap(maxPostsPerDay);
}

/**
 * Whether a member should get a slot on dateStr given her weekly target. Deterministic per
 * (member, date): if the remaining target needs every remaining posting day she is always
 * picked; otherwise she is picked with probability remaining / remainingDays.
 */
export function shouldPostOn(opts: {
  memberId: string;
  dateStr: string;
  weeklyTarget: number;
  postsThisWeek: number;
  window: WindowConfig;
  seed: string;
}): boolean {
  const { dateStr, window } = opts;
  if (!isPostingDay(dateStr, window)) return false;
  const remaining = opts.weeklyTarget - opts.postsThisWeek;
  if (remaining <= 0) return false;
  const monday = weekStart(dateStr);
  let remainingDays = 0;
  for (let i = 0; i < 7; i++) {
    const d = addDays(monday, i);
    if (d >= dateStr && isPostingDay(d, window)) remainingDays++;
  }
  if (remaining >= remainingDays) return true;
  return seededRandom(`${opts.seed}:${opts.memberId}:${dateStr}`)() < remaining / remainingDays;
}

// ---------- format rotation ----------

/**
 * Assigns a format to each member for one day so that no two accounts share a format while
 * there are formats left, weighting by learned performance and avoiding each member's last
 * used format.
 */
export function assignFormats(opts: {
  memberIds: string[];
  weights: Partial<Record<PostFormat, number>>;
  lastFormatByMember: Record<string, string | undefined>;
  seed: string;
  formats?: readonly PostFormat[];
}): Map<string, PostFormat> {
  const formats = opts.formats ?? POST_FORMATS;
  const rand = seededRandom(opts.seed);
  const out = new Map<string, PostFormat>();
  let pool = [...formats];
  for (const memberId of shuffle([...opts.memberIds].sort(), rand)) {
    if (pool.length === 0) pool = [...formats];
    const last = opts.lastFormatByMember[memberId];
    const candidates = pool.length > 1 ? pool.filter((f) => f !== last) : pool;
    const choice = weightedPick(candidates, (f) => Math.max(0.05, opts.weights[f] ?? 1), rand);
    out.set(memberId, choice);
    pool = pool.filter((f) => f !== choice);
  }
  return out;
}

export function weightedPick<T>(items: T[], weight: (item: T) => number, rand: () => number): T {
  const total = items.reduce((s, i) => s + weight(i), 0);
  let r = rand() * total;
  for (const item of items) {
    r -= weight(item);
    if (r <= 0) return item;
  }
  return items[items.length - 1]!;
}
