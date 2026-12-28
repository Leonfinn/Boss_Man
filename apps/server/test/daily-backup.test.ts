// BOS-2176: the daily backup's status line and its one overdue alert. The backup service writes two settings rows
// (scripts/daily-backup.sh); the server only reads them.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { settings } from "../src/db/schema.js";
import { alertClearing, clearWhenOf } from "../src/services/alert-clearing.js";
import { kindCeiling, kindRow } from "../src/services/alert-kinds.js";
import { backupFreshReason, backupSteps, dailyBackupService, dailyBackupStatus, FAILED_KEY, LAST_KEY, trueNasProject } from "../src/services/daily-backup.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
const T0 = new Date("2026-11-21T09:00:00Z");
const hours = (h: number) => new Date(T0.getTime() + h * 3_600_000);

beforeEach(async () => {
  ({ db, close } = await openPglite());
});
afterEach(async () => {
  await close();
});

const put = (key: string, value: unknown) => db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });

function service(now: () => Date, raised: Array<Record<string, unknown>>, open = () => false) {
  return dailyBackupService(db, {
    now,
    homeCompany: async () => "co-1",
    isOpen: async () => open(),
    raise: async (i) => (raised.push(i), { id: "card-1" }),
  });
}

describe("daily backup status", () => {
  it("says nothing yet when no backup was recorded, and shows the time of the newest one once there is one", async () => {
    expect(await dailyBackupStatus(db, T0)).toMatchObject({ lastAt: null, failed: null, stale: false });
    await put(LAST_KEY, { at: "2026-11-21T03:00:00.000Z", file: "daily-2026-11-21-0300.sql.gz", bytes: 1234 });
    expect(await dailyBackupStatus(db, T0)).toMatchObject({ lastAt: "2026-11-21T03:00:00.000Z", file: "daily-2026-11-21-0300.sql.gz", bytes: 1234, stale: false });
  });

  it("carries the last failure, and ignores rows that are not shaped like the script writes them", async () => {
    await put(FAILED_KEY, { at: "2026-11-21T08:00:00Z", message: "The database dump failed" });
    expect((await dailyBackupStatus(db, T0)).failed).toEqual({ at: "2026-11-21T08:00:00Z", message: "The database dump failed" });
    await put(LAST_KEY, { at: "not a date" });
    expect((await dailyBackupStatus(db, T0)).lastAt).toBeNull();
  });

  it("is stale only after 36 hours", async () => {
    await put(LAST_KEY, { at: T0.toISOString(), file: "f", bytes: 1 });
    expect((await dailyBackupStatus(db, hours(35.9))).stale).toBe(false);
    expect((await dailyBackupStatus(db, hours(36.1))).stale).toBe(true);
  });
});

describe("backupSteps", () => {
  it("says how to start it when the host has reported no compose command", () => {
    const s = backupSteps(null);
    expect(s).toContain("doesn't have this server's compose command");
    expect(s).toContain("Settings → Server and runner → This server");
    expect(s).toContain("up -d --no-deps backup");
    expect(s).toContain("ps backup");
    expect(s).toContain("logs --tail 30 backup");
    expect(s).toContain("Do not leave out --no-deps");
    expect(s).toContain("every 15 minutes");
    // No guessed checkout folder or compose files.
    expect(s).not.toContain("cd ");
    expect(s).not.toContain("run these one at a time");
  });

  it("treats a blank command the same as none", () => {
    expect(backupSteps("")).toBe(backupSteps(null));
  });

  it("puts each step on its own line with the host's reported compose command", () => {
    const cmd = "cd /srv/example/boss-man/src && docker compose -f docker-compose.yml -f deploy/truenas.yml";
    expect(backupSteps(cmd)).toBe(
      `What to do: on the machine that runs Boss Man, run these one at a time:\n1. ${cmd} up -d --no-deps backup\n2. ${cmd} ps backup\n3. ${cmd} logs --tail 30 backup\nIf the disk is full, free some space; the backups restart by themselves (a pass runs every 15 minutes).`,
    );
    expect(backupSteps(cmd)).not.toContain("doesn't have this server's compose command");
    expect(backupSteps(cmd)).not.toContain("up -d backup");
  });
});

describe("TrueNAS app (BOS-4545)", () => {
  const env = (url: string) => ({ BOSSMAN_UPDATER_URL: url });

  it("is told apart by TrueNAS's ix- project name in the updater's address", () => {
    expect(trueNasProject(env("http://ix-boss-man-updater:3110"))).toBe("ix-boss-man");
    expect(trueNasProject(env("http://boss-man-updater:3110"))).toBeNull();
    expect(trueNasProject(env("http://updater:3110"))).toBeNull();
    expect(trueNasProject({})).toBeNull();
  });

  it("raises the card with System → Shell steps and no folder, settings file or compose command", async () => {
    const raised: Array<Record<string, unknown>> = [];
    const s = dailyBackupService(db, { now: () => hours(37), homeCompany: async () => "co-1", isOpen: async () => false, raise: async (i) => (raised.push(i), { id: "c" }), composeCmd: async () => null, imageInstall: () => true, appProject: () => "ix-boss-man" });
    await put(LAST_KEY, { at: T0.toISOString(), file: "f", bytes: 1 });
    await s.check();
    const q = String(raised[0]!.question);
    expect(q).toContain("System → Shell");
    expect(q).toContain("docker start ix-boss-man-backup-1");
    expect(q).toContain("docker logs --tail 30 ix-boss-man-backup-1");
    for (const absent of ["images.env", "docker-compose", "docker compose", "go to the folder"]) expect(q).not.toContain(absent);
  });
});

describe("daily backup alert", () => {
  it("gives an install with no backup yet 36 hours from the first look, then raises one owner alert, once", async () => {
    const raised: Array<Record<string, unknown>> = [];
    let now = T0;
    const s = service(() => now, raised, () => raised.length > 0);
    expect(await s.check()).toEqual({ raised: false }); // starts the clock
    now = hours(35);
    expect(await s.check()).toEqual({ raised: false });
    now = hours(37);
    expect(await s.check()).toEqual({ raised: true });
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ kind: "daily_backup_stale", from: "owner", dedupeKey: "alert:daily-backup", clearWhen: [{ kind: "backupFresh" }] });
    // No host facts reported: says so in words and still warns about --no-deps, never a guessed folder.
    expect(String(raised[0]!.question)).toContain("up -d --no-deps backup");
    expect(String(raised[0]!.question)).toContain("doesn't have this server's compose command");
    now = hours(80);
    expect(await s.check()).toEqual({ raised: false }); // the card is open: no second one
    expect(raised).toHaveLength(1);
  });

  it("builds the owner's commands from the host's compose command, with --no-deps", async () => {
    const raised: Array<Record<string, unknown>> = [];
    const cmd = "cd /srv/example/boss-man/src && docker compose -f docker-compose.yml -f deploy/truenas.yml";
    const s = dailyBackupService(db, { now: () => hours(40), homeCompany: async () => "co-1", isOpen: async () => false, raise: async (i) => (raised.push(i), { id: "c" }), composeCmd: async () => cmd });
    await put(LAST_KEY, { at: T0.toISOString(), file: "f", bytes: 1 });
    await s.check();
    const q = String(raised[0]!.question);
    expect(q).toContain(`${cmd} up -d --no-deps backup`);
    expect(q).toContain(`${cmd} ps backup`);
    expect(q).toContain(`${cmd} logs --tail 30 backup`);
    expect(q).not.toContain("up -d backup");
  });

  it("on an image install (BOS-2817) 37 hours with no backup raises the card with the image install's own commands, not the checkout's", async () => {
    const raised: Array<Record<string, unknown>> = [];
    const s = dailyBackupService(db, { now: () => hours(37), homeCompany: async () => "co-1", isOpen: async () => false, raise: async (i) => (raised.push(i), { id: "c" }), composeCmd: async () => null, imageInstall: () => true });
    await put(LAST_KEY, { at: T0.toISOString(), file: "f", bytes: 1 });
    await s.check();
    const q = String(raised[0]!.question);
    expect(q).toContain("docker compose --env-file images.env -f docker-compose.images.yml up -d backup");
    expect(q).not.toContain("the checkout");
    expect(q).not.toContain("--no-deps");
  });

  it("raises when the newest backup is over 36 hours old and names the failure; a fresh one stays quiet", async () => {
    const raised: Array<Record<string, unknown>> = [];
    await put(LAST_KEY, { at: T0.toISOString(), file: "f", bytes: 1 });
    await put(FAILED_KEY, { at: hours(30).toISOString(), message: "The database dump failed" });
    const fresh = service(() => hours(20), raised);
    await fresh.check();
    expect(raised).toHaveLength(0);
    const late = service(() => hours(40), raised);
    await late.check();
    expect(raised).toHaveLength(1);
    expect(String(raised[0]!.question)).toContain("The last attempt failed: The database dump failed.");
  });

  it("a failure reason that already ends with a full stop (the script's next step) gets no second one", async () => {
    const raised: Array<Record<string, unknown>> = [];
    const message = "The database dump failed. Check that the database is running and that the disk has free space. Boss Man tries again in 15 minutes.";
    await put(LAST_KEY, { at: T0.toISOString(), file: "f", bytes: 1 });
    await put(FAILED_KEY, { at: hours(30).toISOString(), message });
    await service(() => hours(40), raised).check();
    expect(raised).toHaveLength(1);
    const q = String(raised[0]!.question);
    expect(q).toContain(`The last attempt failed: ${message}`);
    expect(q).not.toContain("15 minutes..");
  });

  it("the card closes by itself once a new backup is recorded, and a new overdue spell can raise again", async () => {
    await put(LAST_KEY, { at: T0.toISOString(), file: "f", bytes: 1 });
    expect(await backupFreshReason(db, hours(40))).toBeNull();
    await put(LAST_KEY, { at: hours(39).toISOString(), file: "g", bytes: 1 });
    expect(await backupFreshReason(db, hours(40))).toContain("a new automatic backup was saved");
    const raised: Array<Record<string, unknown>> = [];
    await service(() => hours(80), raised).check(); // 41 hours after the new one, nothing open
    expect(raised).toHaveLength(1);
  });

  it("is an owner-level kind whose closer is registered", async () => {
    expect(kindCeiling("daily_backup_stale", undefined)).toBe("owner");
    expect(kindRow("daily_backup_stale", undefined).topRung).toBe("owner");
    expect(clearWhenOf({ clearWhen: [{ kind: "backupFresh" }] })).toEqual([{ kind: "backupFresh" }]);
    expect(typeof alertClearing).toBe("function");
  });
});
