// BOS-2674: a host warning seen in 2 different host reports tells the CEO once; it closes when the host stops reporting it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { companies, decisions, settings } from "../src/db/schema.js";
import { clearWhenOf } from "../src/services/alert-clearing.js";
import { kindCeiling } from "../src/services/alert-kinds.js";
import { HOST_FACTS_KEY, type HostFactsRecord } from "../src/services/host-facts.js";
import { hostWarningGoneReason, hostWarningService, warningKeys } from "../src/services/host-warnings.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await openPglite());
});
afterEach(async () => {
  await close();
});

const NOW = new Date("2026-11-26T12:00:00Z");
const fact = (value: string) => ({ value, source: "host" as const, at: "x" });
const rec = (reportedAt: string, facts: Record<string, string>): HostFactsRecord => ({ hostName: "host-a", reportedAt, facts: Object.fromEntries(Object.entries(facts).map(([k, v]) => [k, fact(v)])) });

function setup(open = false) {
  const raised: Array<Record<string, unknown>> = [];
  let current = rec("2026-11-26T11:59:00Z", {});
  const svc = hostWarningService(db, {
    now: () => NOW,
    facts: async () => current,
    homeCompany: async () => "co-1",
    isOpen: async () => open || raised.length > 0,
    raise: async (i) => (raised.push(i), { id: "card" }),
  });
  return { svc, raised, report: (at: string, facts: Record<string, string>) => (current = rec(at, facts)) };
}

describe("warningKeys", () => {
  const f = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));
  it("lists failing checks and add-ons that are not running, and nothing else", () => {
    expect(warningKeys(f({ "check.container_status.unhealthy": "1", "check.container_status.total": "9", "addon.ntfy": "stopped", "addon.penpot": "running", "repo.probe": "ok" }))).toEqual(["addon.ntfy", "check.container_status.unhealthy"]);
  });
  it("treats an add-on taken down on purpose as not a warning, but a crashed one still warns (BOS-4485)", () => {
    expect(warningKeys(f({ "addon.penpot": "taken_down", "addon.ntfy": "running" }))).toEqual([]);
    expect(warningKeys(f({ "addon.penpot": "not_set_up" }))).toEqual(["addon.penpot"]);
    // Containers exist but are not running: a crash, not a deliberate stop.
    expect(warningKeys(f({ "addon.ntfy": "stopped", "addon.penpot": "taken_down" }))).toEqual(["addon.ntfy"]);
    expect(warningKeys(f({ "addon.ntfy": "needs_login", "addon.tailscale": "running" }))).toEqual(["addon.ntfy"]);
  });
});

describe("host warning watch", () => {
  it("waits for a second host report, then tells the CEO once", async () => {
    const t = setup();
    t.report("2026-11-26T11:58:00Z", { "check.container_status.unhealthy": "1" });
    expect(await t.svc.check()).toEqual([]);
    expect(await t.svc.check()).toEqual([]); // the same report again is not a second report
    expect((await t.svc.handling())["check.container_status.unhealthy"]).toMatchObject({ state: "watching", reports: 1 });
    t.report("2026-11-26T11:59:00Z", { "check.container_status.unhealthy": "1" });
    expect(await t.svc.check()).toEqual(["check.container_status.unhealthy"]);
    expect(t.raised[0]).toMatchObject({ kind: "host_warning", from: "ceo", dedupeKey: "alert:host-warning:check.container_status.unhealthy", clearWhen: [{ kind: "hostWarningGone", key: "check.container_status.unhealthy" }] });
    expect(String(t.raised[0]!.question)).not.toMatch(/\bowner must\b/i);
    t.report("2026-11-26T11:59:30Z", { "check.container_status.unhealthy": "1" });
    expect(await t.svc.check()).toEqual([]); // the card is open: no second one
    expect(t.raised).toHaveLength(1);
    expect((await t.svc.handling())["check.container_status.unhealthy"]).toMatchObject({ state: "ceo_told", reports: 3 });
  });

  it("tells the owner once when the CEO's card is still unanswered after 30 minutes, and reports answered cards (BOS-2721)", async () => {
    const raised: Array<Record<string, unknown>> = [];
    let status = "open";
    const cardAt = new Date(NOW.getTime() - 31 * 60_000);
    let reportAt = "2026-11-26T11:58:00Z";
    const [co] = await db.insert(companies).values({ name: "Co" }).returning();
    const svc = hostWarningService(db, {
      now: () => NOW,
      facts: async () => rec(reportAt, { "addon.ntfy": "stopped" }),
      homeCompany: async () => co!.id,
      isOpen: async (k) => (k.includes("owner") ? raised.length > 0 : status === "open"),
      card: async () => ({ id: "00000000-0000-4000-8000-000000000001", status, createdAt: cardAt, answer: status === "open" ? null : "On it: restarted ntfy." }),
      // The raise stands in for the ladder: the notice becomes an open card, so the next pass sees it and raises no second one.
      raise: async (i) => (raised.push(i), await db.insert(decisions).values({ companyId: co!.id, kind: "question", question: String(i.question), options: ["Got it"], recommendedOption: "Got it", status: "open", dedupeKey: String(i.dedupeKey) }), { id: "n" }),
    });
    await svc.check();
    reportAt = "2026-11-26T11:59:00Z"; // a second host report: the warning has lasted
    await svc.check();
    await svc.check();
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ kind: "host_warning_owner", from: "owner", dedupeKey: "alert:host-warning-owner:addon.ntfy" });
    expect((await svc.handling())["addon.ntfy"]).toMatchObject({ state: "ceo_told", alertedAt: cardAt.toISOString() });
    status = "answered";
    expect((await svc.handling())["addon.ntfy"]).toMatchObject({ state: "ceo_answered", answer: "On it: restarted ntfy." });
  });

  it("does not tell the owner before 30 minutes", async () => {
    const raised: Array<Record<string, unknown>> = [];
    let reportAt = "2026-11-26T11:58:00Z";
    const svc = hostWarningService(db, {
      now: () => NOW,
      facts: async () => rec(reportAt, { "addon.ntfy": "stopped" }),
      homeCompany: async () => "co-1",
      isOpen: async () => true,
      card: async () => ({ id: "00000000-0000-4000-8000-000000000001", status: "open", createdAt: new Date(NOW.getTime() - 20 * 60_000), answer: null }),
      raise: async (i) => (raised.push(i), { id: "n" }),
    });
    await svc.check();
    reportAt = "2026-11-26T11:59:00Z";
    await svc.check();
    expect(raised).toEqual([]);
  });

  it("starts the count again when the warning goes away between reports", async () => {
    const t = setup();
    t.report("2026-11-26T11:50:00Z", { "addon.ntfy": "stopped" });
    await t.svc.check();
    t.report("2026-11-26T11:51:00Z", {});
    await t.svc.check();
    t.report("2026-11-26T11:52:00Z", { "addon.ntfy": "stopped" });
    expect(await t.svc.check()).toEqual([]);
  });

  it("carries the open ticket that names the warning into what the panel shows", async () => {
    const svc = hostWarningService(db, {
      now: () => NOW,
      facts: async () => rec("2026-11-26T11:59:00Z", { "addon.ntfy": "stopped", "check.container_status.unhealthy": "1" }),
      homeCompany: async () => "co-1",
      isOpen: async () => false,
      ticketFor: async (k) => (k === "addon.ntfy" ? { ref: "BOS-7", title: "Restart ntfy" } : null),
      raise: async () => null,
    });
    await svc.check();
    const h = await svc.handling();
    expect(h["addon.ntfy"]!.ticket).toEqual({ ref: "BOS-7", title: "Restart ntfy" });
    expect(h["check.container_status.unhealthy"]!.ticket).toBeUndefined();
  });

  it("ignores a report that is too old to trust", async () => {
    const t = setup();
    t.report("2026-11-26T09:00:00Z", { "addon.ntfy": "stopped" });
    expect(await t.svc.check()).toEqual([]);
  });

  it("ignores container-only image-install readings with no hostName (BOS-4655)", async () => {
    const baseMs = Date.now();
    const raised: Array<Record<string, unknown>> = [];
    let current: HostFactsRecord = {
      hostName: null,
      reportedAt: new Date(baseMs - 60_000).toISOString(),
      facts: {
        "container.acme-db-1.memoryBytes": { value: "1000", source: "host", at: new Date(baseMs - 60_000).toISOString() },
        "check.container_status.unhealthy": { value: "1", source: "host", at: new Date(baseMs - 60_000).toISOString() },
      },
    };
    const svc = hostWarningService(db, {
      now: () => new Date(baseMs),
      facts: async () => current,
      homeCompany: async () => "co-1",
      isOpen: async () => false,
      raise: async (i) => (raised.push(i), { id: "card" }),
    });
    expect(await svc.check()).toEqual([]);
    current = { ...current, reportedAt: new Date(baseMs - 30_000).toISOString() };
    expect(await svc.check()).toEqual([]);
    expect(raised).toEqual([]);
    expect(await svc.handling()).toEqual({});
  });

  it("raises no alert for an add-on taken down on purpose, but still alerts for a crashed one (BOS-4485)", async () => {
    const t = setup();
    t.report("2026-11-26T11:58:00Z", { "addon.penpot": "taken_down" });
    await t.svc.check();
    t.report("2026-11-26T11:59:00Z", { "addon.penpot": "taken_down" });
    expect(await t.svc.check()).toEqual([]);
    expect(t.raised).toEqual([]);
    expect(await t.svc.handling()).toEqual({});
  });

  it("raises an alert when an add-on's containers exist but are not running (stopped)", async () => {
    const t = setup();
    t.report("2026-11-26T11:58:00Z", { "addon.ntfy": "stopped" });
    await t.svc.check();
    t.report("2026-11-26T11:59:00Z", { "addon.ntfy": "stopped" });
    expect(await t.svc.check()).toEqual(["addon.ntfy"]);
    expect(t.raised[0]).toMatchObject({ kind: "host_warning", dedupeKey: "alert:host-warning:addon.ntfy" });
  });
});

describe("the closer", () => {
  it("holds while the host still reports the warning and lets go when it does not", async () => {
    const put = (facts: Record<string, string>) => db.insert(settings).values({ key: HOST_FACTS_KEY, value: rec("2026-11-26T11:59:00Z", facts) }).onConflictDoUpdate({ target: settings.key, set: { value: rec("2026-11-26T11:59:00Z", facts) } });
    await put({ "addon.ntfy": "stopped" });
    expect(await hostWarningGoneReason(db, "addon.ntfy")).toBeNull();
    await put({ "addon.ntfy": "taken_down" });
    expect(await hostWarningGoneReason(db, "addon.ntfy")).toContain("no longer reports");
    await put({ "addon.ntfy": "stopped" });
    expect(await hostWarningGoneReason(db, "addon.ntfy")).toBeNull();
    await put({ "addon.ntfy": "running" });
    expect(await hostWarningGoneReason(db, "addon.ntfy")).toContain("no longer reports");
  });

  it("is a CEO-ceiling kind whose clearWhen survives a round trip", () => {
    expect(kindCeiling("host_warning", undefined)).toBe("ceo");
    expect(clearWhenOf({ clearWhen: [{ kind: "hostWarningGone", key: "addon.ntfy" }] })).toEqual([{ kind: "hostWarningGone", key: "addon.ntfy" }]);
  });
});
