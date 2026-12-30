// BOS-4103: the server (3g) and database (2g) have a memory limit. The launcher reads what each uses, and one card warns before either
// reaches it: at 80% of its limit (2.4 GB and 1.6 GB; the highest readings are 0.55 GB and about 1.0 GB). It closes itself under 70%.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { clearWhenOf } from "../src/services/alert-clearing.js";
import { kindCeiling } from "../src/services/alert-kinds.js";
import { checkLimitReconciler, RESERVED_MEMORY_ALERT_KEY, reservedMemoryOkReason, reservedMemoryText, runnerBudgetWatch, runnerDue } from "../src/services/check-limit.js";
import type { LauncherBudget, LauncherChecks } from "../src/services/launcher.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await openPglite());
});
afterEach(async () => {
  await close();
});

const GB = 1024 ** 3;
const T0 = new Date();
/** A budget that fits (nothing over), with the server's and database's use as given. */
const budget = (server: number | undefined, database: number | undefined): LauncherBudget => ({
  hostBytes: 40 * GB,
  reserveBytes: 6 * GB,
  otherLimitedBytes: 0,
  others: [],
  unlimited: [],
  reserved: [
    { name: "boss-man-server-1", memoryBytes: 3 * GB, ...(server !== undefined ? { usedBytes: server * GB } : {}) },
    { name: "boss-man-db-1", memoryBytes: 2 * GB, ...(database !== undefined ? { usedBytes: database * GB } : {}) },
  ],
  budgetBytes: 34 * GB,
  needBytes: 10 * GB,
  runnersBytes: 10 * GB,
  scaled: false,
  over: false,
});

function watcher() {
  const raised: Array<Record<string, unknown>> = [];
  let now = T0;
  const watch = runnerBudgetWatch(db, { now: () => now, homeCompany: async () => "co-1", raise: async (i) => raised.push(i as unknown as Record<string, unknown>), isOpen: async () => raised.length > 0 });
  return { raised, watch, at: (ms: number) => (now = new Date(T0.getTime() + ms)) };
}

describe("a warning before the server or database reaches its memory limit (BOS-4103)", () => {
  it("raises nothing at the highest readings (server 0.55 GB, database 1.0 GB) or just under 80%", async () => {
    const w = watcher();
    await w.watch(budget(0.55, 1.0));
    await w.watch(budget(2.3, 1.5)); // 77% and 75%
    expect(w.raised).toEqual([]);
  });

  it("raises one card for the database at 80% of 2 GB, naming its use and limit, and none while it is open", async () => {
    const w = watcher();
    expect(await w.watch(budget(0.5, 1.7))).toBe("fits"); // the runners fit; the card is about the database
    expect(w.raised).toHaveLength(1);
    expect(w.raised[0]).toMatchObject({ kind: "reserved_memory_near", from: "ceo", dedupeKey: RESERVED_MEMORY_ALERT_KEY, clearWhen: [{ kind: "reservedMemoryOk" }] });
    const q = String(w.raised[0]!.question);
    expect(q).toContain("Boss Man's database is close to its memory limit: it is using 1.7 GB of 2 GB (85%).");
    expect(q).toContain("BOSSMAN_DB_MEMORY=3g");
    expect(q).not.toContain("Boss Man's server is close");
    expect(q).not.toContain("boss-man-db-1");
    expect(q.endsWith("\n\nThis card closes itself once the server and the database are both under 70% of their limits.")).toBe(true);
    await w.watch(budget(0.5, 1.9));
    expect(w.raised).toHaveLength(1);
  });

  it("raises for the server at 80% of 3 GB too", async () => {
    const w = watcher();
    await w.watch(budget(2.5, 1.0));
    expect(w.raised).toHaveLength(1);
    const q = String(w.raised[0]!.question);
    expect(q).toContain("Boss Man's server is close to its memory limit: it is using 2.5 GB of 3 GB (83%).");
    expect(q).toContain("BOSSMAN_SERVER_MEMORY=4g");
    expect(q).not.toContain("database is close");
    expect(q).not.toContain("BOSSMAN_DB_MEMORY");
  });

  it("shows the server's part then the database's when both are near, and only the higher of two servers", () => {
    const both = budget(2.5, 1.7).reserved!;
    both.push({ name: "boss-man-server-green-1", memoryBytes: 3 * GB, usedBytes: 2.8 * GB });
    const text = reservedMemoryText(both);
    expect(text.match(/Boss Man's server is close/g)).toHaveLength(1);
    expect(text).toContain("2.8 GB of 3 GB (93%)");
    expect(text).not.toContain("2.5 GB");
    expect(text.indexOf("Boss Man's server is close")).toBeLessThan(text.indexOf("Boss Man's database is close"));
    expect(text.match(/This card closes itself/g)).toHaveLength(1);
  });

  it("suggests the next whole GB up plus one for a small limit the owner set", () => {
    const half = reservedMemoryText([{ name: "boss-man-server-1", memoryBytes: 0.5 * GB, usedBytes: 0.45 * GB }]);
    expect(half).toContain("BOSSMAN_SERVER_MEMORY=2g");
  });

  it("closes only under 70% of every limit, on a reading from the last 10 minutes", async () => {
    const w = watcher();
    await w.watch(budget(0.5, 1.7));
    expect(await reservedMemoryOkReason(db, T0)).toBeNull();
    w.at(60_000);
    await w.watch(budget(0.5, 1.5)); // 75%: below the level it was raised at, not yet calm
    expect(await reservedMemoryOkReason(db, new Date(T0.getTime() + 60_000))).toBeNull();
    w.at(120_000);
    await w.watch(budget(0.5, 1.2)); // 60%
    const at = new Date(T0.getTime() + 120_000);
    expect(await reservedMemoryOkReason(db, at)).toBe("the server and database are under 70% of their memory limits again");
    expect(await reservedMemoryOkReason(db, new Date(at.getTime() + 11 * 60_000))).toBeNull();
  });

  it("keeps nothing and closes nothing when the launcher gave no readings (older launcher, or Docker didn't answer)", async () => {
    const w = watcher();
    await w.watch(budget(undefined, 1.7)); // the server's reading is missing; the database's still counts
    expect(w.raised).toHaveLength(1);
    const w2 = watcher();
    await w2.watch({ ...budget(undefined, undefined), reserved: undefined });
    expect(w2.raised).toEqual([]);
    expect(await reservedMemoryOkReason(db, T0)).toBeNull();
  });

  it("stays open while the reading that raised it is missing, and while that container is gone", async () => {
    const w = watcher();
    await w.watch(budget(0.5, 1.7));
    const calmAt = async (ms: number, b: LauncherBudget) => {
      w.at(ms);
      await w.watch(b);
      return reservedMemoryOkReason(db, new Date(T0.getTime() + ms));
    };
    expect(await calmAt(60_000, budget(0.5, undefined))).toBeNull(); // the database's reading failed
    const stopped = budget(0.5, undefined);
    expect(await calmAt(120_000, { ...stopped, reserved: stopped.reserved!.slice(0, 1) })).toBeNull(); // the database is not running
    expect(await calmAt(180_000, budget(undefined, 0.9))).toBeNull(); // now the server's reading failed
    expect(await calmAt(240_000, budget(0.5, 0.9))).not.toBeNull();
  });

  it("closes after an update swaps the server's colour, and after the owner lifts the limit", async () => {
    const w = watcher();
    await w.watch(budget(2.6, 1.0));
    const swapped = budget(0.5, 1.0);
    swapped.reserved![0]!.name = "boss-man-server-green-1";
    w.at(60_000);
    await w.watch(swapped);
    expect(await reservedMemoryOkReason(db, new Date(T0.getTime() + 60_000))).not.toBeNull();
    const lifted = budget(undefined, undefined);
    for (const r of lifted.reserved!) r.memoryBytes = 0;
    w.at(120_000);
    await w.watch(lifted);
    expect(await reservedMemoryOkReason(db, new Date(T0.getTime() + 120_000))).not.toBeNull();
  });

  it("words the card for the install it is on: an image install has other settings and no Restart button", () => {
    const image = reservedMemoryText(budget(2.6, 1.7).reserved!, true);
    // A bare `up -d` clashes with the updater after an in-app update (BOS-4820), so only the database's services are named.
    expect(image).toContain("-f docker-compose.images.yml up -d db backup proxy`");
    expect(image).toContain("BOSSMAN_DB_MEMORY=3g in images.env");
    expect(image).toContain("docker restart $(docker ps -q --filter label=com.bossman.colour)");
    expect(image).not.toContain("Restart the server");
    expect(image).not.toContain("BOSSMAN_SERVER_MEMORY");
    const source = reservedMemoryText(budget(2.6, 1.7).reserved!);
    expect(source).toContain("BOSSMAN_SERVER_MEMORY=4g in the .env file");
    expect(source).toContain("BOSSMAN_DB_MEMORY=3g in the .env file");
    expect(source).not.toContain("images.env");
  });

  // A source install: the server update sets the limits before "Build and update runners" rebuilds the launcher.
  async function passes(b: LauncherBudget, plannedBytes: number) {
    const drains: string[] = [];
    const budgets: unknown[] = [];
    const lc: LauncherChecks = { slots: 1, requested: 1, reason: null, memoryBytes: plannedBytes, agents: null, budget: b, runners: [{ slug: "a", slots: 1, memoryBytes: 10 * GB, plannedBytes, plannedSlots: 1 }] };
    const rec = checkLimitReconciler({ slots: async () => 1, launch: { enabled: true, setChecks: async () => {}, checks: async () => lc }, onBudget: async (x) => void budgets.push(x), holdActive: async () => false, startDrain: async (why) => void drains.push(why) });
    const did: string[] = [];
    for (let i = 0; i < 5; i++) did.push(await rec.step());
    return { drains, budgets, did };
  }
  const oldLauncher = (over: boolean, names = ["boss-man-server-1", "boss-man-db-1"]): LauncherBudget => ({ ...budget(undefined, undefined), reserved: undefined, others: names.map((name) => ({ name, memoryBytes: 2 * GB })), over });

  it("does not restart runners smaller, or raise the over-the-machine card, for a launcher that still counts the server and database", async () => {
    for (const over of [false, true]) {
      const r = await passes(oldLauncher(over), 6 * GB);
      expect(r.drains).toEqual([]);
      expect(r.budgets).toEqual([]);
      expect(new Set(r.did)).toEqual(new Set(["waiting"]));
    }
  });

  it("still grows a runner under an old launcher, and acts as before on a new launcher or other containers", async () => {
    expect((await passes(oldLauncher(false), 14 * GB)).drains.length).toBeGreaterThan(0);
    for (const b of [oldLauncher(false, ["penpot-backend-1"]), budget(0.5, 1.0)]) {
      const r = await passes(b, 6 * GB);
      expect(r.drains.length).toBeGreaterThan(0);
      expect(r.budgets).toHaveLength(5);
    }
  });

  it("holds a squeeze of check slots too, but not fewer slots than the saved Checks at once allows", () => {
    const b = oldLauncher(false);
    const runner = { slug: "a", slots: 2, memoryBytes: 15 * GB, plannedBytes: 11 * GB, plannedSlots: 1 };
    const lc = (requested: number | null) => ({ slots: 1, requested, memoryBytes: 11 * GB, budget: b });
    expect(runnerDue(runner, lc(2))).toBe(false); // memory shrank the plan's slots, the owner did not
    expect(runnerDue(runner, lc(null))).toBe(false);
    expect(runnerDue(runner, lc(1))).toBe(true);
    expect(runnerDue(runner, { ...lc(2), budget: budget(0.5, 1.0) })).toBe(true); // a rebuilt launcher's plan is followed
  });

  it("is registered as an owner-ladder alert that clears with reservedMemoryOk, and the text names no path or host", () => {
    expect(kindCeiling("reserved_memory_near", undefined)).toBe("owner");
    expect(clearWhenOf({ clearWhen: [{ kind: "reservedMemoryOk" }] })).toEqual([{ kind: "reservedMemoryOk" }]);
    const text = reservedMemoryText(budget(2.6, 1.8).reserved!);
    expect(text).not.toMatch(/\/(srv|mnt|home)\b/);
    expect(text).toContain("Settings → Server and runner → Updates → Restart the server");
  });
});
