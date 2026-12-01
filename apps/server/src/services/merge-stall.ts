// Merge stall alarm (BOS-1515, fix B3 of BOS-1511): the merge train says when it has stopped. On 14 Nov a ticket held to land
// alone kept two free seats empty for over half an hour, and nothing landed for 50 minutes, with nobody told.
//
// Two stalls, each read from the train's own clocks (merge-train.ts facts()), never from notes:
// - empty_seat: a seat has been free for EMPTY_SEAT_MS while a ticket that could take it waits (the restart seed wait excluded);
// - no_landing: nothing has landed for NO_LANDING_MS while tickets are in the train.
// The CEO is woken at once, once per stall (a "waiting" class wake, never dropped), with the live facts and the cause when it is
// known (a ticket held to land alone, with the ticket it clashed with and the files). The owner gets one notification if the
// stall still stands OWNER_AFTER_MS (fix A's 15 minutes) after the CEO was told; it is marked read when the stall clears.
//
// Trains live in memory on the server in charge, so this runs there (the sweep's pass). A restart rebuilds the train and resets
// its clocks: that errs toward fewer alarms, never more. Episodes are kept in settings (merge_stall:<projectId>:<cause>) so a
// stall is told once across passes; one whose project has no train any more is cleared.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { ageWords, ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { checkJobs, companies, notifications, projects, settings, tickets } from "../db/schema.js";
import { clashWords } from "./merge-line.js";
import { TRAIN_RESTACK_BACKOFF_MAX_MS, trainFacts, trainProjects, type TrainFacts } from "./merge-train.js";
import { OWNER_AFTER_MS } from "./priority-watch.js";
import { tellOnce, type Told } from "./tell-once.js";

export const MERGE_STALL_REASON = "merge line stalled";
export const EMPTY_SEAT_MS = 3 * 60_000;
export const NO_LANDING_MS = 45 * 60_000;

// - thrash (BOS-1604): members keep restacking sooner than a check can run (the train's thrashSince); told at once, since on
//   15 Nov such a loop ran for over an hour before anyone noticed, and no_landing waits 45 minutes.
export type StallCause = "empty_seat" | "no_landing" | "thrash";

/** Pure: the stalls standing now, each with when it began (its identity: a new start is a new stall, told again). */
export function stalls(f: TrainFacts, now: number, pause?: { on: boolean; floor: number }): Array<{ cause: StallCause; since: number }> {
  const out: Array<{ cause: StallCause; since: number }> = [];
  if (f.thrashSince !== null && f.seated.length > 0) out.push({ cause: "thrash", since: f.thrashSince });
  // R44 follow-up (BOS-1841): while new checks are paused on purpose, an empty seat or a quiet line is no stall, and the paused
  // time never counts: a stall told after the pause measures from when it ended (`floor`). Thrash is a fault, never paused.
  if (pause?.on) return out;
  const floor = pause?.floor ?? 0;
  if (f.emptySeatSince !== null && !f.seeding) {
    const since = Math.max(f.emptySeatSince, floor);
    if (now - since >= EMPTY_SEAT_MS) out.push({ cause: "empty_seat", since });
  }
  if (f.noLandingSince !== null && f.seated.length + f.waiting.length > 0) {
    const since = Math.max(f.noLandingSince, floor);
    if (now - since >= NO_LANDING_MS) out.push({ cause: "no_landing", since });
  }
  return out;
}

type Named = { ref: string | null; title: string; companyId: string };
const label = (n: Named | undefined, id: string) => n?.ref ?? (n ? `"${n.title}"` : id.slice(0, 8));

export type SeatPhase = { phase: string; ciSince: string | null; ciRunning: string[] };

/** The train in words for server_status: refs, held-alone clashes and the stall clocks as ISO times. */
export type MergeTrainStatus = {
  projectId: string;
  project: string;
  seats: number;
  seated: string[];
  /** BOS-2605: each seat's phase (the one function holderPhase, as in landingTurns), when its GitHub wait began and the GitHub jobs still running. */
  seatDetails: Array<{ ticket: string } & SeatPhase>;
  waiting: string[];
  heldAlone: Array<{ ticketId: string; ticket: string; clashWith: string[]; files: string[]; since: string | null; passed: number; holdsLine: boolean }>;
  emptySeatSince: string | null;
  lastLandingAt: string | null;
  noLandingSince: string | null;
  seeding: boolean;
  thrashSince: string | null;
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

async function names(db: Db, ids: string[]): Promise<Map<string, Named>> {
  if (!ids.length) return new Map();
  const rows = await db.select({ id: tickets.id, title: tickets.title, number: tickets.number, companyId: tickets.companyId, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(inArray(tickets.id, ids));
  return new Map(rows.map((r) => [r.id, { ref: ticketRef(r.prefix, r.number), title: r.title, companyId: r.companyId }]));
}

const idsOf = (f: TrainFacts) => [...new Set([...f.seated, ...f.waiting, ...f.heldAlone.flatMap((h) => h.clash?.with ?? [])])];

function inWords(f: TrainFacts, n: Map<string, Named>): MergeTrainStatus["heldAlone"] {
  return f.heldAlone.map((h) => ({
    ticketId: h.ticketId,
    ticket: label(n.get(h.ticketId), h.ticketId),
    clashWith: (h.clash?.with ?? []).map((id) => label(n.get(id), id)),
    files: h.clash?.files ?? [],
    since: iso(h.clash?.at ?? null),
    passed: h.passed,
    holdsLine: h.holdsLine,
  }));
}

/** server_status mergeTrain: each of the company's projects this server has a train for. Read only. */
export async function mergeTrainStatus(db: Db, companyId: string, facts: (projectId: string) => TrainFacts | null = trainFacts, seatInfo?: (ticketId: string) => SeatPhase | Promise<SeatPhase>): Promise<MergeTrainStatus[]> {
  const rows = await db.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.companyId, companyId));
  const out: MergeTrainStatus[] = [];
  for (const p of rows) {
    const f = facts(p.id);
    if (!f) continue;
    const n = await names(db, idsOf(f));
    out.push({
      projectId: p.id,
      project: p.name,
      seats: f.seats,
      seated: f.seated.map((id) => label(n.get(id), id)),
      seatDetails: await Promise.all(f.seated.map(async (id) => ({ ticket: label(n.get(id), id), ...((await seatInfo?.(id)) ?? { phase: "unknown", ciSince: null, ciRunning: [] }) }))),
      waiting: f.waiting.map((id) => label(n.get(id), id)),
      heldAlone: inWords(f, n),
      emptySeatSince: iso(f.emptySeatSince),
      lastLandingAt: iso(f.lastLandingAt),
      noLandingSince: iso(f.noLandingSince),
      seeding: f.seeding,
      thrashSince: iso(f.thrashSince),
    });
  }
  return out;
}

type Episode = { since: number; toldAt: string; ownerTold: boolean; ownerNotificationId: string | null };
const KEY = (projectId: string, cause: StallCause) => `merge_stall:${projectId}:${cause}`;

export function mergeStallService(
  db: Db,
  deps: {
    /** Wakes the company's CEO on the ticket, on a wake that is never dropped. */
    tellCeo: (input: { companyId: string; ticketId: string; note: string }) => Promise<Told>;
    notify: (input: { companyId: string; level: "note" | "flag" | "page"; title: string; body: string; link: string; kind?: "merge_stuck" }) => Promise<{ id: string; level: string } | null>;
    now?: () => Date;
    /** Where a tell that did not get through is logged (BOS-2632); it is tried again on the next pass. */
    log?: (message: string) => void;
    /** The trains to watch; the live ones by default (tests pass their own, on a fake clock). */
    trains?: () => Array<{ projectId: string; facts: TrainFacts }>;
    /** Whether new checks are paused on purpose now (the soft hold for a server update). */
    paused?: () => Promise<boolean>;
    /**
     * BOS-3192: whether the project's main is red now. A red main holds merges back on purpose (the fix goes first, and the
     * train is off while it is red), so it is treated like the pause: no empty-seat or no-landing stall, and its time not counted.
     */
    mainRed?: (projectId: string) => Promise<boolean>;
  },
) {
  // The last pass that saw the pause on: a stall told after the pause measures from here. Only a sweep that sees the pause refreshes
  // it, so up to one sweep interval of pause may still count. Lost on a restart, which errs to fewer alarms.
  let pauseFloor = 0;
  // BOS-3192: the same floor per project, for a red main. shortcut: lost on restart, which errs to fewer alarms, as pauseFloor.
  const redFloor = new Map<string, number>();
  const now = deps.now ?? (() => new Date());
  const trains = deps.trains ?? (() => trainProjects().flatMap((projectId) => {
    const facts = trainFacts(projectId);
    return facts ? [{ projectId, facts }] : [];
  }));

  async function clear(key: string, e: Episode | null, at: Date) {
    if (e?.ownerNotificationId) await db.update(notifications).set({ readAt: at }).where(and(eq(notifications.id, e.ownerNotificationId), isNull(notifications.readAt)));
    await db.delete(settings).where(eq(settings.key, key));
  }

  /** The stall in words, from the live facts: seats, who is seated and who waits, the cause, and the running check for a no-landing. */
  async function describe(cause: StallCause, f: TrainFacts, since: number, n: Map<string, Named>, at: number): Promise<string> {
    const who = (ids: string[]) => (ids.length ? ids.map((id) => label(n.get(id), id)).join(", ") : "none");
    const facts = `${f.seats} seat${f.seats === 1 ? "" : "s"}; seated: ${who(f.seated)}; waiting: ${who(f.waiting)}`;
    const heldText = (h: TrainFacts["heldAlone"][number]) =>
      `${label(n.get(h.ticketId), h.ticketId)} is held to land on main alone${h.clash ? `: it clashed with ${clashWords(h.clash.with.map((id) => label(n.get(id), id)), h.clash.files)}` : ""}${h.holdsLine ? `, and ${h.passed} ticket${h.passed === 1 ? " has" : "s have"} passed it, so it holds the line until the train ahead lands` : ""}`;
    const held = f.heldAlone.map(heldText);
    if (cause === "empty_seat") {
      const blocking = f.heldAlone.filter((h) => h.holdsLine).map(heldText);
      const why = blocking.length ? blocking.join("; ") : "no reason known: likely a fault, check server_status mergeTrain";
      return `Merge line stalled: a merge-train seat has been empty for ${ageWords(at - since)} while tickets wait (${facts}). Cause: ${why}.`;
    }
    if (cause === "thrash") {
      return `Merge line stalled: merge-train tickets have been restacking in a loop for ${ageWords(at - since)}, each going stale before its check could run (${facts}). Each now backs off up to ${Math.round(TRAIN_RESTACK_BACKOFF_MAX_MS / 60_000)} minutes between tries. Likely a fault in the train's idea of main: check server_status mergeTrain and the merge-line records (restacked rows); turning the merge train off in Settings → Server and runner → Limits and checks lands tickets one at a time meanwhile.`;
    }
    const running = f.seated.length
      ? await db.select({ ticketId: checkJobs.ticketId, startedAt: checkJobs.startedAt }).from(checkJobs).where(and(inArray(checkJobs.ticketId, f.seated), eq(checkJobs.kind, "merge"), eq(checkJobs.state, "running")))
      : [];
    const checks = running.length ? `Running now: ${running.map((r) => `${label(n.get(r.ticketId!), r.ticketId!)}'s merge check, for ${r.startedAt ? ageWords(at - r.startedAt.getTime()) : "an unknown time"}`).join("; ")} (a long check, not a stall, if it is still working).` : "No merge check is running.";
    const why = held.length ? ` ${held.join("; ")}.` : "";
    return `Merge line stalled: nothing has landed for ${ageWords(at - since)} while tickets are in the merge train (${facts}). ${checks}${why}`;
  }

  return {
    /** One pass (the sweep calls it every minute). Errors in one project don't stop the others. */
    async run(): Promise<{ told: number; ownerTold: number; cleared: number }> {
      const t = now();
      const at = t.getTime();
      const out = { told: 0, ownerTold: 0, cleared: 0 };
      const live = trains();
      const standing = new Map<string, { projectId: string; facts: TrainFacts; cause: StallCause; since: number }>();
      // BOS-1841: a deliberate pause on new checks (the soft hold) raises no empty-seat or no-landing stall, and its time is not counted.
      const paused = deps.paused ? await deps.paused().catch(() => false) : false;
      if (paused) pauseFloor = at;
      const raw = new Map<string, number>();
      // Projects whose empty-seat and no-landing stalls are on hold this pass: all while paused, else those with a red main.
      const held = new Set<string>();
      for (const { projectId, facts } of live) {
        const red = deps.mainRed ? await deps.mainRed(projectId).catch(() => false) : false;
        if (red) redFloor.set(projectId, at);
        if (paused || red) held.add(projectId);
        const pause = { on: paused || red, floor: Math.max(pauseFloor, redFloor.get(projectId) ?? 0) };
        for (const s of stalls(facts, at)) raw.set(KEY(projectId, s.cause), s.since);
        for (const s of stalls(facts, at, pause)) standing.set(KEY(projectId, s.cause), { projectId, facts, ...s });
      }
      // Episodes that no longer stand (cleared, a new start, or no train any more) go, with the owner's notification.
      const kept = await db.select({ key: settings.key, value: settings.value }).from(settings).where(sql`${settings.key} like 'merge_stall:%'`);
      const episodes = new Map<string, Episode>();
      for (const row of kept) {
        const e = row.value as Episode | null;
        const s = standing.get(row.key);
        // An episode raised before the pause stays as it is: not cleared during it, and not re-told after it for the same start.
        const pausable = row.key.endsWith(":empty_seat") || row.key.endsWith(":no_landing");
        const keyProject = row.key.slice("merge_stall:".length, row.key.lastIndexOf(":"));
        if (e && pausable && (paused || held.has(keyProject) || raw.get(row.key) === e.since)) {
          episodes.set(row.key, e);
          if (s) s.since = e.since;
          continue;
        }
        if (s && e && e.since === s.since) {
          episodes.set(row.key, e);
          continue;
        }
        await clear(row.key, e, t).catch(() => undefined);
        out.cleared++;
      }
      for (const [key, s] of standing) {
        try {
          const n = await names(db, idsOf(s.facts));
          // The CEO is woken on a ticket: the one holding the line, else the first waiting, else the head.
          const on = s.facts.heldAlone.find((h) => h.holdsLine)?.ticketId ?? s.facts.waiting[0] ?? s.facts.seated[0];
          const companyId = on ? n.get(on)?.companyId : undefined;
          if (!on || !companyId) continue;
          let e = episodes.get(key) ?? null;
          if (!e) {
            const note = `${await describe(s.cause, s.facts, s.since, n, at)} Get the line moving (send back or move the ticket in the way), or say why it is right to wait.`;
            // BOS-2632: no episode is saved until the CEO's wake got through, so a failed one is logged and tried again next pass.
            if (!(await tellOnce(`merge stall CEO ${key}`, () => deps.tellCeo({ companyId, ticketId: on, note }), deps.log))) continue;
            e = { since: s.since, toldAt: t.toISOString(), ownerTold: false, ownerNotificationId: null };
            out.told++;
          } else if (!e.ownerTold && at - new Date(e.toldAt).getTime() >= OWNER_AFTER_MS) {
            const body = `${await describe(s.cause, s.facts, s.since, n, at)} The CEO was told ${ageWords(at - new Date(e.toldAt).getTime())} ago and it has not moved.`;
            const sent = await tellOnce(`merge stall owner ${key}`, () => deps.notify({ companyId, level: "flag", title: s.cause === "empty_seat" ? "The merge line has an empty seat it isn't using" : s.cause === "thrash" ? "The merge line is stuck in a loop" : "Nothing has merged for a long time", body, link: `#/merge-queue/${companyId}`, kind: "merge_stuck" }), deps.log);
            if (!sent) continue;
            e = { ...e, ownerTold: true, ownerNotificationId: sent };
            out.ownerTold++;
          } else continue;
          await db.insert(settings).values({ key, value: e }).onConflictDoUpdate({ target: settings.key, set: { value: e } });
        } catch {
          // An alarm must never stop the line, nor the other projects' alarms.
        }
      }
      return out;
    },
  };
}
