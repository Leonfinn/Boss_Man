// BOS-4330: on 16 Dec a server update hold began at 17:42 that the owner did not recognise. server_status had no hold record
// for it (only the runner drain wrote one), the banner said 20:42 (start + the soft hold's 3-hour cap) while updateWaits said
// the same wait went ahead at 18:42, and a settings hold at 18:47 said only "setting change". These tests fail on the old code:
// no update_holds row for a server wait, no "started by", two end times, and no named runner in a settings hold's reason.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import type { Db } from "../src/db/client.js";
import { companies, decisions, updateHolds } from "../src/db/schema.js";
import { deployWaitService, type DeployWaitDeps } from "../src/services/deploy-wait.js";
import { softHold, softHoldReason } from "../src/services/deploy-wait-hold.js";
import { activeWaits } from "../src/services/update-waits.js";
import { SERVER_HOLD_KIND, updateHoldHistory } from "../src/services/update-hold-history.js";
import { pausedHead } from "../src/services/merge-line-health.js";
import { mergeQueueService } from "../src/services/merge-queue.js";
import { driftWords } from "../src/services/check-limit.js";

const MIN = 60_000;
const A = "a".repeat(40);
const B = "b".repeat(40);
const ID = "11111111-1111-4111-8111-111111111111";

let db: Db;
let close: () => Promise<void>;
let t0: number;
let offset: number;
const clock = () => new Date(t0 + offset);

/** A busy machine (one merge check running), so an approval waits for quiet instead of being sent at once. */
function deps(): DeployWaitDeps & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    headroom: async () => ({ version: 1, writtenAt: clock().toISOString(), availableMb: 8000, needMb: 4096 }),
    checksRunning: async () => 1,
    openRuns: async () => 0,
    send: async (_ctx, id) => void sent.push(id),
    takeBack: async () => false,
    requestWaiting: async () => true,
    status: async () => null,
    available: async () => ({ checkedAt: "", deployed: A, tip: B, commits: [], paths: [], infraPaths: [], runnerChanged: false, changedServices: [], pendingServices: [] }),
    trialUntil: async () => null,
    runnerCardOpen: async () => false,
    drainOn: async () => false,
    notify: async () => undefined,
    now: clock,
  };
}

const rows = () => db.select().from(updateHolds);

beforeEach(async () => {
  ({ db, close } = await openPglite());
  await db.insert(companies).values({ name: "Home" });
  t0 = Date.parse("2026-12-16T17:42:18Z");
  offset = 0;
});
afterEach(async () => close());

describe("a server update wait keeps a hold record that says who started it (BOS-4330)", () => {
  it("writes an update_holds row of kind server, naming the owner and the card, when the wait begins", async () => {
    const svc = deployWaitService(db, deps());
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex" });
    const [row] = await rows();
    expect(row?.kind).toBe(SERVER_HOLD_KIND);
    expect(row?.startedAt.toISOString()).toBe("2026-12-16T17:42:18.000Z");
    expect(row?.reason).toBe("server update to bbbbbbbb, started by the owner (alex) with Deploy on the update card for bbbbbbbb");
    expect(row?.endedAt).toBeNull();
    expect(row?.events.map((e) => e.text)).toContain("Waiting for a quiet machine");
  });

  it("says where the answer came from when the answer path names it", async () => {
    const svc = deployWaitService(db, deps());
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex", via: "approved by owner via Updates panel" });
    expect((await svc.get())?.startedBy).toBe("the owner (alex), approved by owner via Updates panel");
  });

  it("records the go-ahead on the same row, which stays open while the host has the update", async () => {
    const d = deps();
    const svc = deployWaitService(db, d);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex" });
    offset = 61 * MIN; // past the quiet wait's 60 minutes, memory fine: it goes ahead
    await svc.step();
    expect(d.sent).toEqual([ID]);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]?.events.map((e) => e.text)).toContain("Sent to the host without waiting for a quiet machine");
    expect(all[0]?.endedAt).toBeNull();
  });

  it("closes the row with how it ended when the owner cancels a waiting update", async () => {
    const svc = deployWaitService(db, deps());
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex" });
    await svc.cancel();
    const [row] = await rows();
    expect(row?.endedAt).not.toBeNull();
    expect(row?.endTitle).toBe("Cancelled by the owner");
  });

  // The end title is shown to the owner in Settings, "Earlier waits for work to finish before an update".
  it("words a give-up for memory and a host's failure plainly, with no internal name, and records them as not ok", async () => {
    const d = deps();
    const short: DeployWaitDeps = { ...d, headroom: async () => ({ version: 1, writtenAt: clock().toISOString(), availableMb: 100, needMb: 4096 }) };
    const svc = deployWaitService(db, short);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex" });
    offset = 61 * MIN;
    await svc.step();
    const [gaveUp] = await rows();
    expect(gaveUp).toMatchObject({ endTitle: "Not sent: the machine was still short of memory after 60 minutes", endOk: false });

    const host = { result: null as "rolled_back" | null };
    const other = deployWaitService(db, { ...d, status: async () => (host.result ? { id: ID, target: "server", mode: "deploy", result: host.result, message: "", from_commit: A, to_commit: B, started: "", ended: "" } as never : null) });
    await other.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex" });
    offset = 122 * MIN;
    await other.step(); // goes ahead: sent
    host.result = "rolled_back";
    await other.step();
    const failed = (await rows()).find((r) => r.startedAt.getTime() === t0 + 61 * MIN);
    expect(failed).toMatchObject({ endTitle: "The update was switched back", endOk: false });
  });

  // BOS-5101's ending: the host refused a repeat of our id and the approved commit isn't live.
  it("words a repeat the host had already handled plainly", async () => {
    const replay = { id: ID, target: "server" as const, result: "rejected" as const, message: "", from_commit: A, to_commit: B, started: "", ended: "", backup: "" };
    const svc = deployWaitService(db, { ...deps(), checksRunning: async () => 0, replay: async () => replay });
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex" }); // quiet machine: sent at once
    offset = MIN;
    expect(await svc.step()).toBeNull();
    expect((await rows())[0]).toMatchObject({ endTitle: "The update made no change", endOk: true });
  });

  it("the runner drain's orphan sweep leaves a live server hold's row open, and the server's own sweep closes a lost one", async () => {
    const svc = deployWaitService(db, deps());
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex" });
    const history = updateHoldHistory(db, clock);
    await history.closeOrphans("runner"); // what maintenance.ts does on every pass with no runner hold
    expect((await rows())[0]?.endedAt).toBeNull();
    await history.closeOrphans("server");
    expect((await rows())[0]?.endedAt).not.toBeNull();
  });
});

describe("one end time for the banner and updateWaits (BOS-4330)", () => {
  it("the soft hold's until is the quiet wait's own end, the same as updateWaits, not the 3-hour cap", async () => {
    const svc = deployWaitService(db, deps());
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex" });
    const soft = await softHold(db, clock());
    if (!soft.on) throw new Error("expected the soft hold on");
    const why = softHoldReason(soft);
    const [wait] = await activeWaits(db);
    expect(wait?.kind).toBe("server-quiet");
    expect(why.until).toBe("2026-12-16T18:42:18.000Z");
    expect(why.until).toBe(wait?.endsAt);
    expect(why.startedBy).toBe("the owner (alex) with Deploy on the update card for bbbbbbbb");
  });

  it("moves to the build's end once the update is sent, still matching updateWaits", async () => {
    const svc = deployWaitService(db, deps());
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex" });
    offset = 61 * MIN;
    await svc.step();
    const soft = await softHold(db, clock());
    if (!soft.on) throw new Error("expected the soft hold on");
    const [wait] = await activeWaits(db);
    expect(wait?.kind).toBe("server-build");
    expect(softHoldReason(soft).until).toBe(wait?.endsAt);
  });

  it("the banner's sentence names who started it and says it goes ahead at that time", () => {
    const clockUtc = (iso: string) => iso.slice(11, 16);
    expect(pausedHead({ reason: "a server update", since: "2026-12-16T17:42:18Z", until: "2026-12-16T18:42:18Z", startedBy: "the owner (alex) with Deploy on the update card for 996d01a4", endsBy: "go-ahead" }, clockUtc)).toBe(
      "Paused for a server update since 17:42, started by the owner (alex) with Deploy on the update card for 996d01a4; it goes ahead by 18:42 at the latest, and new checks start once it is done.",
    );
    expect(pausedHead({ reason: "a server update", since: "2026-12-16T17:42:18Z", until: "2026-12-16T19:27:00Z" }, clockUtc)).toBe("Paused for a server update since 17:42; new checks start once it is done; the step it is on ends by 19:27 at the latest.");
  });
});

// Round 3 of the review: the banner told every waiting update "it goes ahead", but one applied by hand is never sent by Boss
// Man and one short of memory is marked "Not sent" at 60 minutes. Each case starts a real wait and reads the banner through
// the merge queue's own view, so the words can't drift from the hold; then the end is let come, to see the words were true.
describe("the banner, updateWaits and the CEO's wake say how this wait really ends (BOS-4330)", () => {
  const NO_MEMORY = async () => ({ version: 1 as const, writtenAt: clock().toISOString(), availableMb: 100, needMb: 4096 });

  async function banner(): Promise<{ text: string; endsBy?: string; until: string }> {
    const [co] = await db.select().from(companies);
    const view = await mergeQueueService(db, { runningMerges: () => [], limit: async () => 2, queueStatus: async () => ({ mode: "server", slots: 2, running: 0, waiting: 0 }), runnerConnected: async () => true, now: clock }).get(co!.id);
    if (view.line?.state !== "paused") throw new Error(`expected a paused line, got ${view.line?.state}`);
    return { text: pausedHead(view.line, (iso) => iso.slice(11, 16)), endsBy: view.line.endsBy, until: view.line.until };
  }

  it("an approved update with only a check in the way: it goes ahead, and does", async () => {
    const d = deps();
    const svc = deployWaitService(db, d);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex" });
    const b = await banner();
    expect(b.text).toBe("Paused for a server update since 17:42, started by the owner (alex) with Deploy on the update card for bbbbbbbb; it goes ahead by 18:42 at the latest, and new checks start once it is done.");
    const [wait] = await activeWaits(db);
    expect(wait).toMatchObject({ endsAt: b.until, atEnd: "go-ahead", endsWords: "goes ahead at 18:42 UTC at the latest" });
    offset = 61 * MIN;
    await svc.step();
    expect(d.sent).toEqual([ID]);
    // Sent: the time is now the build step's end, so nothing says the update "goes ahead" or the pause ends then.
    const sent = await banner();
    expect(sent.endsBy).toBeUndefined();
    expect(sent.text).toMatch(/; new checks start once it is done; the step it is on ends by \d\d:\d\d at the latest\.$/);
  });

  it("an update applied by hand: nothing says it goes ahead, and at the end its hold just lifts", async () => {
    const woken: string[] = [];
    const d: ReturnType<typeof deps> = { ...deps(), wakeCeo: async (note) => void woken.push(note) };
    const svc = deployWaitService(db, d);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex", origin: "hand" });
    const b = await banner();
    expect(b.text).toBe(`Paused for a server update since 17:42, started by the owner (alex) with "Quiet the machine first" on the to-do to apply bbbbbbbb by hand; it waits to be applied by hand, and if it hasn't been by 18:42, new checks start again.`);
    const [wait] = await activeWaits(db);
    expect(wait).toMatchObject({ endsAt: b.until, atEnd: "give-up", endsWords: "ends at 18:42 UTC and the hold is lifted" });
    expect((await rows())[0]?.reason).toBe(`server update to bbbbbbbb, started by the owner (alex) with "Quiet the machine first" on the to-do to apply bbbbbbbb by hand`);
    offset = 31 * MIN;
    await svc.step();
    expect(woken).toHaveLength(1);
    expect(woken[0]).toContain("The owner applies it by hand; if it hasn't been applied by 18:42 UTC, the hold is lifted.");
    expect(woken[0]).not.toContain("goes ahead");
    offset = 61 * MIN;
    await svc.step();
    expect(d.sent).toEqual([]);
    expect((await softHold(db, clock())).on).toBe(false);
  });

  it("an approved update short of memory: it goes ahead only if that clears, and here it is not sent", async () => {
    const woken: string[] = [];
    const d: ReturnType<typeof deps> = { ...deps(), headroom: NO_MEMORY, wakeCeo: async (note) => void woken.push(note) };
    const svc = deployWaitService(db, d);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, by: "alex" });
    const b = await banner();
    expect(b.text).toBe("Paused for a server update since 17:42, started by the owner (alex) with Deploy on the update card for bbbbbbbb; it goes ahead by 18:42 only if the machine reports enough free memory; if not, it is not sent and new checks start again.");
    const [wait] = await activeWaits(db);
    expect(wait).toMatchObject({ endsAt: b.until, atEnd: "give-up", endsWords: "at 18:42 UTC it goes ahead only if the machine reports enough free memory; if not, it is not sent and the hold is lifted" });
    offset = 31 * MIN;
    await svc.step();
    expect(woken).toHaveLength(1);
    expect(woken[0]).toContain("At 18:42 UTC it goes ahead only if the machine reports enough free memory; if not, it is not sent and the hold is lifted.");
    expect(woken[0]).not.toContain("goes ahead by itself");
    offset = 61 * MIN;
    await svc.step();
    expect(d.sent).toEqual([]);
    expect((await softHold(db, clock())).on).toBe(false);
  });

  it("a newer approval keeps the first one's own words in the record, once, however many replace it", async () => {
    const svc = deployWaitService(db, deps());
    const ids = [ID, "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
    const commits = [B, "c".repeat(40), "d".repeat(40)];
    for (const [i, decisionId] of ids.entries()) await svc.begin({ decisionId, commit: commits[i]!, fromCommit: A, by: "alex" });
    expect((await svc.get())?.startedBy).toBe("the owner (alex) with Deploy on the update card for dddddddd (it replaced the waiting approval for cccccccc)");
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]?.events.map((e) => e.text)).toContain("Replaced by a newer approval for cccccccc; before it: the owner (alex) with Deploy on the update card for bbbbbbbb");
  });
});

// Round 4 of the review: the 30-minute card said "Until you answer, new merge checks wait" and offered "Keep waiting another 30
// min", but the wait ends at its own time, answered or not. Each case reads the card, then lets that time come.
describe("the 30-minute card says when the wait really ends (BOS-4330)", () => {
  const LOW = async () => ({ version: 1 as const, writtenAt: clock().toISOString(), availableMb: 100, needMb: 4096 });
  const card = async () => {
    const all = (await db.select().from(decisions)).filter((d) => (d.context as { type?: string } | null)?.type === "deploy_wait");
    expect(all).toHaveLength(1);
    const c = { question: all[0]!.question, options: all[0]!.options as string[] };
    for (const words of [c.question, ...c.options]) expect(words).not.toMatch(/Until you answer|another \d+ min/);
    return c;
  };

  it("an approved update: unanswered, it goes ahead at the time on the card", async () => {
    const d = deps();
    const svc = deployWaitService(db, d);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    offset = 31 * MIN;
    await svc.step();
    const c = await card();
    expect(c.options[0]).toBe("Keep waiting until 18:42 UTC");
    expect(c.question).toContain("If you don't answer, the update goes ahead by itself at 18:42 UTC, unless the machine is then short of memory or not reporting: in that case it is not sent. Meanwhile new merge checks wait and at most 3 runs go at once.");
    offset = 59 * MIN;
    await svc.step();
    expect(d.sent).toEqual([]);
    offset = 60 * MIN;
    await svc.step();
    expect(d.sent).toEqual([ID]);
  });

  it("Keep waiting pressed late moves only the asking time: the end stays, and status gives both", async () => {
    const d = deps();
    const svc = deployWaitService(db, d);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    offset = 45 * MIN;
    await svc.step();
    await svc.answered((await card()).options[0]!);
    expect(await svc.status()).toMatchObject({ on: true, deadline: "2026-12-16T18:57:18.000Z", endsAt: "2026-12-16T18:42:18.000Z", endsBy: "go-ahead" });
    offset = 60 * MIN;
    await svc.step();
    expect(d.sent).toEqual([ID]);
  });

  it("an approved update still short of memory at that time is not sent, as the card says", async () => {
    const d = { ...deps(), headroom: LOW };
    const svc = deployWaitService(db, d);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A });
    offset = 31 * MIN;
    await svc.step();
    expect((await card()).question).toContain("unless the machine is then short of memory or not reporting: in that case it is not sent");
    offset = 60 * MIN;
    expect(await svc.step()).toBeNull();
    expect(d.sent).toEqual([]);
  });

  it("an update applied by hand: Boss Man stops making room then, and sends nothing", async () => {
    const d = deps();
    const svc = deployWaitService(db, d);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A, origin: "hand" });
    offset = 31 * MIN;
    await svc.step();
    const c = await card();
    expect(c.options[0]).toBe("Keep waiting until 18:42 UTC");
    expect(c.question).toContain("If you don't answer, Boss Man stops making room at 18:42 UTC; you can still apply the update by hand after that.");
    expect(c.question).not.toContain("goes ahead");
    offset = 60 * MIN;
    expect(await svc.step()).toBeNull();
    expect(d.sent).toEqual([]);
  });

  it("a sent update the machine holds for memory: taken back at the build step's own end, 45 minutes after it was sent", async () => {
    const taken: string[] = [];
    const d = { ...deps(), checksRunning: async () => 0, takeBack: async (id: string) => taken.push(id) > 0 };
    const svc = deployWaitService(db, d);
    await svc.begin({ decisionId: ID, commit: B, fromCommit: A }); // quiet: sent at once
    expect(d.sent).toEqual([ID]);
    d.headroom = async () => ({ ...(await LOW()), holding: "low memory" });
    offset = 31 * MIN;
    await svc.step();
    const c = await card();
    expect(c.options[0]).toBe("Keep waiting until 18:27 UTC");
    expect(c.question).toContain("If you don't answer and the machine is still holding it at 18:27 UTC, the update is taken back and not sent.");
    offset = 45 * MIN;
    expect(await svc.step()).toBeNull();
    expect(taken).toEqual([ID]);
  });
});

describe("a settings hold started by the runner-size reconciler says what drifted (BOS-4330)", () => {
  const GB = 1024 ** 3;
  it("gives the memory against the plan, never whose runner it is (every company reads the reason)", () => {
    const lc = { slots: 2, memoryBytes: 10 * GB, budget: null, runners: [{ slug: "boss-man-co", slots: 2, memoryBytes: 12 * GB, plannedBytes: 9.5 * GB }, { slug: "other", slots: 2, memoryBytes: 10 * GB }] };
    expect(driftWords(lc)).toBe("runner settings applied by Boss Man (the runner sizes it plans): a runner's memory 12 GB → 9.5 GB");
  });

  it("gives check slots too", () => {
    // BOS-5070: a runner with no limit in force reads "no limit", never "0 GB".
    expect(driftWords({ slots: 2, memoryBytes: 10 * GB, budget: null, memoryLimitSupported: true, runners: [{ slug: "acme", slots: 2, memoryBytes: 0 }] })).toBe("runner settings applied by Boss Man (the runner sizes it plans): a runner's memory no limit → 10 GB");
    expect(driftWords({ slots: 3, memoryBytes: 10 * GB, budget: null, runners: [{ slug: "acme", slots: 2, memoryBytes: 10 * GB }] })).toBe("runner settings applied by Boss Man (the runner sizes it plans): a runner's check slots 2 → 3");
  });
});
