// BOS-3701: a funding source the provider has refused for a usage limit is "used up" until its reset.
//
// On 4-5 Dec 721 runs started on one used-up Claude account and failed at once ("You've hit your weekly limit"), 35 to 58
// an hour for 17 hours, because (1) wakes someone waits on (reviews, alerts, CEO replies) skip the "nearly used up" hold
// by design (BOS-1943), (2) a refusal marked the account full for a made-up hour only (BOS-463), and (3) nobody read the
// reset time out of the refusal itself. This file is the one rule for the hold that fixes it:
//
// - a run ending on a weekly, session or usage limit records the reset the provider gave on its funding source
//   (`usedUpUntil`), or, when it gave none, the next probe time (30 minutes, then doubling up to 12 hours, BOS-4630);
// - the scheduler holds every non-chat wake whose accounts (the agent's own, or its ranked Claude list) are all used up,
//   with the reason "subscription used up: waiting for <account> to reset at HH:MM UTC", whatever the wake's class;
// - when the reset passes, held wakes start spread over SPREAD_MS, not all at once; with no reset known, one wake per
//   account is let through at each probe time (probeGapMs), and a clean run on the account ends the hold; a probe that
//   gets no answer (never started, or cut off) doesn't lengthen the wait (unclaimProbe, giveBackProbe);
// - one alert per account and used-up period per company names the account and the reset, and the stall and no-verdict
//   sweeps put their line on that card, naming the account, instead of blaming the agent.
//
// Any funding source kind can be used up (Claude account, API key, Synthetic, Ollama): the hold reads only the refusal.
//
// BOS-3730: a Claude agent with no "Paid from" account runs on its company's default login and its runs record no
// funding source, so the same hold is kept on the company row for that login (a "hold target": a funding source, or a
// company's default login). A clean run that ends a hold also ends BOS-463's made-up "full for an hour" reading, and
// the owner's Run now and an urgent ticket pass the hold.
import { dateFormat, isAgentProcessExitedError } from "@boss-man/shared";
import { and, eq, gt, isNotNull, isNull, lt, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, fundingSources, quotaSamples, runs } from "../db/schema.js";
import { record } from "./activity.js";
import type { AlertInput } from "./alert-ladder.js";
import { accountOutage } from "./loop-guards.js";
import { limitWindowKey } from "./limit-requeue.js";

/** Every held wake's reason starts with this. It starts with "subscription " so every reader of usage holds (the Dashboard
 * health line, the ticket banner, the stuck-wake watchdog's exemption, no-progress) counts it as one. */
export const USED_UP_PREFIX = "subscription used up:";
/** SQL LIKE pattern for a used-up hold: such wakes are looked at again on every pass, like the quota hold (BOS-449). */
export const USED_UP_LIKE = `${USED_UP_PREFIX}%`;
/** With no reset time from the provider, the first try comes this long after the period began. */
export const PROBE_MS = 30 * 60_000;
/** The longest gap between tries of an account with no reset time (BOS-4630). */
export const MAX_PROBE_MS = 12 * 3_600_000;

/**
 * BOS-4630: the gap to the next try of an account with no known reset, at `t` in a period that began at `since`. A fixed
 * 30 minutes failed about 48 runs a day on a monthly limit (BOS-3702), so the gap doubles after each refused try:
 * 30 min, 1 h, 2 h, 4 h, 8 h, then every 12 h. With tries on that schedule the elapsed time at a try is always 30 min
 * short of the next gap, so "elapsed + 30 min" gives the doubling without storing a try count, and a late try (a busy
 * runner, a long run) only stretches the next gap a little.
 */
export function probeGapMs(since: Date | null | undefined, t: Date): number {
  const elapsed = since ? Math.max(0, t.getTime() - since.getTime()) : 0;
  return Math.min(MAX_PROBE_MS, elapsed + PROBE_MS);
}
/** Held wakes start spread over this long after the reset, each at its own fixed offset. */
export const SPREAD_MS = 10 * 60_000;
/** A parsed reset further ahead than this is not believed: the longest provider window is a week. */
const MAX_AHEAD_MS = 8 * 24 * 3_600_000;
/** The activity row that says a company was told about one used-up period of one account. */
export const USED_UP_ALERT_KIND = "account_used_up_alert";

export const isUsedUpReason = (reason: string | null | undefined) => !!reason?.startsWith(USED_UP_PREFIX);

type SourceHold = Pick<typeof fundingSources.$inferSelect, "usedUpUntil" | "usedUpSince" | "usedUpResetKnown">;
type HoldFields = Pick<typeof fundingSources.$inferSelect, "usedUpUntil" | "usedUpSince" | "usedUpResetKnown" | "usedUpWindow">;

/** The key a company's default login goes by in cards and activity rows, where a funding source's id goes otherwise (loop-guards.ts uses it too). */
export const DEFAULT_LOGIN_ID = "company";
/** A company's default Claude login as a hold target (BOS-3730): `defaultOf` is the company. */
export type DefaultLogin = HoldFields & { id: typeof DEFAULT_LOGIN_ID; name: string; defaultOf: string };
/** What a used-up hold sits on: a funding source, or a company's default login. */
export type HoldTarget = typeof fundingSources.$inferSelect | DefaultLogin;
const isDefault = (t: HoldTarget): t is DefaultLogin => "defaultOf" in t;

/** Whether an agent's runs use its company's default Claude login: a Claude agent with no "Paid from" account (BOS-3730). */
export const onDefaultLogin = (a: { fundingSourceId: string | null; agentKind: string }) => !a.fundingSourceId && a.agentKind === "claude";

/** Build a company's default login hold target from an already-read company row (used by the scheduler's batched pass, BOS-3815). */
export const defaultLoginFrom = (c: HoldFields & { id: string; name: string }): DefaultLogin => ({
  id: DEFAULT_LOGIN_ID,
  defaultOf: c.id,
  name: `${c.name}'s default Claude login`,
  usedUpUntil: c.usedUpUntil,
  usedUpSince: c.usedUpSince,
  usedUpResetKnown: c.usedUpResetKnown,
  usedUpWindow: c.usedUpWindow,
});

/** A company's default login with its hold, or null for an unknown company. */
export async function defaultLogin(db: Db, companyId: string): Promise<DefaultLogin | null> {
  const [c] = await db
    .select({ id: companies.id, name: companies.name, usedUpUntil: companies.usedUpUntil, usedUpSince: companies.usedUpSince, usedUpResetKnown: companies.usedUpResetKnown, usedUpWindow: companies.usedUpWindow })
    .from(companies)
    .where(eq(companies.id, companyId));
  return c ? defaultLoginFrom(c) : null;
}

/** Where a hold is stored: a funding source row, or the company row of a default login. */
type HoldKey = { fundingSourceId: string } | { companyId: string };
const keyOf = (t: HoldTarget): HoldKey => (isDefault(t) ? { companyId: t.defaultOf } : { fundingSourceId: t.id });

async function loadHold(db: Db, key: HoldKey, lock = false): Promise<HoldTarget | null> {
  if ("companyId" in key) return defaultLogin(db, key.companyId);
  const q = db.select().from(fundingSources).where(eq(fundingSources.id, key.fundingSourceId));
  const [src] = lock ? await q.for("update") : await q;
  return src ?? null;
}

/** Writes hold fields on the target's row when `extra` (built on either table's same-named columns) holds; true when a row changed. */
async function updateHold(db: Db, key: HoldKey, set: Partial<HoldFields>, extra?: (c: HoldFieldColumns) => SQL | undefined): Promise<boolean> {
  if ("companyId" in key) {
    const rows = await db.update(companies).set(set).where(and(eq(companies.id, key.companyId), extra?.(companies))).returning({ id: companies.id });
    return rows.length > 0;
  }
  const rows = await db.update(fundingSources).set(set).where(and(eq(fundingSources.id, key.fundingSourceId), extra?.(fundingSources))).returning({ id: fundingSources.id });
  return rows.length > 0;
}
type HoldFieldColumns = Pick<typeof fundingSources | typeof companies, "usedUpUntil" | "usedUpSince" | "usedUpResetKnown">;

/**
 * The limit a run's error says the account has used up, or null. A login, key or credit problem is not one (no reset
 * will clear it; the account card handles those), and nor is a short rate limit, which clears in seconds.
 */
export function usedUpLimit(text: string | null | undefined): { window: string } | null {
  if (!text) return null;
  const named = accountOutage(text.replace(/^error:\s*/i, ""));
  if (!named?.window || named.auth || /rate limit/i.test(named.window)) return null;
  return { window: named.window };
}

/**
 * The longest a refusal's reset can be from now, by the window it names, or null when the window says nothing (then only
 * MAX_AHEAD_MS applies): 5 hours for a 5-hour or session limit, 7 days for the weekly one (BOS-3741).
 */
export function windowCapMs(window: string, text: string): number | null {
  if (/weekly/i.test(window)) return 7 * 24 * 3_600_000;
  if (/5-hour|five-hour/i.test(window) || /\bsession (?:usage )?limit/i.test(text)) return 5 * 3_600_000;
  return null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The zone's offset from UTC at an instant, in ms; throws on an unknown zone. */
function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = dateFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(instant));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour") % 24, n("minute"), n("second")) - (instant - (instant % 1000));
}

/** A wall-clock time in a zone, as an instant. Two rounds settle the offset across a clock change. */
function zonedTime(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): number {
  const wall = Date.UTC(y, mo, d, h, mi);
  let at = wall - zoneOffsetMs(wall, timeZone);
  at = wall - zoneOffsetMs(at, timeZone);
  return at;
}

/**
 * The reset time a limit refusal states, or null when it states none we can trust. Read forms, from the agent tools'
 * own wording: "limit reached|1733500000" (epoch seconds), "resets in 3h 20m" / "try again in 45 minutes", and
 * "resets Dec 6, 2pm (Europe/London)" / "resets 3pm" / "resets Oct 9 at 10:30am" / "resets 14:00 (UTC)" /
 * "Try again at 7:09 PM" / "Try again at Dec 29th, 2026 8:19 PM" (Codex usage_limit_reached). A time with
 * no zone is read as UTC (the runner's clock). The result must lie after `at` and within 8 days of it.
 */
export function parseLimitReset(text: string, at: Date): Date | null {
  const now = at.getTime();
  const sane = (ms: number) => (Number.isFinite(ms) && ms > now && ms - now <= MAX_AHEAD_MS ? new Date(ms) : null);
  const epoch = text.match(/\|(\d{10})\b/);
  if (epoch) return sane(Number(epoch[1]) * 1000);
  const rel = text.match(/(?:resets?|try again)\s+in\s+(?:(\d+)\s*(?:hours?|hrs?|h)\b)?\s*(?:(\d+)\s*(?:minutes?|mins?|m)\b)?/i);
  if (rel && (rel[1] || rel[2])) return sane(now + Number(rel[1] ?? 0) * 3_600_000 + Number(rel[2] ?? 0) * 60_000);
  const abs = text.match(/(?:resets?|try again)\s+(?:at\s+|on\s+)?(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s+on\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?)?(?:\s*\(([^)]+)\))?/i);
  if (!abs) return null;
  const [, mon1, day1, year1, hourText, minText, ampm, mon2, day2, year2, zoneText] = abs;
  const mon = mon1 ?? mon2;
  const day = day1 ?? day2;
  const year = year1 ?? year2;
  // "resets 14" says nothing: a bare number is a time only with am/pm or minutes.
  if (!ampm && minText === undefined) return null;
  let hour = Number(hourText);
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (ampm.toLowerCase() === "pm" ? 12 : 0);
  }
  const minute = Number(minText ?? 0);
  if (hour > 23 || minute > 59) return null;
  const zone = zoneText?.trim() || "UTC";
  try {
    // Today's date where the reset is stated, for a time with no date.
    const today = dateFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at).split("-").map(Number) as [number, number, number];
    if (mon) {
      const mo = MONTHS.indexOf(mon.toLowerCase());
      if (mo < 0) return null;
      const y = year ? Number(year) : today[0];
      let ms = zonedTime(y, mo, Number(day), hour, minute, zone);
      if (!year && ms <= now) ms = zonedTime(y + 1, mo, Number(day), hour, minute, zone);
      return sane(ms);
    }
    let ms = zonedTime(today[0], today[1] - 1, today[2], hour, minute, zone);
    if (ms <= now) ms = zonedTime(today[0], today[1] - 1, today[2] + 1, hour, minute, zone);
    return sane(ms);
  } catch {
    return null; // an unknown zone name: no reset we can trust
  }
}

/** A wake's own fixed place in the spread after a reset, so held wakes start one by one, not all at once. */
export function spreadOffsetMs(wakeId: string): number {
  let h = 0;
  for (let i = 0; i < wakeId.length; i++) h = (h * 31 + wakeId.charCodeAt(i)) >>> 0;
  return h % SPREAD_MS;
}

export type UsedUpView =
  | { state: "free" }
  /** Held until `until`; `resetAt` is the account's reset (the same, except during the spread after it). */
  | { state: "held"; until: Date; resetAt: Date; known: boolean }
  /** No reset known and the probe time has passed: one wake may try the account (claimProbe decides which). */
  | { state: "probe" };

/** Where a source's used-up hold stands at `t` for one wake (pass the wake to apply the spread after a reset). */
export function usedUpView(s: SourceHold, t: Date, wake?: { id: string; statusReason: string | null }): UsedUpView {
  const until = s.usedUpUntil;
  if (!until) return { state: "free" };
  if (t < until) return { state: "held", until, resetAt: until, known: s.usedUpResetKnown };
  if (!s.usedUpResetKnown && s.usedUpSince) return { state: "probe" };
  if (wake && isUsedUpReason(wake.statusReason)) {
    const end = new Date(until.getTime() + spreadOffsetMs(wake.id));
    if (t < end) return { state: "held", until: end, resetAt: until, known: true };
  }
  return { state: "free" };
}

/** "Sat 6 Dec 14:00 UTC": unambiguous wherever the reader is. */
export function resetWords(d: Date): string {
  const day = d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");
  return `${day} ${d.toISOString().slice(11, 16)} UTC`;
}

/** Marks a used-up wake reason whose stored time is Boss Man's next try, not a reset the provider gave (BOS-5074). */
export const USED_UP_NO_RESET = "no reset time given";

/** The held wake's reason, shown on its ticket: "subscription used up: waiting for Claude Max to reset at Sat 6 Dec 14:00 UTC". */
export function usedUpReason(account: string, resetAt: Date, known: boolean): string {
  return known ? `${USED_UP_PREFIX} waiting for ${account} to reset at ${resetWords(resetAt)}` : `${USED_UP_PREFIX} waiting for ${account} to reset (${USED_UP_NO_RESET}; Boss Man tries one run on it at ${resetWords(resetAt)})`;
}

/**
 * Records a limit refusal on the run's funding source, inside the run-end transaction. A refusal in the same period
 * keeps the period's start (one alert per period) and never replaces a known reset with a probe time.
 */
export async function recordUsedUp(tx: Db, input: ({ fundingSourceId: string } | { companyId: string }) & { text: string; at: Date; runStartedAt?: Date }, lastRealReset?: (window: string) => Promise<Date | null>): Promise<{ until: Date; known: boolean; since: Date; newPeriod: boolean } | null> {
  const limit = usedUpLimit(input.text);
  if (!limit) return null;
  const key: HoldKey = "fundingSourceId" in input ? { fundingSourceId: input.fundingSourceId } : { companyId: input.companyId };
  const src = await loadHold(tx, key, true);
  if (!src) return null;
  // BOS-4729: a refusal from a run that started on the account before its key or provider changed belongs to the old
  // account and must not mark the new one used up. Without a run start time, it cannot be tied to the new account.
  if (!isDefault(src) && src.accountChangedAt && (!input.runStartedAt || input.runStartedAt.getTime() < src.accountChangedAt.getTime())) return null;
  const at = input.at;
  // BOS-3741: a dead process's error ends in its stderr, which the agent's own session may be able to write. A limit
  // seen there still counts (the next probe will find out), but no reset time is read from it, and neither is the
  // account's real reset used for it: a made-up "weekly limit" would otherwise hold the account to the real weekly reset.
  const fromStderr = isAgentProcessExitedError(input.text);
  // A reset further off than the window the refusal names is not believed (a 5-hour limit resets within 5 hours, the
  // week within 7 days): the probe goes ahead instead of a hold that long. Other windows keep the 8-day ceiling.
  const stated = fromStderr ? null : parseLimitReset(input.text, at);
  const cap = windowCapMs(limit.window, input.text);
  const believed = stated && (cap === null || stated.getTime() - at.getTime() <= cap) ? stated : null;
  const parsed = believed ?? (fromStderr || !lastRealReset ? null : await lastRealReset(limit.window));
  const samePeriod = !!src.usedUpSince && !!src.usedUpUntil && (src.usedUpUntil > at || !src.usedUpResetKnown);
  const since = samePeriod ? src.usedUpSince! : at;
  let until = parsed ?? new Date(at.getTime() + probeGapMs(since, at));
  let known = !!parsed;
  if (!known && samePeriod && src.usedUpResetKnown && src.usedUpUntil! > at) {
    until = src.usedUpUntil!;
    known = true;
  }
  await updateHold(tx, key, { usedUpUntil: until, usedUpResetKnown: known, usedUpSince: since, usedUpWindow: limit.window });
  await refreshCardTimes(tx, key, until);
  return { until, known, since, newPeriod: !samePeriod };
}

/**
 * A run on the source (or, with no source, on the company's default login) finished cleanly: the hold is over. Only a
 * run started after the period began counts (one that was going all along proves nothing). The held wakes then start
 * spread out from now.
 *
 * BOS-3730: the refusal also left BOS-463's made-up "full" reading (status "rejected", reset an hour on), which held
 * routine work through the quota hold for the rest of that hour after a good probe. The clean run proves the account
 * has room, so a refused reading taken before it started is marked reset now. The row stays (it is history); a real
 * reading replaces it as before.
 */
export async function endUsedUpOnCleanRun(tx: Db, run: { fundingSourceId: string | null; companyId?: string | null; startedAt: Date }, at: Date): Promise<boolean> {
  const key: HoldKey | null = run.fundingSourceId ? { fundingSourceId: run.fundingSourceId } : run.companyId ? { companyId: run.companyId } : null;
  if (!key) return false;
  // BOS-4729: a clean run that started before the account changed proves nothing about the new account's hold.
  if ("fundingSourceId" in key) {
    const [src] = await tx.select({ accountChangedAt: fundingSources.accountChangedAt }).from(fundingSources).where(eq(fundingSources.id, key.fundingSourceId)).for("update");
    if (src?.accountChangedAt && run.startedAt.getTime() < src.accountChangedAt.getTime()) return false;
  }
  const ended = await updateHold(tx, key, { usedUpUntil: at, usedUpResetKnown: true, usedUpSince: null }, (c) => and(isNotNull(c.usedUpSince), lt(c.usedUpSince, run.startedAt)));
  if (ended && "fundingSourceId" in key) {
    await tx
      .update(quotaSamples)
      .set({ resetsAt: at })
      .where(and(eq(quotaSamples.fundingSourceId, key.fundingSourceId), eq(quotaSamples.status, "rejected"), gt(quotaSamples.resetsAt, at), lt(quotaSamples.observedAt, run.startedAt)));
  }
  return ended;
}

/**
 * A quota reading from the account itself shows room in the window that was used up: the hold is over early. Only a
 * reading of that same window counts (a 5-hour reading says nothing about the week), and never a refused one, so BOS-463's
 * made-up "full" reading (status "rejected", utilization 1) can't end it.
 */
export async function endUsedUpOnReading(tx: Db, fundingSourceId: string, samples: Array<{ window: string; utilization: number; status?: string | null }>, at: Date): Promise<boolean> {
  const [src] = await tx.select({ usedUpSince: fundingSources.usedUpSince, usedUpWindow: fundingSources.usedUpWindow }).from(fundingSources).where(eq(fundingSources.id, fundingSourceId));
  if (!src?.usedUpSince || !src.usedUpWindow || at <= src.usedUpSince) return false;
  const key = limitWindowKey(src.usedUpWindow.replace(/^the /, ""));
  const same = samples.filter((s) => s.window === key);
  if (!same.length || same.some((s) => s.utilization >= 1 || s.status === "rejected")) return false;
  await tx.update(fundingSources).set({ usedUpUntil: at, usedUpResetKnown: true, usedUpSince: null }).where(eq(fundingSources.id, fundingSourceId));
  return true;
}

/** The next try time a probe claimed at `t` writes: also how a run's end tells that the hold still stands as its own claim left it. */
const claimedUntil = (since: Date | null, t: Date) => new Date(t.getTime() + probeGapMs(since, t));

/** Moves the next try from `was` to `until`, on the hold and on its open cards; false when something else moved the hold first. */
async function moveNextTry(db: Db, key: HoldKey, was: Date, until: Date): Promise<boolean> {
  const moved = await updateHold(db, key, { usedUpUntil: until }, (c) => and(eq(c.usedUpUntil, was), eq(c.usedUpResetKnown, false)));
  if (moved) await refreshCardTimes(db, key, until);
  return moved;
}

/**
 * Takes the probe for a source whose probe time has passed: the new next try time for exactly one caller, null for the
 * rest. The run it starts must be stored with `startedAt` = `t`: that is how giveBackProbe knows the run was the probe.
 */
export async function claimProbe(db: Db, source: HoldTarget, t: Date): Promise<Date | null> {
  if (!source.usedUpUntil) return null;
  const until = claimedUntil(source.usedUpSince, t);
  return (await moveNextTry(db, keyOf(source), source.usedUpUntil, until)) ? until : null;
}

/** The claimed probe never started a run (runner offline): the try is due again at once, for any company on the account. */
export async function unclaimProbe(db: Db, source: HoldTarget, claimed: Date): Promise<boolean> {
  return source.usedUpUntil ? moveNextTry(db, keyOf(source), claimed, source.usedUpUntil) : false;
}

/**
 * BOS-4630: a probe that ended with no answer from the provider (lost, interrupted, cancelled, stopped, or an error that
 * is not a limit) must not cost the grown gap: only a refusal makes the wait longer. The next try comes PROBE_MS from
 * now at the latest, not at once, so a restart loop can't start run after run. A run that was not the probe, or a hold
 * that has moved on since, changes nothing.
 */
export async function giveBackProbe(tx: Db, key: HoldKey, startedAt: Date, at: Date): Promise<boolean> {
  const hold = await loadHold(tx, key);
  if (!hold?.usedUpSince || !hold.usedUpUntil || hold.usedUpResetKnown) return false;
  if (hold.usedUpUntil.getTime() !== claimedUntil(hold.usedUpSince, startedAt).getTime()) return false;
  const until = new Date(at.getTime() + PROBE_MS);
  return until < hold.usedUpUntil ? moveNextTry(tx, key, hold.usedUpUntil, until) : false;
}

/** The two ways a card names the next try (cardText and heldWords), with the time resetWords gives. */
const NEXT_TRY_PATTERN = "(tries one run on it|next tries it) at [A-Za-z]+ [0-9]+ [A-Za-z]+ [0-9]{2}:[0-9]{2} UTC";

/**
 * Puts the new next try time on the account's open cards, in every company, in place: no new alert and no wake, so it
 * stays one per period. The waiting-review lines (`items`) change too, or noteHeld would add each again at every new
 * time. One statement, so a line added to the card meanwhile is never lost.
 */
async function refreshCardTimes(db: Db, key: HoldKey, until: Date): Promise<void> {
  const cardKey = "companyId" in key ? `used-up%:${key.companyId}:${DEFAULT_LOGIN_ID}` : `used-up%:${key.fundingSourceId}`;
  const words = `\\1 at ${resetWords(until)}`;
  await db
    .update(decisions)
    .set({
      question: sql`regexp_replace(${decisions.question}, ${NEXT_TRY_PATTERN}, ${words}, 'g')`,
      context: sql`regexp_replace(${decisions.context}::text, ${NEXT_TRY_PATTERN}, ${words}, 'g')::jsonb`,
    })
    .where(and(eq(decisions.status, "open"), sql`${decisions.context}->'ladder'->>'groupBy' like ${cardKey}`));
}

type Source = typeof fundingSources.$inferSelect;

/**
 * The accounts a run of an agent paid from `source` may use: the owner's ranked Claude subscriptions that have a login
 * (the first always), the same list the scheduler's quota pick uses (BOS-383), else the source alone.
 */
export async function accountsFor(db: Db, source: Source): Promise<Source[]> {
  if (source.kind !== "subscription" || source.provider !== "anthropic" || source.fallbackRank == null) return [source];
  const rows = await db.select().from(fundingSources).where(and(eq(fundingSources.kind, "subscription"), eq(fundingSources.provider, "anthropic"), isNotNull(fundingSources.fallbackRank)));
  const pool = rows.sort((a, b) => (a.fallbackRank ?? 0) - (b.fallbackRank ?? 0)).filter((a, i) => i === 0 || a.secretId);
  return pool.length ? pool : [source];
}

export type UsedUpHold<T extends HoldTarget = HoldTarget> = { source: T; resetAt: Date; known: boolean };

/** The used-up account that holds every account `accounts` could use, or null when one of them has room. */
export function holdOf<T extends HoldTarget>(accounts: T[], t: Date): UsedUpHold<T> | null {
  let first: UsedUpHold<T> | null = null;
  for (const a of accounts) {
    const v = usedUpView(a, t);
    if (v.state === "free") return null;
    const resetAt = v.state === "held" ? v.resetAt : (a.usedUpUntil ?? t);
    const known = v.state === "held" && v.known;
    if (!first || resetAt < first.resetAt) first = { source: a, resetAt, known };
  }
  return first;
}

export function accountUsedUp(
  db: Db,
  deps: {
    now: () => Date;
    alert: (input: AlertInput) => Promise<{ id: string } | null>;
    /** Whether the company's CEO could run now (scheduler.ceoCanRun): the alert goes to the owner only when it can't. */
    ceoCanRun?: (companyId: string) => Promise<boolean>;
  },
) {
  /** The used-up account an agent's next run waits for, or null when it has an account with room. */
  async function holdFor(agentId: string, t = deps.now()): Promise<UsedUpHold | null> {
    // The agent's own setting is right here: it says where its NEXT run goes (served-account.ts).
    const [a] = await db.select({ fundingSourceId: agents.fundingSourceId, agentKind: agents.agentKind, companyId: agents.companyId }).from(agents).where(eq(agents.id, agentId));
    if (!a) return null;
    // BOS-3730: a Claude agent with no account runs on its company's default login, which has a hold of its own.
    if (onDefaultLogin(a)) {
      const login = await defaultLogin(db, a.companyId);
      return login?.usedUpUntil ? holdOf([login], t) : null;
    }
    if (!a.fundingSourceId) return null;
    const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, a.fundingSourceId));
    if (!source?.usedUpUntil && source?.fallbackRank == null) return null;
    return source ? holdOf(await accountsFor(db, source), t) : null;
  }

  /** The company's agents whose runs wait on this account: paid from it (or its ranked list) with no account that has room. */
  async function waitingAgents(companyId: string, sourceId: string, t: Date): Promise<number> {
    const rows = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt)));
    let n = 0;
    for (const r of rows) {
      const hold = await holdFor(r.id, t);
      if (!hold) continue;
      const src = hold.source;
      if (src.id === sourceId || (!isDefault(src) && (await accountsFor(db, src)).some((x) => x.id === sourceId))) n++;
    }
    return n;
  }

  function cardText(source: HoldTarget, hold: { until: Date; known: boolean }, waiting: number): string {
    if (waiting === 0) {
      const when0 = hold.known ? `until ${resetWords(hold.until)}` : `(${source.usedUpWindow ?? "its usage limit"}; no reset time given)`;
      return `${source.name} is used up ${when0}. No agents are waiting: new runs go to an account in the owner's list that has room. Nothing needs doing.`;
    }
    const who = `${waiting} agent${waiting === 1 ? " is" : "s are"} waiting.`;
    const when = hold.known ? `until ${resetWords(hold.until)}` : `(${source.usedUpWindow ?? "its usage limit"}), and it gave no reset time, so Boss Man tries one run on it at ${resetWords(hold.until)} and waits twice as long after each refused try, up to 12 hours`;
    // With no reset known the next try can be 12 hours off, so an account topped up before then needs a way to be tried now.
    const sooner = hold.known ? "" : " If the account has room again before then, press Run now on a held ticket in Ready or In progress: that tries it at once.";
    return `${source.name} is used up ${when}. ${who} Their work is held, not failed, and starts by itself after the reset; nothing on the agents needs fixing. To keep work going sooner, move agents to an account with room on the Agents page.${sooner}`;
  }

  async function alreadyTold(companyId: string, sourceId: string, since: Date): Promise<boolean> {
    const [row] = await db
      .select({ id: activity.id })
      .from(activity)
      .where(and(eq(activity.companyId, companyId), eq(activity.kind, USED_UP_ALERT_KIND), sql`${activity.detail}->>'fundingSourceId' = ${sourceId}`, sql`${activity.detail}->>'since' = ${since.toISOString()}`))
      .limit(1);
    return !!row;
  }

  async function raiseFor(companyId: string, source: HoldTarget, question: string, onCard?: "ceo" | "owner"): Promise<{ id: string } | null> {
    // To the CEO; to the owner only when no account has room for the CEO itself. A line for an open card goes on that card.
    const ceoCan = onCard ? onCard === "ceo" : deps.ceoCanRun ? await deps.ceoCanRun(companyId) : true;
    // An answered card keeps its key (alert-kinds.ts groupBy); free it so a later period's raise isn't swallowed by it.
    await db
      .update(decisions)
      .set({ dedupeKey: null })
      .where(and(sql`${decisions.dedupeKey} in (${`used-up:${companyId}:${source.id}`}, ${`used-up-owner:${companyId}:${source.id}`})`, sql`${decisions.status} <> 'open'`));
    return deps.alert({
      companyId,
      kind: ceoCan ? "account_used_up" : "account_used_up_owner",
      from: ceoCan ? "ceo" : "owner",
      why: ceoCan ? "a funding account is used up until its reset" : "a funding account is used up and the CEO can't run either",
      question,
      cause: { account: { fundingSourceId: source.id, name: source.name, window: source.usedUpWindow ?? undefined, resetsAt: source.usedUpResetKnown && source.usedUpUntil ? resetWords(source.usedUpUntil) : null }, usedUpSince: source.usedUpSince?.toISOString() },
      clearWhen: [{ kind: "accountRanOk", fundingSourceId: source.id }],
    });
  }

  return {
    holdFor,

    /**
     * After a run ended: when it opened (or continued) a used-up period on its source, each company with agents waiting
     * on that source gets one alert for the period, never one per run.
     */
    async afterRun(runId: string): Promise<number> {
      const [run] = await db.select({ fundingSourceId: runs.fundingSourceId, companyId: runs.companyId, outcome: runs.outcome, agentKind: agents.agentKind, startedAt: runs.startedAt }).from(runs).innerJoin(agents, eq(agents.id, runs.agentId)).where(eq(runs.id, runId));
      if (!run || !usedUpLimit(run.outcome)) return 0;
      // BOS-3730: a run with no funding source used its company's default login; only that company's agents wait on it.
      const onDefault = onDefaultLogin(run);
      if (!run.fundingSourceId && !onDefault) return 0;
      const source: HoldTarget | null = onDefault ? await defaultLogin(db, run.companyId) : await loadHold(db, { fundingSourceId: run.fundingSourceId! });
      if (!source?.usedUpSince || !source.usedUpUntil) return 0;
      // BOS-4729: a run that started before the account changed is the old account's refusal, not the new one's alert.
      if (!isDefault(source) && source.accountChangedAt && run.startedAt.getTime() < source.accountChangedAt.getTime()) return 0;
      const t = deps.now();
      const companySet = new Set<string>([run.companyId]);
      if (!isDefault(source)) for (const r of await db.selectDistinct({ companyId: agents.companyId }).from(agents).where(and(eq(agents.fundingSourceId, source.id), isNull(agents.retiredAt)))) companySet.add(r.companyId);
      let raised = 0;
      for (const companyId of companySet) {
        if (await alreadyTold(companyId, source.id, source.usedUpSince)) continue;
        const waiting = await waitingAgents(companyId, source.id, t);
        const question = cardText(source, { until: source.usedUpUntil, known: source.usedUpResetKnown }, waiting);
        // Recorded first: two runs ending together must not both raise.
        await record(db, { companyId, kind: USED_UP_ALERT_KIND, summary: question, detail: { fundingSourceId: source.id, since: source.usedUpSince.toISOString(), until: source.usedUpUntil.toISOString(), known: source.usedUpResetKnown, waiting }, at: t });
        if (await raiseFor(companyId, source, question)) raised++;
      }
      return raised;
    },

    /**
     * A stall or no-verdict sweep found work whose agent is held by a used-up account: its line goes on the account's card,
     * naming the account, never the agent. Once per line; when the period's card was already answered, nothing new is raised.
     */
    async noteHeld(companyId: string, hold: UsedUpHold, line: string): Promise<void> {
      const source = hold.source;
      const [open] = await db
        .select({ id: decisions.id, context: decisions.context })
        .from(decisions)
        .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->'ladder'->>'groupBy' in (${`used-up:${companyId}:${source.id}`}, ${`used-up-owner:${companyId}:${source.id}`})`))
        .limit(1);
      const items = ((open?.context as { items?: Array<{ question: string }> } | null)?.items ?? []).map((i) => i.question);
      if (open && items.includes(line)) return;
      if (!open && source.usedUpSince && (await alreadyTold(companyId, source.id, source.usedUpSince))) return;
      if (!open && source.usedUpSince) await record(db, { companyId, kind: USED_UP_ALERT_KIND, summary: line, detail: { fundingSourceId: source.id, since: source.usedUpSince.toISOString(), until: hold.resetAt.toISOString(), known: hold.known } });
      const onCard = open ? ((open.context as { decisionsKind?: string }).decisionsKind === "alert:account_used_up_owner" ? "owner" : "ceo") : undefined;
      await raiseFor(companyId, source, line, onCard);
    },
  };
}

/** The words a held line uses for the account and its reset. */
export function heldWords(hold: UsedUpHold): string {
  return hold.known ? `${hold.source.name} is used up until ${resetWords(hold.resetAt)}` : `${hold.source.name} is used up (no reset time given; Boss Man next tries it at ${resetWords(hold.resetAt)})`;
}
