// BOS-5083: the safety_host_pinning migration marks fence_off_while_working = true ONLY for existing unpinned
// chosen Offs whose runner currently reports a working fence (full or partial), never for unavailable/unreported runners.
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { SandboxReport } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { companies, runners } from "../src/db/schema.js";

const drizzle = new URL("../drizzle/", import.meta.url);
const file = readdirSync(drizzle).find((f) => f.endsWith("_safety_host_pinning.sql"))!;
const UPDATES = readFileSync(new URL(file, drizzle), "utf8")
  .split("--> statement-breakpoint")
  .filter((s) => /^UPDATE /m.test(s));

const mkSandbox = (level: SandboxReport["level"]): SandboxReport => ({
  landlockAbi: level === "unavailable" ? 0 : level === "partial" ? 4 : 6,
  errno: null,
  level,
  missing: [],
  userns: false,
  probe: level !== "unavailable",
  guard: { state: "on", reason: "refused at once", errno: null, ms: 2 },
  platform: { kernel: "6.1.0-test", dockerVersion: "27.0.1", osType: "linux" },
});

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe("migration safety_host_pinning: fence_off_while_working backfill", () => {
  it("sets fence_off_while_working=true only on unpinned chosen Offs whose runner can fence", async () => {
    const opened = await openPglite();
    close = opened.close;
    const { db } = opened;
    const now = new Date();

    const mk = async (
      name: string,
      coVals: Partial<typeof companies.$inferInsert>,
      level: SandboxReport["level"] | null,
    ) => {
      const [co] = await db.insert(companies).values({ name, ...coVals }).returning();
      await db.insert(runners).values({
        companyId: co!.id,
        tokenHash: name,
        sandbox: level ? mkSandbox(level) : null,
        sandboxCheckedAt: level ? now : null,
      });
      return co!.id;
    };

    const fullUnpinned = await mk("full-unpinned", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: null }, "full");
    const partialUnpinned = await mk("partial-unpinned", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: null }, "partial");
    const unavailableUnpinned = await mk("unavail-unpinned", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: null }, "unavailable");
    const noReportUnpinned = await mk("noreport-unpinned", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: null }, null);
    const fullUnchosen = await mk("full-unchosen", { fenceMode: "off", fenceModeChosenAt: null, fenceOffFingerprint: null }, "full");
    const fullAlreadyPinned = await mk("full-pinned", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux" }, "full");
    const fullWatch = await mk("full-watch", { fenceMode: "watch", fenceModeChosenAt: now, fenceOffFingerprint: null }, "full");

    expect(UPDATES.length).toBeGreaterThan(0);
    for (const stmt of UPDATES) await db.execute(sql.raw(stmt));

    const flag = async (id: string) => (await db.select({ f: companies.fenceOffWhileWorking }).from(companies).where(eq(companies.id, id)))[0]!.f;
    expect(await flag(fullUnpinned)).toBe(true);
    expect(await flag(partialUnpinned)).toBe(true);
    expect(await flag(unavailableUnpinned)).toBe(false);
    expect(await flag(noReportUnpinned)).toBe(false);
    expect(await flag(fullUnchosen)).toBe(false);
    expect(await flag(fullAlreadyPinned)).toBe(false);
    expect(await flag(fullWatch)).toBe(false);
  });
});
