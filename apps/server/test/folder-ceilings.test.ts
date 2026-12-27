// BOS-3548: each Boss Man folder the Server health disk card measures has a ceiling in code; the card shows it, and the server raises
// one CEO fault when a folder stays above it for 24 hours, or (with no ceiling) grows on 7 days in a row. The fault closes by itself.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { FOLDER_CEILINGS, FOLDER_KEYS, GROWTH_FLOOR_BYTES, ceilingFor } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { decisions } from "../src/db/schema.js";
import { alertClearing } from "../src/services/alert-clearing.js";
import { diskBreakdown, folderLabel, foldersOnThisDisk, type Folder } from "../src/services/disk-breakdown.js";
import { flagOf, growthRun, nextWatch, readRaised, trackFolders, type DayParts, type FolderWatch } from "../src/services/folder-ceilings.js";

const GB = 1024 ** 3;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("the ceilings in code (packages/shared/src/folder-ceilings.ts)", () => {
  it("every folder the card measures has an entry, with a reason for its ceiling or for having none", () => {
    expect(Object.keys(FOLDER_CEILINGS).sort()).toEqual([...FOLDER_KEYS].sort());
    for (const key of FOLDER_KEYS) {
      expect(FOLDER_CEILINGS[key].note.length, key).toBeGreaterThan(10);
      // The card must name every folder it measures (a key with no label would show as its raw key).
      expect(folderLabel(key), `${key} has no label on the card`).not.toBe(key);
      // A ceiling is a number or an explicit null with its reason: never left out.
      expect(FOLDER_CEILINGS[key].ceilingBytes === null || FOLDER_CEILINGS[key].ceilingBytes! > 0, key).toBe(true);
    }
  });

  it("a folder with a ceiling names the clean-up that keeps it there; a clean-up that is named exists in the repository", () => {
    for (const key of FOLDER_KEYS) {
      const e = FOLDER_CEILINGS[key];
      if (e.ceilingBytes !== null) {
        expect(e.ceilingBytes, key).toBeGreaterThan(0);
        expect(e.cleanUp, `${key} has a ceiling but no clean-up named`).not.toBeNull();
      }
    }
    for (const key of FOLDER_KEYS) {
      const e = FOLDER_CEILINGS[key];
      if (e.cleanUp) expect(existsSync(path.join(repoRoot, e.cleanUp.split(" ")[0]!)), `${key}: ${e.cleanUp}`).toBe(true);
    }
  });

  it("ceilingFor answers null for a key it does not know", () => {
    expect(ceilingFor("a-folder-from-a-newer-runner")).toBeNull();
  });
});

describe("the disk card carries each folder's ceiling", () => {
  it("a runner folder part holds its ceiling (null when none is set); Docker's and the backups' parts hold none", () => {
    const b = diskBreakdown({
      usedBytes: 100 * GB,
      docker: [{ key: "images", sizeBytes: 5 * GB, reclaimableBytes: 0, weekAgoBytes: null }],
      folders: [
        { key: "opencode", bytes: 30 * GB, inDockerVolume: false },
        { key: "claude", bytes: 2 * GB, inDockerVolume: true },
      ],
      elsewhereBytes: 0,
      reservedBytes: 0,
      backupsBytes: 1 * GB,
      databaseBytes: null,
      weekAgoParts: null,
    });
    const part = (k: string) => b.parts.find((p) => p.key === k)!;
    expect(part("opencode").ceiling).toBe(ceilingFor("opencode"));
    expect(part("images").ceiling).toBeUndefined();
    expect(part("backups").ceiling).toBeUndefined();
    // A folder this host keeps in a Docker volume is listed apart, and still carries its ceiling.
    expect(b.apart.find((p) => p.key === "claude")!.ceiling).toBe(ceilingFor("claude"));
  });
});

// BOS-3603: a folder the runner says sits inside another one is "of which" on the card and not added to the sum.
describe("the disk card marks a folder that sits inside another (BOS-3603)", () => {
  const input = (folders: Folder[]) => ({
    usedBytes: 300 * GB,
    docker: [],
    folders,
    elsewhereBytes: 0,
    reservedBytes: 0,
    backupsBytes: null,
    databaseBytes: null,
    weekAgoParts: null,
  });
  const nested = { key: "opencode" as const, bytes: 75 * GB, inDockerVolume: false, insideKey: "runnerData" as const };
  const holder = { key: "runnerData" as const, bytes: 87 * GB, inDockerVolume: false };

  it("OpenCode history inside the working data is marked, kept in the list, and left out of the sum", () => {
    const b = diskBreakdown(input([holder, nested]));
    expect(b.parts.map((p) => [p.key, p.insideKey ?? null])).toEqual([["runnerData", null], ["opencode", "runnerData"]]);
    expect(b.sum).toBe(87 * GB);
    expect(b.overlap).toBe(0);
    expect(b.parts[1]!.note).toContain("already counted in Runner working data");
  });
  it("a holder that is not on the card as an added line leaves the nested folder as a line of its own", () => {
    const missing = diskBreakdown(input([nested]));
    expect(missing.parts[0]!.insideKey).toBeUndefined();
    expect(missing.sum).toBe(75 * GB);
    const inVolume = diskBreakdown(input([{ ...holder, inDockerVolume: true }, nested]));
    expect(inVolume.parts.find((p) => p.key === "opencode")!.insideKey).toBeUndefined();
    expect(inVolume.sum).toBe(75 * GB);
  });
  it("two runners add up, and the folder stays inside only when every runner says so", () => {
    const rep = (f: Folder[]) => ({ totalBytes: 100 * GB, folders: f });
    const both = foldersOnThisDisk([rep([holder, nested]), rep([holder, nested])], 100 * GB).here;
    expect(both.find((f) => f.key === "opencode")).toEqual({ key: "opencode", bytes: 150 * GB, inDockerVolume: false, insideKey: "runnerData", runners: 2 });
    const oneSilent = foldersOnThisDisk([rep([holder, nested]), rep([holder, { ...nested, insideKey: undefined }])], 100 * GB).here;
    expect(oneSilent.find((f) => f.key === "opencode")!.insideKey).toBeUndefined();
    const older = foldersOnThisDisk([rep([holder, { key: "opencode", bytes: 1 * GB, inDockerVolume: false }])], 100 * GB).here;
    expect("insideKey" in older[1]!).toBe(false);
  });
});

/** A real calendar day from a November day number (31 is 1 December). */
const day = (n: number) => new Date(Date.UTC(2026, 10, n)).toISOString().slice(0, 10);
/** One reading a day for the days given, oldest first, ending on `last` (a November day number; 31 is 1 December). */
const series = (key: string, sizes: number[], last: number): DayParts[] => sizes.map((bytes, i) => ({ day: day(last - (sizes.length - 1 - i)), parts: { [key]: bytes } }));

describe("growthRun (pure)", () => {
  const at = new Date("2026-11-30T10:00:00Z");
  it("counts the days in a row it grew, ending at the newest reading, and how much in all", () => {
    expect(growthRun("claude", series("claude", [10 * GB, 11 * GB, 13 * GB, 14 * GB], 30), at)).toEqual({ days: 3, bytes: 4 * GB });
  });
  it("a day that did not grow ends the run", () => {
    expect(growthRun("claude", series("claude", [10 * GB, 11 * GB, 11 * GB, 12 * GB], 30), at).days).toBe(1);
  });
  it("a missing day ends the run (a gap is not growth)", () => {
    const rows = [...series("claude", [10 * GB, 11 * GB], 27), ...series("claude", [12 * GB, 13 * GB], 30)];
    expect(growthRun("claude", rows, at).days).toBe(1);
  });
  it("before today's first reading, yesterday's is the newest", () => {
    const early = new Date("2026-12-01T00:10:00Z");
    expect(growthRun("claude", series("claude", [10 * GB, 11 * GB, 12 * GB], 30), early).days).toBe(2);
  });
  it("never counts more than 7 steps (8 readings)", () => {
    const sizes = Array.from({ length: 12 }, (_, i) => (10 + i) * GB);
    expect(growthRun("claude", series("claude", sizes, 30), at).days).toBe(8);
  });
});

describe("the watch (pure)", () => {
  const t0 = new Date("2026-11-30T10:00:00Z");
  const cap = (key: string) => (key === "opencode" ? 20 * GB : null);
  const hours = (n: number) => new Date(t0.getTime() + n * 3_600_000);

  // BOS-3475 review: two companies' runners, each under the ceiling its own clean-up keeps to, must not hold a fault open.
  it("holds the sum of two runners' folders against twice the one-runner ceiling, on the card and in the watch", () => {
    const one = ceilingFor("opencode")!;
    const watched = (bytes: number) => nextWatch({}, [{ key: "opencode", bytes, runners: 2 }], [], t0).opencode!;
    expect(watched(1.5 * one)).toMatchObject({ ceiling: 2 * one, aboveSince: null });
    expect(watched(2.5 * one).aboveSince).toBe(t0.toISOString());
    expect(nextWatch({}, [{ key: "opencode", bytes: 1.5 * one }], [], t0).opencode!.aboveSince).toBe(t0.toISOString());
    const card = diskBreakdown({ usedBytes: 100 * GB, docker: [], folders: [{ key: "opencode", bytes: 1.5 * one, inDockerVolume: false, runners: 2 }], elsewhereBytes: 0, reservedBytes: 0, backupsBytes: null, databaseBytes: null, weekAgoParts: null });
    expect(card.parts[0]!.ceiling).toBe(2 * one);
  });

  it("starts the clock on the first reading above the ceiling, keeps it while above, and drops it when under", () => {
    const w1 = nextWatch({}, [{ key: "opencode", bytes: 25 * GB }], [], t0, cap);
    expect(w1.opencode!.aboveSince).toBe(t0.toISOString());
    const w2 = nextWatch(w1, [{ key: "opencode", bytes: 26 * GB }], [], hours(5), cap);
    expect(w2.opencode!.aboveSince).toBe(t0.toISOString());
    const w3 = nextWatch(w2, [{ key: "opencode", bytes: 19 * GB }], [], hours(6), cap);
    expect(w3.opencode!.aboveSince).toBeNull();
    const w4 = nextWatch(w3, [{ key: "opencode", bytes: 21 * GB }], [], hours(7), cap);
    expect(w4.opencode!.aboveSince).toBe(hours(7).toISOString());
  });

  it("flags over its ceiling only after 24 hours", () => {
    const w = nextWatch({}, [{ key: "opencode", bytes: 25 * GB }], [], t0, cap).opencode!;
    expect(flagOf("opencode", w, hours(23))).toBeNull();
    expect(flagOf("opencode", w, hours(24))).toMatchObject({ mode: "over", bytes: 25 * GB, ceiling: 20 * GB, hours: 24 });
  });

  it("a folder with no ceiling is flagged only after 7 growing days that add up to the floor", () => {
    const grow = (step: number): FolderWatch => nextWatch({}, [{ key: "claude", bytes: 20 * GB }], series("claude", Array.from({ length: 8 }, (_, i) => 10 * GB + i * step), 30), t0, cap).claude!;
    expect(flagOf("claude", grow(2 * GB), t0)).toMatchObject({ mode: "growing", days: 7 });
    // 7 days in a row, but 7 MB in all: a log file, not a leak.
    expect(flagOf("claude", grow(1024 ** 2), t0)).toBeNull();
    expect(GROWTH_FLOOR_BYTES).toBeGreaterThan(7 * 1024 ** 2);
  });

  it("a folder that is no longer reported keeps its watch for 3 days, then goes", () => {
    const w1 = nextWatch({}, [{ key: "opencode", bytes: 25 * GB }], [], t0, cap);
    expect(nextWatch(w1, [], [], new Date(t0.getTime() + 2 * 86_400_000), cap).opencode).toBeDefined();
    expect(nextWatch(w1, [], [], new Date(t0.getTime() + 4 * 86_400_000), cap).opencode).toBeUndefined();
  });
});

type Ctx = Awaited<ReturnType<typeof setup>>;
let ctx: Ctx;
let clock: Date;

async function setup() {
  clock = new Date("2026-11-30T10:00:00Z");
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const cookie = await signedInOwner(db);
  const res = await built.app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "App Co" } });
  const companyId = (res.json() as { company: { id: string } }).company.id;
  const faultCards = () => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`));
  const closer = () => alertClearing(db, { isConnected: () => false, hasRoom: async () => true, now: () => clock });
  return { db, close: async () => (await built.app.close(), await close()), built, companyId, faultCards, closer };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

const cap = (key: string) => (key === "opencode" ? 20 * GB : null);
const track = (folders: { key: string; bytes: number }[], rows: DayParts[] = []) => trackFolders(ctx.db, folders, rows, clock, cap);
const advance = (hours: number) => {
  clock = new Date(clock.getTime() + hours * 3_600_000);
};

describe("the CEO fault (BOS-3548)", () => {
  it("raises nothing until a folder has been above its ceiling for 24 hours, then one fault that names the folder, its size and its ceiling", async () => {
    await track([{ key: "opencode", bytes: 30 * GB }]);
    expect((await ctx.built.ledger.pass()).raised).toBe(0);
    advance(23);
    await track([{ key: "opencode", bytes: 31 * GB }]);
    expect((await ctx.built.ledger.pass()).raised).toBe(0);
    expect(await ctx.faultCards()).toHaveLength(0);
    advance(1);
    await track([{ key: "opencode", bytes: 32 * GB }]);
    expect((await ctx.built.ledger.pass()).raised).toBe(1);
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain('"OpenCode run history"');
    expect(cards[0]!.question).toContain("32.0 GB");
    expect(cards[0]!.question).toContain("ceiling of 20.0 GB");
    expect((cards[0]!.context as { fault: { kind: string; key: string }; ladder: { rung: string } }).fault).toEqual({ kind: "folder-over-ceiling", key: "folder-over-ceiling:opencode" });
    expect((cards[0]!.context as { ladder: { rung: string } }).ladder.rung).toBe("ceo");
    // The next minute adds nothing.
    expect((await ctx.built.ledger.pass()).raised).toBe(0);
    expect(await ctx.faultCards()).toHaveLength(1);
  });

  it("the fault closes by itself once the folder is back under its ceiling, and not before", async () => {
    await track([{ key: "opencode", bytes: 30 * GB }]);
    advance(25);
    await track([{ key: "opencode", bytes: 30 * GB }]);
    await ctx.built.ledger.pass();
    expect(await ctx.closer().check()).toBe(0);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);
    advance(1);
    await track([{ key: "opencode", bytes: 19 * GB }]);
    expect(await ctx.closer().check()).toBe(1);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(0);
  });

  it("an answered fault is not raised again every minute while the folder stays over; a new stretch above the ceiling raises a new one", async () => {
    await track([{ key: "opencode", bytes: 30 * GB }]);
    advance(25);
    await track([{ key: "opencode", bytes: 30 * GB }]);
    await ctx.built.ledger.pass();
    await ctx.db.update(decisions).set({ status: "answered", answer: "Got it" }).where(eq(decisions.companyId, ctx.companyId));
    expect((await ctx.built.ledger.pass()).raised).toBe(0);
    expect(await ctx.faultCards()).toHaveLength(1);
    // Back under: the stretch is over and the pass forgets it.
    advance(1);
    await track([{ key: "opencode", bytes: 10 * GB }]);
    await ctx.built.ledger.pass();
    expect(await readRaised(ctx.db)).toEqual({});
    // Over again for another 24 hours: a second fault.
    advance(1);
    await track([{ key: "opencode", bytes: 30 * GB }]);
    advance(25);
    await track([{ key: "opencode", bytes: 30 * GB }]);
    expect((await ctx.built.ledger.pass()).raised).toBe(1);
    expect(await ctx.faultCards()).toHaveLength(2);
  });

  it("a folder with no ceiling that grew on 7 days in a row raises a fault saying so; a flat day closes it", async () => {
    const eight = Array.from({ length: 8 }, (_, i) => (10 + 2 * i) * GB);
    await track([{ key: "claude", bytes: 24 * GB }], series("claude", eight, 30));
    expect((await ctx.built.ledger.pass()).raised).toBe(1);
    const [card] = await ctx.faultCards();
    expect(card!.question).toContain('"Claude run history"');
    expect(card!.question).toContain("7 days in a row");
    expect(card!.question).toContain("no ceiling");
    expect(card!.question).toContain("docs/36-folder-ceilings.md");
    expect(await ctx.closer().check()).toBe(0);
    // The next day it did not grow.
    advance(24);
    await track([{ key: "claude", bytes: 24 * GB }], series("claude", [...eight, 24 * GB], 31));
    expect(await ctx.closer().check()).toBe(1);
  });

  it("6 growing days, a gap, or a few kilobytes a day raise nothing", async () => {
    const six = Array.from({ length: 7 }, (_, i) => (10 + 2 * i) * GB);
    await track([{ key: "claude", bytes: 22 * GB }], series("claude", six, 30));
    await track([{ key: "workspaces", bytes: 5 * GB }], series("workspaces", Array.from({ length: 8 }, (_, i) => 5 * GB + i * 1024), 30));
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("a ceiling set on a folder that was growing ends the growth fault's reason: the folder is judged against the ceiling instead", async () => {
    const eight = Array.from({ length: 8 }, (_, i) => (10 + 2 * i) * GB);
    await trackFolders(ctx.db, [{ key: "opencode", bytes: 24 * GB }], series("opencode", eight, 30), clock, () => null);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    // The same folder, now with a 30 GB ceiling it is under: the closer sees no reason left.
    await trackFolders(ctx.db, [{ key: "opencode", bytes: 24 * GB }], series("opencode", eight, 30), new Date(clock.getTime() + 3_600_000), () => 30 * GB);
    advance(1);
    expect(await ctx.closer().check()).toBe(1);
  });

  it("Claude's run history over 3 GB raises the fault against the ceiling in code, and closes it when it is back under (BOS-4102)", async () => {
    // No stand-in ceiling here: this is the one the server uses.
    const reading = (gb: number) => trackFolders(ctx.db, [{ key: "claude", bytes: gb * GB }], [], clock);
    await reading(5.7);
    advance(24);
    await reading(5.7);
    expect((await ctx.built.ledger.pass()).raised).toBe(1);
    const [card] = await ctx.faultCards();
    expect(card!.question).toContain('"Claude run history"');
    expect(card!.question).toContain("ceiling of 3.0 GB");
    advance(1);
    await reading(2.9);
    expect(await ctx.closer().check()).toBe(1);
  });
});
