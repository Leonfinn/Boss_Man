// Merge stall alarm (BOS-1515, fix B3 of BOS-1511): the merge train says when it has stopped. On 14 Nov a ticket held to land
// alone kept two free seats empty for over half an hour, and nothing landed for 50 minutes, with nobody told.
//
// Two stalls, each read from the train's own clocks (merge-train.ts facts()), never from notes:
// - empty_seat: a seat has been free for EMPTY_SEAT_MS while a ticket that could take it waits (the restart seed wait excluded);
// - no_landing: nothing has landed for NO_LANDING_MS while tickets are in the train.
// BOS-3247 (DR-085): a stall is raised as a fault on the stuck-work ledger (kind merge-line-stalled), once while it stands, with
// the live facts and the cause when it is known (a ticket held to land alone, with the ticket it clashed with and the files). Its
// fixer is the CEO and it reaches the owner only through a fault that blocks them (a ledger rule), not by this alarm's own 15-minute
// page. Only empty_seat and thrash are raised from here: the 45-minute no_landing stall is the ledger's stored `no-landing` kind.
//
// Trains live in memory on the server in charge, so this runs there (the sweep's pass). A restart rebuilds the train and resets
// its clocks: that errs toward fewer alarms, never more. The fault closes itself (clearWhen mergeStallGone) when the train no
// longer has the stall.
import { eq, inArray } from "drizzle-orm";
import { ageWords, ticketRef } from "@boss-man/shared";
import { and } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { checkJobs, companies, projects, tickets } from "../db/schema.js";
import { clashWords } from "./merge-line.js";
import { TRAIN_RESTACK_BACKOFF_MAX_MS, trainFacts, trainProjects, type TrainFacts } from "./merge-train.js";

export const MERGE_STALL_REASON = "merge queue stalled";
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

const KEY = (projectId: string, cause: StallCause) => `merge_stall:${projectId}:${cause}`;

export function mergeStallService(
  db: Db,
  deps: {
    /**
     * BOS-3247: raises the stall as a ledger fault (kind merge-line-stalled, key merge-stall:<project>:<cause>), once while it
     * stands; null when the ledger took nothing (the hourly cap). Replaces the CEO wake and the owner's page of BOS-1515.
     */
    fault: (input: { companyId: string; projectId: string; ticketId: string; cause: StallCause; words: string }) => Promise<unknown>;
    now?: () => Date;
    /** Where a fault that did not go through is logged; it is tried again on the next pass. */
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

  /** The stall in words, from the live facts: merge slots, who holds one and who waits, the cause, and the running check for a no-landing. */
  async function describe(cause: StallCause, f: TrainFacts, since: number, n: Map<string, Named>, at: number): Promise<string> {
    const who = (ids: string[]) => (ids.length ? ids.map((id) => label(n.get(id), id)).join(", ") : "none");
    const facts = `${f.seats} merge slot${f.seats === 1 ? "" : "s"}; holding: ${who(f.seated)}; waiting: ${who(f.waiting)}`;
    const heldText = (h: TrainFacts["heldAlone"][number]) =>
      `${label(n.get(h.ticketId), h.ticketId)} is held to land on main alone${h.clash ? `: it clashed with ${clashWords(h.clash.with.map((id) => label(n.get(id), id)), h.clash.files)}` : ""}${h.holdsLine ? `, and ${h.passed} ticket${h.passed === 1 ? " has" : "s have"} passed it, so it holds the line until the tickets ahead of it in the merge queue land` : ""}`;
    const held = f.heldAlone.map(heldText);
    if (cause === "empty_seat") {
      const blocking = f.heldAlone.filter((h) => h.holdsLine).map(heldText);
      const why = blocking.length ? blocking.join("; ") : "no reason known: likely a fault, check the merge queue records";
      return `Merge queue stalled: a merge slot has been empty for ${ageWords(at - since)} while tickets wait (${facts}). Cause: ${why}.`;
    }
    if (cause === "thrash") {
      return `Merge queue stalled: tickets in the merge queue have been restacking in a loop for ${ageWords(at - since)}, each going stale before its check could run (${facts}). Each now backs off up to ${Math.round(TRAIN_RESTACK_BACKOFF_MAX_MS / 60_000)} minutes between tries. Likely a fault in the queue's idea of main: check the merge queue records (restacked rows); turning off "Merge approved work in the order it was approved" in Settings → Server and runner → Limits and checks lands tickets one at a time meanwhile.`;
    }
    const running = f.seated.length
      ? await db.select({ ticketId: checkJobs.ticketId, startedAt: checkJobs.startedAt }).from(checkJobs).where(and(inArray(checkJobs.ticketId, f.seated), eq(checkJobs.kind, "merge"), eq(checkJobs.state, "running")))
      : [];
    const checks = running.length ? `Running now: ${running.map((r) => `${label(n.get(r.ticketId!), r.ticketId!)}'s merge check, for ${r.startedAt ? ageWords(at - r.startedAt.getTime()) : "an unknown time"}`).join("; ")} (a long check, not a stall, if it is still working).` : "No merge check is running.";
    const why = held.length ? ` ${held.join("; ")}.` : "";
    return `Merge queue stalled: nothing has landed for ${ageWords(at - since)} while tickets are in the merge queue (${facts}). ${checks}${why}`;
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
      for (const { projectId, facts } of live) {
        const red = deps.mainRed ? await deps.mainRed(projectId).catch(() => false) : false;
        if (red) redFloor.set(projectId, at);
        const pause = { on: paused || red, floor: Math.max(pauseFloor, redFloor.get(projectId) ?? 0) };
        for (const s of stalls(facts, at, pause)) standing.set(KEY(projectId, s.cause), { projectId, facts, ...s });
      }
      // BOS-3247: a stall is a fault now. One card per project and cause on the ledger's ladder (the fixer is the CEO, the owner
      // only through a fault that blocks them), told once while it stands and closed by `mergeStallGone` when the train no longer
      // has it. The 45-minute no-landing stall is the ledger's stored `no-landing` kind (its clock lived here, in the train's
      // memory, and a takeover reset it), so it is not raised from here any more.
      for (const [, s] of standing) {
        if (s.cause === "no_landing") continue;
        try {
          const n = await names(db, idsOf(s.facts));
          // The fault is about a ticket: the one holding the line, else the first waiting, else the head.
          const on = s.facts.heldAlone.find((h) => h.holdsLine)?.ticketId ?? s.facts.waiting[0] ?? s.facts.seated[0];
          const companyId = on ? n.get(on)?.companyId : undefined;
          if (!on || !companyId) continue;
          const words = `${await describe(s.cause, s.facts, s.since, n, at)} Get the line moving (send back or move the ticket in the way), or say why it is right to wait.`;
          if (await deps.fault({ companyId, projectId: s.projectId, ticketId: on, cause: s.cause, words })) out.told++;
        } catch (err) {
          // An alarm must never stop the line, nor the other projects' alarms; say so in the log so a broken one does not vanish.
          deps.log?.(`merge stall fault ${s.projectId}/${s.cause} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return out;
    },
  };
}

/** Whether the live train of a project still has this stall (merge-stall's own test, no pause applied): the fault's closer reads it. */
export function stallStanding(projectId: string, cause: string, at: number, facts: (projectId: string) => TrainFacts | null = trainFacts): boolean {
  const f = facts(projectId);
  return !!f && stalls(f, at).some((s) => s.cause === cause);
}
