// BOS-4103: the server (3g) and database (2g) have a memory limit. The launcher reads what each uses, and one card warns before either
// reaches it: at 80% of its limit (2.4 GB and 1.6 GB; the highest readings are 0.55 GB and about 1.0 GB). It closes itself under 70%.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { clearWhenOf } from "../src/services/alert-clearing.js";
import { kindCeiling } from "../src/services/alert-kinds.js";
import { RESERVED_MEMORY_ALERT_KEY, reservedMemoryOkReason, reservedMemoryText, runnerBudgetWatch } from "../src/services/check-limit.js";
import type { LauncherBudget } from "../src/services/launcher.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await openPglite());
});
afterEach(async () => {
  await close();
});

const GB = 1024 ** 3;
const T0 = new Date("2026-12-11T12:00:00Z");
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
    expect(q).toContain("boss-man-db-1 is using 1.7 GB of its 2 GB limit (85%)");
    expect(q).not.toContain("boss-man-server-1");
    expect(q).toContain("closes itself once every one has been under 70%");
    await w.watch(budget(0.5, 1.9));
    expect(w.raised).toHaveLength(1);
  });

  it("raises for the server at 80% of 3 GB too", async () => {
    const w = watcher();
    await w.watch(budget(2.5, 1.0));
    expect(w.raised).toHaveLength(1);
    expect(String(w.raised[0]!.question)).toContain("boss-man-server-1 is using 2.5 GB of its 3 GB limit (83%)");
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

  it("is registered as an owner-ladder alert that clears with reservedMemoryOk, and the text names no path or host", () => {
    expect(kindCeiling("reserved_memory_near", undefined)).toBe("owner");
    expect(clearWhenOf({ clearWhen: [{ kind: "reservedMemoryOk" }] })).toEqual([{ kind: "reservedMemoryOk" }]);
    const text = reservedMemoryText(budget(0.5, 1.8).reserved!);
    expect(text).not.toMatch(/\/(srv|mnt|home)\b/);
    expect(text).toContain("Settings → Server and runner → Updates → Restart the server");
  });
});
