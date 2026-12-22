// BOS-4330: on 16 Dec a server update hold began at 17:42 that the owner did not recognise. server_status had no hold record
// for it (only the runner drain wrote one), the banner said 20:42 (start + the soft hold's 3-hour cap) while updateWaits said
// the same wait went ahead at 18:42, and a settings hold at 18:47 said only "setting change". These tests fail on the old code:
// no update_holds row for a server wait, no "started by", two end times, and no named runner in a settings hold's reason.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import type { Db } from "../src/db/client.js";
import { companies, updateHolds } from "../src/db/schema.js";
import { deployWaitService, type DeployWaitDeps } from "../src/services/deploy-wait.js";
import { softHold, softHoldReason } from "../src/services/deploy-wait-hold.js";
import { activeWaits } from "../src/services/update-waits.js";
import { SERVER_HOLD_KIND, updateHoldHistory } from "../src/services/update-hold-history.js";
import { pausedHead } from "../src/services/merge-line-health.js";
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
    expect(row?.reason).toBe("server update to bbbbbbbb, started by the owner (alex), Deploy on the update card for bbbbbbbb");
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
    expect(why.startedBy).toBe("the owner (alex), Deploy on the update card for bbbbbbbb");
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
    expect(pausedHead({ reason: "a server update", since: "2026-12-16T17:42:18Z", until: "2026-12-16T18:42:18Z", startedBy: "the owner (alex), Deploy on the update card for 996d01a4", goesAhead: true }, clockUtc)).toBe(
      "Paused for a server update since 17:42, started by the owner (alex), Deploy on the update card for 996d01a4; it goes ahead by 18:42 at the latest, and new checks start once it is done.",
    );
    expect(pausedHead({ reason: "a server update", since: "2026-12-16T17:42:18Z", until: "2026-12-16T19:27:00Z" }, clockUtc)).toBe("Paused for a server update since 17:42; new checks start once it is done, by 19:27 at the latest.");
  });
});

describe("a settings hold started by the runner-size reconciler says what drifted (BOS-4330)", () => {
  const GB = 1024 ** 3;
  it("gives the memory against the plan, and whose runner only for the log (every company reads the reason)", () => {
    const lc = { slots: 2, memoryBytes: 10 * GB, budget: null, runners: [{ slug: "boss-man-co", slots: 2, memoryBytes: 12 * GB, plannedBytes: 9.5 * GB }, { slug: "other", slots: 2, memoryBytes: 10 * GB }] };
    expect(driftWords(lc)).toBe("runner settings applied by Boss Man (the runner sizes it plans): a runner's memory 12 GB, planned 9.5 GB");
    expect(driftWords(lc, true)).toBe("runner settings applied by Boss Man (the runner sizes it plans): boss-man-co's memory 12 GB, planned 9.5 GB");
  });

  it("gives check slots too", () => {
    expect(driftWords({ slots: 3, memoryBytes: 10 * GB, budget: null, runners: [{ slug: "acme", slots: 2, memoryBytes: 10 * GB }] })).toBe("runner settings applied by Boss Man (the runner sizes it plans): a runner's check slots 2, planned 3");
  });
});
