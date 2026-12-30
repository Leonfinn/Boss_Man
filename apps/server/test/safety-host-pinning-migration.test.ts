// BOS-5083: the safety_host_pinning migration marks fence_off_while_working = true ONLY for existing unpinned
// chosen Offs whose runner currently reports a working fence (full or partial), and pins fence_off_fingerprint
// from the runner's stored platform for unpinned chosen Offs whose runner reports unavailable, so a server
// upgrade never holds tasks or raises a card before the runner's next report arrives.
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { SandboxReport } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { companies, decisions, runners } from "../src/db/schema.js";
import {
  agentHold,
  featureStates,
  FENCE_HELD,
  fenceDefaultSweep,
  fenceHold,
  isFenceChosenOff,
  reconcileSandboxSafety,
} from "../src/services/fence-default.js";

const HOST_A = "a".repeat(32);
const HOST_B = "b".repeat(32);

const drizzle = new URL("../drizzle/", import.meta.url);
const file = readdirSync(drizzle).find((f) => f.endsWith("_safety_host_pinning.sql"))!;
const UPDATES = readFileSync(new URL(file, drizzle), "utf8")
  .split("--> statement-breakpoint")
  .filter((s) => /^UPDATE /m.test(s));

const mkSandbox = (level: SandboxReport["level"], o: { withPlatform?: boolean; hostId?: string; kernel?: string; dockerVersion?: string } = {}): SandboxReport => ({
  landlockAbi: level === "unavailable" ? 0 : level === "partial" ? 4 : 6,
  errno: null,
  level,
  missing: [],
  userns: false,
  probe: level !== "unavailable",
  guard: { state: "on", reason: "refused at once", errno: null, ms: 2 },
  ...(o.withPlatform === false
    ? {}
    : {
        platform: {
          kernel: o.kernel ?? "6.1.0-test",
          dockerVersion: o.dockerVersion ?? "27.0.1",
          osType: "linux",
          ...(o.hostId ? { hostId: o.hostId } : {}),
        },
      }),
});

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe("migration safety_host_pinning: legacy fence Off backfill", () => {
  it("sets fence_off_while_working=true on working runners and pins fence_off_fingerprint on unavailable runners", async () => {
    const opened = await openPglite();
    close = opened.close;
    const { db } = opened;
    const now = new Date();

    const mk = async (
      name: string,
      coVals: Partial<typeof companies.$inferInsert>,
      level: SandboxReport["level"] | null,
      sandboxOpts?: { withPlatform?: boolean },
    ) => {
      const [co] = await db.insert(companies).values({ name, ...coVals }).returning();
      await db.insert(runners).values({
        companyId: co!.id,
        tokenHash: name,
        sandbox: level ? mkSandbox(level, sandboxOpts) : null,
        sandboxCheckedAt: level ? now : null,
      });
      return co!.id;
    };

    const fullUnpinned = await mk("full-unpinned", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: null }, "full");
    const partialUnpinned = await mk("partial-unpinned", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: null }, "partial");
    const unavailableUnpinned = await mk("unavail-unpinned", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: null }, "unavailable");
    const unavailableNoPlat = await mk("unavail-noplat", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: null }, "unavailable", { withPlatform: false });
    const unavailableAlreadyPinned = await mk("unavail-pinned", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: "5.15.0-old|docker 25.0.0|linux" }, "unavailable");
    const unavailableUnchosen = await mk("unavail-unchosen", { fenceMode: "off", fenceModeChosenAt: null, fenceOffFingerprint: null }, "unavailable");
    const noReportUnpinned = await mk("noreport-unpinned", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: null }, null);
    const fullUnchosen = await mk("full-unchosen", { fenceMode: "off", fenceModeChosenAt: null, fenceOffFingerprint: null }, "full");
    const fullAlreadyPinned = await mk("full-pinned", { fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux" }, "full");
    const fullWatch = await mk("full-watch", { fenceMode: "watch", fenceModeChosenAt: now, fenceOffFingerprint: null }, "full");

    expect(UPDATES.length).toBe(2);
    for (const stmt of UPDATES) await db.execute(sql.raw(stmt));

    const row = async (id: string) =>
      (await db.select({ working: companies.fenceOffWhileWorking, fp: companies.fenceOffFingerprint, hostId: companies.fenceOffHostId }).from(companies).where(eq(companies.id, id)))[0]!;

    expect(await row(fullUnpinned)).toEqual({ working: true, fp: null, hostId: null });
    expect(await row(partialUnpinned)).toEqual({ working: true, fp: null, hostId: null });
    expect(await row(unavailableUnpinned)).toEqual({ working: false, fp: "6.1.0-test|docker 27.0.1|linux", hostId: null });
    expect(await row(unavailableNoPlat)).toEqual({ working: false, fp: null, hostId: null });
    expect(await row(unavailableAlreadyPinned)).toEqual({ working: false, fp: "5.15.0-old|docker 25.0.0|linux", hostId: null });
    expect(await row(unavailableUnchosen)).toEqual({ working: false, fp: null, hostId: null });
    expect(await row(noReportUnpinned)).toEqual({ working: false, fp: null, hostId: null });
    expect(await row(fullUnchosen)).toEqual({ working: false, fp: null, hostId: null });
    expect(await row(fullAlreadyPinned)).toEqual({ working: false, fp: "6.1.0-test|docker 27.0.1|linux", hostId: null });
    expect(await row(fullWatch)).toEqual({ working: false, fp: null, hostId: null });
  });

  it("keeps an upgraded unpinned Off on an unavailable runner unheld with no card before any new report, then binds hostId on the first report", async () => {
    const opened = await openPglite();
    close = opened.close;
    const { db } = opened;
    const now = new Date();
    const storedSandbox = mkSandbox("unavailable");

    const [co] = await db
      .insert(companies)
      .values({ name: "Upgraded", fenceMode: "off", fenceModeChosenAt: now, fenceOffFingerprint: null })
      .returning();
    const [runner] = await db
      .insert(runners)
      .values({ companyId: co!.id, tokenHash: "upgraded", sandbox: storedSandbox, sandboxCheckedAt: now })
      .returning();

    for (const stmt of UPDATES) await db.execute(sql.raw(stmt));

    // BEFORE any new runner report arrives: gate, Settings state, and sweep must all treat the choice as active.
    const migrated = (await db.select().from(companies).where(eq(companies.id, co!.id)))[0]!;
    expect(migrated).toMatchObject({
      fenceOffWhileWorking: false,
      fenceOffHostId: null,
      fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux",
    });
    expect(isFenceChosenOff(migrated, storedSandbox.platform)).toBe(true);
    expect(fenceHold(migrated, storedSandbox.level, storedSandbox.platform)).toBeNull();
    expect(agentHold(migrated, storedSandbox, now, { requireProof: true, now })).toBeNull();
    expect(featureStates(migrated, storedSandbox).fence.runWithout).toBe(true);
    expect(await fenceDefaultSweep(db, now)).toEqual({ raised: 0, heldCards: 0, released: 0 });
    expect(await db.select().from(decisions).where(eq(decisions.companyId, co!.id))).toHaveLength(0);

    // First post-upgrade report with hostId binds HOST_A with no spurious update notice.
    const notices: Array<{ title: string; body: string }> = [];
    const notify = async (n: { title: string; body: string }) => notices.push({ title: n.title, body: n.body });
    const t1 = new Date(now.getTime() + 60_000);
    const firstReport = mkSandbox("unavailable", { hostId: HOST_A });
    await reconcileSandboxSafety(db, runner!.id, firstReport, t1, { notify });
    const bound = (await db.select().from(companies).where(eq(companies.id, co!.id)))[0]!;
    expect(bound).toMatchObject({ fenceOffHostId: `${HOST_A}|linux`, fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux" });
    expect(notices).toHaveLength(0);

    // Routine kernel+Docker update on HOST_A keeps the choice and sends one notice.
    const t2 = new Date(now.getTime() + 120_000);
    const updatedReport = mkSandbox("unavailable", { hostId: HOST_A, kernel: "6.18.0-rpi", dockerVersion: "29.10.2" });
    await reconcileSandboxSafety(db, runner!.id, updatedReport, t2, { notify });
    const afterUpdate = (await db.select().from(companies).where(eq(companies.id, co!.id)))[0]!;
    expect(agentHold(afterUpdate, updatedReport, t2, { requireProof: true, now: t2 })).toBeNull();
    expect(await fenceDefaultSweep(db, t2)).toEqual({ raised: 0, heldCards: 0, released: 0 });
    expect(notices).toHaveLength(1);

    // Moving to HOST_B holds and raises a card.
    const t3 = new Date(now.getTime() + 180_000);
    const movedReport = mkSandbox("unavailable", { hostId: HOST_B, kernel: "6.18.0-rpi", dockerVersion: "29.10.2" });
    await reconcileSandboxSafety(db, runner!.id, movedReport, t3, { notify });
    const afterMove = (await db.select().from(companies).where(eq(companies.id, co!.id)))[0]!;
    expect(agentHold(afterMove, movedReport, t3, { requireProof: true, now: t3 })).toBe(FENCE_HELD);
    expect(await fenceDefaultSweep(db, t3)).toMatchObject({ heldCards: 1 });
  });
});
