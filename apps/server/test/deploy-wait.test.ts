// BOS-420: an approved server update waits for a quiet machine, holds work back softly while it waits and
// through the standby window, asks the owner once per deadline, and survives a restart.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import type { Db } from "../src/db/client.js";
import { companies, decisions, projects, settings, tickets } from "../src/db/schema.js";
import { CANCEL_UPDATE, UPDATE_NOW_ANYWAY } from "../src/services/decisions.js";
import { DEPLOY_WAIT_KEY, deployWaitService, type DeployWaitDeps } from "../src/services/deploy-wait.js";
import { selfDeployService, type DeployStatus, type Headroom } from "../src/services/self-deploy.js";

const MIN = 60_000;
/** The card's first option for a wait that began at t0 (10:00): BOS-4330, it names the wait's real end, 60 minutes on. */
const KEEP_TO_THE_END = "Keep waiting until 11:00 UTC";
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const ID = "11111111-1111-4111-8111-111111111111";

let db: Db;
let close: () => Promise<void>;
let t0: number;
let offset: number;
const clock = () => new Date(t0 + offset);

/** A world the service reads: the host's memory report, checks, runs, the host's status and what it offers. */
function world() {
  const w = {
    headroom: { version: 1, writtenAt: "", availableMb: 8000, needMb: 4096 } as Headroom | null,
    headroomAgeMs: 10_000,
    checks: 0,
    ciWaiting: 0,
    runs: 0,
    status: null as DeployStatus | null,
    tip: B,
    deployed: A,
    trialUntil: null as string | null,
    runnerCard: false,
    drain: false,
    inbox: null as { id: string; override: boolean } | null,
    sent: [] as { id: string; override: boolean }[],
    notes: [] as { level: string; title: string }[],
    released: 0,
    sendFails: false,
  };
  const deps: DeployWaitDeps = {
    headroom: async () => (w.headroom ? { ...w.headroom, writtenAt: new Date(clock().getTime() - w.headroomAgeMs).toISOString() } : null),
    checksRunning: async () => w.checks,
    ciWaiting: async () => w.ciWaiting,
    openRuns: async () => w.runs,
    send: async (_ctx, id, opts) => {
      if (w.sendFails) throw new Error("disk full");
      w.sent.push({ id, override: !!opts.override });
      w.inbox = { id, override: !!opts.override };
    },
    takeBack: async (id) => {
      if (w.inbox?.id !== id) return false;
      w.inbox = null;
      return true;
    },
    requestWaiting: async (id) => w.inbox?.id === id,
    status: async () => w.status,
    available: async () => ({ checkedAt: "", deployed: w.deployed, tip: w.tip, commits: [], paths: [], infraPaths: [], runnerChanged: false, changedServices: [], pendingServices: [] }),
    trialUntil: async () => w.trialUntil,
    runnerCardOpen: async () => w.runnerCard,
    drainOn: async () => w.drain,
    notify: async (n) => void w.notes.push({ level: n.level, title: n.title }),
    released: () => void w.released++,
    now: clock,
  };
  /** The host takes the request and reports how it went. */
  const host = (result: DeployStatus["result"]) => {
    w.inbox = null;
    w.status = { id: ID, target: "server", result, message: result, from_commit: A, to_commit: B, started: clock().toISOString(), ended: result === "running" ? "" : clock().toISOString(), backup: "" };
  };
  return { w, deps, host };
}

const cards = () => db.select().from(decisions).where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'deploy_wait'`));

beforeEach(async () => {
  ({ db, close } = await openPglite());
  await db.insert(companies).values({ name: "Home" });
  t0 = Date.parse("2026-11-07T10:00:00Z");
  offset = 0;
});
afterEach(async () => close());

describe("deploy wait (BOS-420)", () => {
  it("a quiet machine never waits: the request goes at once", async () => {
    const { w, deps } = world();
    const svc = deployWaitService(db, deps);
    const r = await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    expect(r.phase).toBe("sent");
    expect(w.sent).toEqual([{ id: ID, override: false }]);
    expect(w.notes).toEqual([]);
  });

  it("waits while a merge check runs or memory is short, and sends when both clear", async () => {
    const { w, deps } = world();
    w.checks = 2;
    w.headroom = { version: 1, writtenAt: "", availableMb: 2048, needMb: 4096 };
    const svc = deployWaitService(db, deps);
    const r = await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    expect(r.phase).toBe("waiting");
    expect(r.quiet?.why.join("; ")).toMatch(/2 merge checks are running/);
    expect(r.quiet?.why.join("; ")).toMatch(/2\.0 GB of memory is free and the update needs 4\.0 GB/);
    expect(w.sent).toEqual([]);
    expect(w.notes[0]?.title).toMatch(/waiting for a quiet machine/);
    expect((await svc.softHold()).on).toBe(true);

    w.checks = 0;
    offset += 15_000;
    expect((await svc.step())?.phase).toBe("waiting"); // memory still short
    w.headroom = { version: 1, writtenAt: "", availableMb: 6000, needMb: 4096 };
    offset += 15_000;
    expect((await svc.step())?.phase).toBe("sent");
    expect(w.sent).toEqual([{ id: ID, override: false }]);
  });

  // BOS-3116: merges waiting on GitHub CI use no machine, so they are read for the owner's line but never hold the update.
  it("counts merges waiting on GitHub CI beside the running checks, without holding the update", async () => {
    const { w, deps } = world();
    w.ciWaiting = 5;
    const svc = deployWaitService(db, deps);
    const r = await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    // The machine is still quiet: the update goes at once, even with five merges waiting on GitHub.
    expect(r.phase).toBe("sent");
    expect(w.sent).toEqual([{ id: ID, override: false }]);
    expect(r.quiet?.ciWaiting).toBe(5);
    // Never a reason to wait: the quiet line's why names no GitHub wait.
    expect(r.quiet?.why).toEqual([]);
  });

  it("too many runs is not quiet; the cap is the same number", async () => {
    const { w, deps } = world();
    w.runs = 5;
    const svc = deployWaitService(db, deps);
    expect((await svc.begin({ decisionId: ID, commit: B, fromCommit: A })).phase).toBe("waiting");
    expect(await svc.softHold()).toMatchObject({ on: true, phase: "waiting", maxRuns: 3 });
    w.runs = 3;
    expect((await svc.step())?.phase).toBe("sent");
  });

  it("a stale host report counts as not quiet; a missing one (older deployer) skips only the memory test", async () => {
    const { w, deps } = world();
    w.headroomAgeMs = 10 * MIN;
    const svc = deployWaitService(db, deps);
    const r = await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    expect(r.phase).toBe("waiting");
    expect(r.quiet?.why[0]).toMatch(/hasn't reported for 10 min/);
    w.headroom = null;
    const s = await svc.step();
    expect(s?.phase).toBe("sent");
    expect((await svc.get())?.quiet?.memoryUnknown).toBe(true);
  });

  it("after 30 minutes the owner gets one card, and a restart neither resets the wait nor asks twice", async () => {
    const { w, deps } = world();
    w.checks = 1;
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    offset += 29 * MIN;
    await svc.step();
    expect(await cards()).toHaveLength(0);
    offset += 2 * MIN;
    await svc.step();
    await svc.step();
    const [card] = await cards();
    expect(card?.options).toEqual([KEEP_TO_THE_END, UPDATE_NOW_ANYWAY, CANCEL_UPDATE]);
    expect(card?.question).toMatch(/1 merge check is running/);
    // A restart: a new service on the same database keeps the wait and its deadline, and raises no second card.
    const again = deployWaitService(db, deps);
    const kept = await again.get();
    expect(kept?.phase).toBe("waiting");
    expect(kept?.deadline).toBe(new Date(t0 + 30 * MIN).toISOString());
    await again.step();
    expect(await cards()).toHaveLength(1);
  });

  it("keep waiting moves the deadline on and earns a new card at the next one", async () => {
    const { w, deps } = world();
    w.checks = 1;
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    offset += 31 * MIN;
    await svc.step();
    await svc.answered(KEEP_TO_THE_END);
    await db.update(decisions).set({ status: "answered" }).where(sql`${decisions.context}->>'type' = 'deploy_wait'`);
    expect((await svc.get())?.deadline).toBe(new Date(t0 + 61 * MIN).toISOString());
    offset += 10 * MIN;
    await svc.step();
    expect(await cards()).toHaveLength(0);
    // BOS-2058: the wait now has its own end at 60 minutes, which comes before the second card's deadline (61): with only a
    // check in the way and memory fine, the update goes ahead by itself instead of asking again.
    offset += 25 * MIN;
    await svc.step();
    expect(await cards()).toHaveLength(0);
    expect(w.sent).toEqual([{ id: ID, override: true }]);
  });

  it("BOS-2058: a wait with only checks and runs in the way goes ahead at 60 minutes; the CEO was woken once at 30, the owner never", async () => {
    const { w, deps } = world();
    const woken: string[] = [];
    deps.wakeCeo = async (note) => void woken.push(note);
    w.checks = 1;
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    offset += 29 * MIN;
    await svc.step();
    expect(woken).toEqual([]);
    offset += 2 * MIN;
    await svc.step();
    await svc.step();
    expect(woken).toHaveLength(1);
    expect(woken[0]).toMatch(/waited 31 minutes.*goes ahead by itself at 11:00 UTC/);
    offset += 30 * MIN;
    expect((await svc.step())?.phase).toBe("sent");
    expect(w.sent).toEqual([{ id: ID, override: true }]);
    expect(w.notes.at(-1)).toMatchObject({ level: "note", title: expect.stringMatching(/is going ahead/) });
  });

  it("BOS-2058: at its end with memory really short the wait gives up and lifts, and the CEO is told", async () => {
    const { w, deps } = world();
    const told: string[] = [];
    deps.tellCeo = async (note) => void told.push(note);
    w.checks = 1;
    w.headroom = { version: 1, writtenAt: "", availableMb: 2048, needMb: 4096 };
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    offset += 61 * MIN;
    expect(await svc.step()).toBeNull();
    expect(w.sent).toEqual([]);
    expect((await svc.softHold()).on).toBe(false);
    expect(told[0]).toMatch(/was not sent: it waited 60 minutes.*short of memory/);
  });

  it("update now anyway sends with the override, past the host's memory floor", async () => {
    const { w, deps } = world();
    w.headroom = { version: 1, writtenAt: "", availableMb: 1000, needMb: 4096 };
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    await svc.answered(UPDATE_NOW_ANYWAY);
    expect(w.sent).toEqual([{ id: ID, override: true }]);
    expect((await svc.get())?.phase).toBe("sent");
  });

  it("a leaking live server: the card says the server itself is the shortage and recommends updating now (7 Nov)", async () => {
    const { w, deps } = world();
    // 7 Nov: the live server uses 17.5 GB, 9 GB is free; a fresh second server needs 4 GB (+ 3 GB build + 1 GB margin).
    w.headroom = { version: 1, writtenAt: "", availableMb: 9216, needMb: 9500, newServerMb: 4096, liveServerMb: 17920 };
    const svc = deployWaitService(db, deps);
    const r = await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    expect(r.phase).toBe("waiting"); // still not sent by itself: only the owner decides to go short
    expect(r.quiet?.serverIsShortage).toEqual({ liveMb: 17920, freshMb: 4096 });
    expect(r.quiet?.why[0]).toMatch(/mostly because the running server itself uses 17\.5 GB where a freshly started one needs about 4\.0 GB/);
    offset += 31 * MIN;
    await svc.step();
    const [card] = await cards();
    expect(card?.options).toEqual([KEEP_TO_THE_END, UPDATE_NOW_ANYWAY, CANCEL_UPDATE]);
    expect(card?.recommendedOption).toBe(UPDATE_NOW_ANYWAY);
    expect(card?.question).toMatch(/waiting won't free the memory; the update replaces it/);
    // BOS-3855: the Why line replaces the old "(recommended)" in the question, so the card says it once.
    expect(card?.question).not.toMatch(/\(recommended\)/);
    // BOS-3643: one name, "trial", for the time the old copy is kept.
    expect(card?.question).toContain("(the old copy stops when the trial ends). Keep waiting, update now, or cancel the update?");
    expect(card?.recommendedWhy).toBe("waiting won't free the memory, because the running server is what uses it; the update replaces it");
  });

  it("short memory that a fresh server wouldn't fix keeps 'keep waiting' as the recommendation", async () => {
    const { w, deps } = world();
    // The live server is a little over a fresh one, but that alone wouldn't make room: something else uses the memory.
    w.headroom = { version: 1, writtenAt: "", availableMb: 2048, needMb: 8192, newServerMb: 4096, liveServerMb: 5000 };
    const svc = deployWaitService(db, deps);
    const r = await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    expect(r.quiet?.serverIsShortage).toBeUndefined();
    expect(r.quiet?.why[0]).not.toMatch(/running server itself/);
    offset += 31 * MIN;
    await svc.step();
    const [card] = await cards();
    expect(card?.recommendedOption).toBe(KEEP_TO_THE_END);
    expect(card?.question).not.toMatch(/recommended/);
    expect(card?.recommendedWhy).toBe("the safe choice. Boss Man stays on the version it runs now, and updating while the machine is busy could fail");
  });

  it("a request the host holds for memory is asked about after 30 minutes, and update now swaps it for an override", async () => {
    const { w, deps } = world();
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    w.headroom = { version: 1, writtenAt: "", availableMb: 1000, needMb: 4096, holding: "low memory" };
    offset += 31 * MIN;
    await svc.step();
    const [card] = await cards();
    expect(card?.question).toMatch(/holding it because memory is short/);
    await svc.answered(UPDATE_NOW_ANYWAY);
    expect(w.sent).toEqual([{ id: ID, override: false }, { id: ID, override: true }]);
    expect(w.inbox).toEqual({ id: ID, override: true });
  });

  it("update now never sends twice once the host has taken the request", async () => {
    const { w, deps, host } = world();
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    host("running");
    await svc.answered(UPDATE_NOW_ANYWAY);
    expect(w.sent).toHaveLength(1);
  });

  it("cancel ends the wait and takes back our own request; once the host has it, it is too late", async () => {
    const { w, deps, host } = world();
    w.checks = 1;
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    expect(await svc.cancel()).toEqual({ cancelled: true });
    expect(await svc.get()).toBeNull();
    expect(w.released).toBe(1);
    expect(w.notes.at(-1)?.title).toMatch(/cancelled/);

    w.checks = 0;
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A }); // quiet: sent at once
    expect(await svc.cancel()).toEqual({ cancelled: true });
    expect(w.inbox).toBeNull(); // taken back before the host saw it

    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    host("running");
    expect(await svc.cancel()).toEqual({ cancelled: false, tooLate: true });
    expect((await svc.get())?.phase).toBe("sent");
  });

  it("holds through the standby window, hands over to the runner drain, then lifts", async () => {
    const { w, deps, host } = world();
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    host("running");
    expect((await svc.step())?.phase).toBe("sent");
    host("deployed");
    w.trialUntil = new Date(t0 + 17 * MIN).toISOString();
    expect((await svc.step())?.phase).toBe("window");
    expect((await svc.softHold()).on).toBe(true);
    offset += 10 * MIN;
    expect((await svc.step())?.phase).toBe("window");
    offset += 8 * MIN;
    w.runnerCard = true; // the release changed runner files: the runner update is offered
    expect((await svc.step())?.phase).toBe("handover");
    expect((await svc.softHold()).on).toBe(true);
    w.drain = true; // the owner said Update runners: the full hold takes over
    expect(await svc.step()).toBeNull();
    expect((await svc.softHold()).on).toBe(false);
    expect(w.released).toBe(1);
  });

  it("without runner changes the hold lifts when the window ends; a single server (no window) lifts on deployed", async () => {
    const { w, deps, host } = world();
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    host("deployed");
    w.trialUntil = new Date(t0 + 17 * MIN).toISOString();
    await svc.step();
    offset += 18 * MIN;
    expect(await svc.step()).toBeNull();

    w.status = null;
    w.trialUntil = null;
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    host("deployed");
    expect(await svc.step()).toBeNull();
  });

  it("a handover the owner puts off lifts after 30 minutes at the most", async () => {
    const { w, deps, host } = world();
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    host("deployed");
    w.trialUntil = new Date(t0 + MIN).toISOString();
    await svc.step();
    offset += 2 * MIN;
    w.runnerCard = true;
    expect((await svc.step())?.phase).toBe("handover");
    offset += 29 * MIN;
    expect((await svc.step())?.phase).toBe("handover");
    offset += 2 * MIN;
    expect(await svc.step()).toBeNull();
  });

  it("a switch-back or a refusal ends the wait without a second notification", async () => {
    const { w, deps, host } = world();
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    host("deployed");
    w.trialUntil = new Date(t0 + 17 * MIN).toISOString();
    await svc.step();
    host("rolled_back");
    expect(await svc.step()).toBeNull();
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    host("rejected");
    expect(await svc.step()).toBeNull();
    expect(w.notes).toEqual([]); // self-deploy reports how a deploy ended
  });

  // BOS-1805 (18 Nov 14:37): this used to end the wait with a quiet "main moved on" note, so the owner's "Deploy" was
  // never sent and the live server stayed where it was. Since BOS-753 the host deploys the newest checked commit on main
  // from the approved one, which is what the card promises, so the approval stands.
  it("main moving on while it waits keeps the approval, and it is sent once the machine is quiet", async () => {
    const { w, deps } = world();
    w.checks = 1;
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    w.tip = C;
    expect((await svc.step())?.phase).toBe("waiting");
    expect(w.notes.some((n) => /main moved on/.test(n.title))).toBe(false);
    w.checks = 0;
    expect((await svc.step())?.phase).toBe("sent");
    expect(w.sent).toEqual([{ id: ID, override: false }]);
  });

  describe("R59 (BOS-2571): every end without a host report is written onto the update's card", () => {
    const ID2 = "22222222-2222-4222-8222-222222222222";
    const seedCard = async (id: string) => {
      const [co] = await db.select().from(companies);
      await db.insert(decisions).values({ id, companyId: co!.id, kind: "question", tier: "owner", question: "u", options: ["Done"], recommendedOption: "Done", status: "answered", answeredAt: clock(), context: { type: "self_deploy", target: "server", commit: B, changes: [] } as never });
    };
    const endOf = async (id: string) => ((await db.select().from(decisions).where(eq(decisions.id, id)))[0]!.context as { result?: { result: string; message: string; by?: string } }).result;

    it("cancel while waiting writes 'cancelled'", async () => {
      const { w, deps } = world();
      w.checks = 1;
      await seedCard(ID);
      const svc = deployWaitService(db, deps);
      await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
      await svc.cancel();
      expect(await endOf(ID)).toMatchObject({ result: "cancelled" });
    });

    it("cancel after send, once the request is taken back, writes 'cancelled'; too late writes nothing", async () => {
      const { deps, host } = world();
      await seedCard(ID);
      await seedCard(ID2);
      const svc = deployWaitService(db, deps);
      await svc.begin({ decisionId: ID, commit: B, fromCommit: A }); // quiet: sent at once
      await svc.cancel();
      expect(await endOf(ID)).toMatchObject({ result: "cancelled" });
      await svc.begin({ decisionId: ID2, commit: B, fromCommit: A });
      host("running");
      expect(await svc.cancel()).toMatchObject({ tooLate: true });
      expect(await endOf(ID2)).toBeUndefined();
    });

    it("a wait that ends unsent (memory short) writes 'not_sent'", async () => {
      const { w, deps } = world();
      w.checks = 1;
      w.headroom = { version: 1, writtenAt: "", availableMb: 2048, needMb: 4096 };
      await seedCard(ID);
      const svc = deployWaitService(db, deps);
      await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
      offset += 61 * MIN;
      await svc.step();
      expect(await endOf(ID)).toMatchObject({ result: "not_sent" });
    });

    it("a newer approval replacing the waiting one writes 'replaced' with the new card's id; a host result is never overwritten", async () => {
      const { w, deps } = world();
      w.checks = 1;
      await seedCard(ID);
      await seedCard(ID2);
      const svc = deployWaitService(db, deps);
      await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
      await svc.begin({ decisionId: ID2, commit: C, fromCommit: A });
      expect(await endOf(ID)).toMatchObject({ result: "replaced", by: ID2 });
      expect(await endOf(ID2)).toBeUndefined();
    });
  });

  it("a second approval while one waits replaces it instead of being dropped (BOS-1805)", async () => {
    const { w, deps } = world();
    w.checks = 1;
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    const ID2 = "22222222-2222-4222-8222-222222222222";
    w.tip = C;
    const r = await svc.begin({ decisionId: ID2, commit: C, fromCommit: A });
    expect(r).toMatchObject({ decisionId: ID2, commit: C, phase: "waiting" });
    w.checks = 0;
    await svc.step();
    expect(w.sent).toEqual([{ id: ID2, override: false }]);
  });

  it("a second approval while an update is with the host or in its window is refused with the reason, never dropped (BOS-1805)", async () => {
    const { w, deps, host } = world();
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    const again = () => svc.begin({ decisionId: "22222222-2222-4222-8222-222222222222", commit: C, fromCommit: B });
    await expect(again()).rejects.toThrow(/Not sent: the update to bbbbbbbb is with the host now.*this card stays open/);
    host("deployed");
    w.trialUntil = new Date(t0 + 17 * MIN).toISOString();
    expect((await svc.step())?.phase).toBe("window");
    await expect(again()).rejects.toThrow(/is live and on trial; the host takes no other update until the trial ends/);
    expect(w.sent).toHaveLength(1);
  });

  it("an approval the wait's end never sent is told to the CEO with the reason (BOS-1805, BOS-2058)", async () => {
    const { w, deps } = world();
    const told: string[] = [];
    deps.tellCeo = async (note) => void told.push(note);
    w.checks = 2;
    w.headroom = { version: 1, writtenAt: "", availableMb: 2048, needMb: 4096 };
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    offset += 61 * MIN;
    expect(await svc.step()).toBeNull();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/was not sent: it waited 60 minutes.*2 merge checks are running.*live server is unchanged/);
  });

  it("the soft hold lifts itself at the wait's end with a page, and never outlasts 3 hours (backstop)", async () => {
    const { w, deps } = world();
    w.checks = 1;
    w.headroom = { version: 1, writtenAt: "", availableMb: 2048, needMb: 4096 };
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    expect(await svc.step()).not.toBeNull(); // still waiting before its end
    offset += 61 * MIN;
    expect(await svc.step()).toBeNull();
    expect(w.notes.at(-1)).toEqual({ level: "page", title: "Update wait stopped after 60 minutes" });
    expect(w.sent).toEqual([]);
    const [row] = await db.select().from(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    expect(row).toBeUndefined();
  });

  it("a failed send leaves no wait behind, so the approval can be tried again", async () => {
    const { w, deps } = world();
    w.sendFails = true;
    const svc = deployWaitService(db, deps);
    await expect(svc.begin({ decisionId: ID, commit: B, fromCommit: A })).rejects.toThrow(/disk full/);
    expect(await svc.get()).toBeNull();
  });

  it("self-deploy writes the override for the host, takes back only its own request, and reads the host's memory report", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "bm-wait-"));
    try {
      await mkdir(path.join(dir, "inbox"));
      await mkdir(path.join(dir, "outbox"));
      const sd = selfDeployService(db, { dir, notify: async () => {} });
      const req = path.join(dir, "inbox", "request.json");
      await sd.send({ target: "server", commit: B }, ID);
      expect(JSON.parse(await readFile(req, "utf8"))).not.toHaveProperty("quiet");
      await sd.send({ target: "server", commit: B }, ID, { override: true });
      expect(JSON.parse(await readFile(req, "utf8")).quiet).toBe("override");
      expect(await sd.takeBack("22222222-2222-4222-8222-222222222222")).toBe(false); // not ours: left alone
      expect(await sd.takeBack(ID)).toBe(true);
      expect(await sd.takeBack(ID)).toBe(false);
      expect(await sd.headroom()).toBeNull(); // an older deployer
      // What scripts/host-deployer.sh writes (its test pins the same shape).
      await writeFile(path.join(dir, "outbox", "headroom.json"), `{"version": 1, "writtenAt": "2026-11-07T10:00:00Z", "totalMb": 32768, "availableMb": 2048, "swapTotalMb": 2048, "swapUsedMb": 1024, "needMb": 4096, "needFrom": "build", "holding": "low memory", "lastUpdate": {"commit": "${B}", "lowMb": 2048, "lowAt": "before-build", "swapPeakMb": 1024}}\n`);
      expect(await sd.headroom()).toMatchObject({ availableMb: 2048, needMb: 4096, holding: "low memory", lastUpdate: { lowAt: "before-build" } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a hand-applied update never sends; the hold runs until the host reports the new commit, then through the window", async () => {
    const { w, deps } = world();
    w.checks = 1;
    const svc = deployWaitService(db, deps);
    const r = await svc.begin({ decisionId: ID, commit: B, fromCommit: A, origin: "hand" });
    expect(r.phase).toBe("waiting");
    w.checks = 0;
    expect((await svc.step())?.quiet?.ready).toBe(true);
    expect(w.sent).toEqual([]);
    w.deployed = B;
    w.trialUntil = new Date(t0 + 17 * MIN).toISOString();
    expect((await svc.step())?.phase).toBe("window");
  });

  it("a hand wait's 30-minute card offers no 'update now' (Boss Man never sends it), and stopping it leaves the to-do", async () => {
    const { w, deps } = world();
    w.checks = 1;
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, origin: "hand" });
    offset = 31 * MIN;
    await svc.step();
    const [card] = await cards();
    expect(card!.options).toEqual([KEEP_TO_THE_END, CANCEL_UPDATE]);
    await svc.answered(CANCEL_UPDATE);
    expect(await svc.get()).toBeNull();
    expect(w.sent).toEqual([]);
    expect(w.notes.at(-1)?.title).toBe("Stopped making room for the update");
  });

  it("a cancel that lands while a pass is measuring is not undone, and nothing is left in the inbox (Freddy)", async () => {
    const { w, deps } = world();
    w.checks = 1;
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    // The machine goes quiet, but the pass's memory read is slow: the owner presses Cancel meanwhile.
    w.checks = 0;
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const fast = deps.headroom;
    deps.headroom = async () => (await slow, fast());
    const pass = svc.step();
    const cancel = svc.cancel();
    release();
    await pass;
    const c = await cancel;
    expect(c.cancelled).toBe(true);
    expect(await svc.get()).toBeNull();
    expect(w.inbox).toBeNull(); // whatever the pass sent was taken back by the cancel that ran after it
  });

  it("the sent phase's end (45 minutes) takes back a request the host is still holding for memory", async () => {
    const { w, deps } = world();
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A }); // quiet: sent at once
    w.headroom = { version: 1, writtenAt: "", availableMb: 1000, needMb: 4096, holding: "low memory" };
    offset += 46 * MIN;
    expect(await svc.step()).toBeNull();
    expect(w.inbox).toBeNull();
    expect(w.notes.at(-1)).toMatchObject({ level: "page", title: "Update wait stopped after 45 minutes" });
  });

  it("'sent' is recorded before the request is written; a request that never reached the host goes back to waiting and is sent once more (Freddy)", async () => {
    const { w, deps } = world();
    const svc = deployWaitService(db, deps);
    const phases: (string | undefined)[] = [];
    const send = deps.send;
    deps.send = async (ctx, id, o) => {
      phases.push((await svc.get())?.phase);
      return send(ctx, id, o);
    };
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    expect(phases).toEqual(["sent"]);
    // The server stopped between recording "sent" and writing the file: nothing in the inbox, the host never saw it.
    w.inbox = null;
    offset += 2 * MIN;
    expect((await svc.step())?.phase).toBe("sent"); // too soon to call it lost
    offset += 2 * MIN;
    expect((await svc.step())?.phase).toBe("waiting");
    expect((await svc.step())?.phase).toBe("sent");
    expect(w.sent).toEqual([{ id: ID, override: false }, { id: ID, override: false }]);
  });

  it("a request the host has taken is never sent again, however long it runs", async () => {
    const { w, deps, host } = world();
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    host("running");
    offset += 20 * MIN;
    expect((await svc.step())?.phase).toBe("sent");
    expect(w.sent).toHaveLength(1);
  });

  // BOS-5101: a replay refusal of the wait's own id still answers the wait. It is not a failure, but it must end the
  // wait and never re-send that id (otherwise the "sent" phase sends it every LOST_SEND_MS for ever).
  it("a replay refusal of the wait's own id ends the wait without a second request or a failed notice (new and old host shapes)", async () => {
    for (const shape of ["new", "old"] as const) {
      const { w, deps } = world();
      const dir = await mkdtemp(path.join(tmpdir(), "bm-wait-replay-"));
      try {
        await mkdir(path.join(dir, "inbox"));
        await mkdir(path.join(dir, "outbox"));
        const sd = selfDeployService(db, { dir, notify: async () => {} });
        const svc = deployWaitService(db, { ...deps, status: () => sd.status(), replay: () => sd.lastReplay() });
        // Quiet machine: the update is sent at once, and the live commit already has the approved one in the first shape.
        w.deployed = shape === "new" ? B : A;
        await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
        expect(w.sent).toHaveLength(1);
        w.inbox = null; // the host took the request
        const replay = { id: ID, target: "server", result: "rejected", message: "Rejected: this request was already handled.", from_commit: A, to_commit: B, started: clock().toISOString(), ended: clock().toISOString(), backup: "" };
        if (shape === "new") {
          // Current host: status.json keeps the real result of another run, replayed.json holds the replay refusal.
          const other = { id: "22222222-2222-4222-8222-222222222222", target: "runner", result: "deployed", message: "Image built.", from_commit: B, to_commit: B, started: clock().toISOString(), ended: clock().toISOString(), backup: "" };
          await writeFile(path.join(dir, "outbox", "status.json"), JSON.stringify(other));
          await writeFile(path.join(dir, "outbox", "replayed.json"), JSON.stringify({ ...replay, replayed: "true" }));
        } else {
          // Old host: the replay refusal overwrote status.json.
          await writeFile(path.join(dir, "outbox", "status.json"), JSON.stringify(replay));
        }
        offset += 5 * MIN; // past LOST_SEND_MS, which used to send it again
        expect(await svc.step()).toBeNull();
        expect(w.sent).toHaveLength(1); // never re-sent
        expect(w.inbox).toBeNull();
        expect(w.notes).toEqual([]); // no "failed" notice
        expect(await svc.get()).toBeNull();
        await db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  // BOS-5101 (BOS-753): when the host put a newer checked commit live for our id and a repeat request was refused as
  // already handled, the real deployed result comes first and keeps the trial window (never ends the hold during it).
  it("a newer live commit for our id keeps the trial window even when a replay refusal also exists", async () => {
    const { w, deps } = world();
    const replay = { id: ID, target: "server" as const, result: "rejected" as const, message: "Rejected: this request was already handled.", from_commit: A, to_commit: B, started: clock().toISOString(), ended: clock().toISOString(), backup: "" };
    const svc = deployWaitService(db, { ...deps, replay: async () => replay });
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    w.inbox = null;
    w.deployed = C;
    w.trialUntil = new Date(clock().getTime() + 10 * MIN).toISOString();
    w.status = { id: ID, target: "server", result: "deployed", message: "Deployed a newer commit.", from_commit: A, to_commit: C, started: clock().toISOString(), ended: clock().toISOString(), backup: "" };
    offset += MIN;
    expect((await svc.step())?.phase).toBe("window");
    await db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
  });

  // BOS-5101: with no real result for our id (an old host wrote the replay over status.json), a replay is answered by
  // what is live, by containment: a newer live commit that contains the approved one still gets its trial window.
  it("a replay with a newer live commit containing the approved one keeps the trial window", async () => {
    const { w, deps } = world();
    const dir = await mkdtemp(path.join(tmpdir(), "bm-wait-replay-newer-"));
    try {
      await mkdir(path.join(dir, "inbox"));
      await mkdir(path.join(dir, "outbox"));
      const [co] = await db.select().from(companies).limit(1);
      const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
      const now = Date.now();
      await db.insert(tickets).values([
        { companyId: co!.id, projectId: p!.id, title: "Approved", number: 4101, mergeCommit: B, mergedAt: new Date(now - 120_000) },
        { companyId: co!.id, projectId: p!.id, title: "Later", number: 4102, mergeCommit: C, mergedAt: new Date(now - 60_000) },
      ]);
      const sd = selfDeployService(db, { dir, notify: async () => ({}) });
      const svc = deployWaitService(db, { ...deps, status: () => sd.status(), replay: () => sd.lastReplay(), available: () => sd.availableAsRunning(), serverHasCommit: (commit) => sd.serverHasCommit(commit) });
      const outbox = async (name: string, body: unknown) => writeFile(path.join(dir, "outbox", name), JSON.stringify(body));
      const available = (deployed: string) => outbox("available.json", { version: 1, checkedAt: clock().toISOString(), deployed, tip: C, commits: [], paths: [], infraPaths: [], runnerChanged: false, changedServices: [], pendingServices: [] });
      await available(B);
      await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
      expect(w.sent).toHaveLength(1);
      w.inbox = null;
      // Old host: the replay refusal overwrote status.json; the server runs C, which contains the approved B.
      const replay = { id: ID, target: "server", result: "rejected", message: "Rejected: this request was already handled.", from_commit: A, to_commit: B, started: clock().toISOString(), ended: clock().toISOString(), backup: "" };
      await outbox("status.json", replay);
      await available(C);
      w.trialUntil = new Date(clock().getTime() + 10 * MIN).toISOString();
      offset += 5 * MIN;
      expect((await svc.step())?.phase).toBe("window");
      await db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a hand wait on a leaking server recommends stopping the wait and applying the update", async () => {
    const { w, deps } = world();
    w.headroom = { version: 1, writtenAt: "", availableMb: 9216, needMb: 9500, newServerMb: 4096, liveServerMb: 17920 };
    const svc = deployWaitService(db, deps);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, origin: "hand" });
    offset = 31 * MIN;
    await svc.step();
    const [card] = await cards();
    expect(card!.options).toEqual([KEEP_TO_THE_END, CANCEL_UPDATE]);
    expect(card!.recommendedOption).toBe(CANCEL_UPDATE);
    expect(card!.question).not.toMatch(/\(recommended\)/);
    expect(card!.question).toContain("Keep waiting, or stop waiting and apply the update by hand?");
    expect(card!.recommendedWhy).toBe("waiting won't free the memory. Cancelling only lifts the hold, so you can apply the update by hand");
    expect(w.sent).toEqual([]);
  });
});
