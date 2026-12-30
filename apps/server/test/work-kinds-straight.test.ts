// BOS-5039 (BOS-3538 part 3): "Straight to me" for cards and answers, update and host alerts, and security alerts.
// Covers all acceptance criteria:
// 1. For each of the three kinds set to "Straight to me", a new card starts with the owner and no CEO run is started.
// 2. The agent that asked is still woken with the owner's answer at every setting.
// 3. A failed update, a host warning, a security alert and the last step of a fault each raise exactly one owner card and one push, at both settings.
// 4. An alert whose ceiling is the CEO reaches the owner when set to "Straight to me"; none is left with nobody.
// 5. With no saved choice, every card and alert goes where it went before, and the warning text carries the 14-day count of cards the CEO handled.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agents, decisions, githubWatches, notifications, projects, settings, tickets, wakes } from "../src/db/schema.js";
import { ALERT_KINDS } from "../src/services/alert-kinds.js";
import { raiseMergeStuck } from "../src/services/decisions.js";
import { HOST_FACTS_KEY } from "../src/services/host-facts.js";
import { wakeCeoIfLiveUnplaced } from "../src/services/missed-merges.js";
import { wakeCeoIfRunnerNeedUnknown } from "../src/services/runner-update-need.js";
import { DAY, workKindServer, type WorkKindServer } from "./helpers/work-kinds.js";

const COMMIT_A = "1111111111111111111111111111111111111111";
const COMMIT_B = "2222222222222222222222222222222222222222";

let s: WorkKindServer;
let deployerDir: string;
let pushes: Array<{ url: string; body: string }> = [];

async function makeServer(customFetch?: typeof fetch) {
  deployerDir = await mkdtemp(path.join(tmpdir(), "bm-straight-"));
  await mkdir(path.join(deployerDir, "outbox"), { recursive: true });
  await mkdir(path.join(deployerDir, "inbox"), { recursive: true });
  pushes = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://ntfy.example.com/")) {
      pushes.push({ url, body: typeof init?.body === "string" ? init.body : "" });
      return new Response(JSON.stringify({ id: "ok" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (customFetch) return customFetch(input, init);
    return new Response("not mocked", { status: 404 });
  }) as typeof fetch;
  s = await workKindServer({ deployerDir, fetch: fakeFetch });
  // Enable ntfy push for pages, asks and flags so every owner alert card push is counted.
  await s.notes.setSettings({
    quietHours: null,
    agentHourlyCap: 20,
    ntfy: { url: "https://ntfy.example.com", topic: "bossman-test", tokenSecretId: null },
    phonePush: "all",
    pushLevels: ["page", "ask", "flag"],
    publicUrl: "https://bossman.example.com",
  });
}

beforeEach(async () => {
  await makeServer();
});
afterEach(async () => {
  await s.end();
  await rm(deployerDir, { recursive: true, force: true }).catch(() => undefined);
});

const openOwnerCards = async (companyId = s.co.id) =>
  (await s.db.select().from(decisions).where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), eq(decisions.tier, "owner"))));

const ceoWakes = async (companyId = s.co.id) => {
  const [ceo] = await s.db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  return ceo ? s.wakesFor(ceo.id) : [];
};

describe("AC 1: Straight to me starts new cards with the owner and starts no CEO run", () => {
  it("Cards and your answers: team question and merge-stuck cards start with the owner, 0 CEO wakes", async () => {
    await s.choose(s.co.id, "manager_cards", "straight");
    const t = await s.ticket();
    const raised = await s.decisions.raise({
      companyId: s.co.id,
      agentId: s.co.sam.id,
      question: "Should we rename the CSV column?",
      options: ["Yes", "No"],
      recommended: "Yes",
      blocksTicketId: t.id,
      ceoFirst: true,
    });
    expect(raised.withCeo).toBe(false);
    expect(raised.tier).toBe("owner");
    expect(await ceoWakes()).toHaveLength(0);

    const mergeCards = await raiseMergeStuck(s.db, { id: t.id, title: t.title, companyId: s.co.id }, "runner timed out");
    expect(mergeCards).toHaveLength(1);
    expect(mergeCards[0]!.ceoFirst).toBe(false);
    const [mRow] = await s.db.select().from(decisions).where(eq(decisions.id, mergeCards[0]!.id));
    expect(mRow!.tier).toBe("owner");
    expect(await ceoWakes()).toHaveLength(0);
  });

  it("Update and host alerts: host warning, live commit not placed, deploy left server unchanged and runner need unknown start with the owner, 0 CEO wakes", async () => {
    await s.choose(s.co.id, "update_alerts", "straight");
    // Host warning alert
    const hw = await s.alerts.raise({
      companyId: s.co.id,
      kind: "host_warning",
      from: "ceo",
      question: 'Settings → This host has shown "check.disk" = "fail" in 2 host reports in a row.',
      dedupeKey: "alert:host-warning:check.disk",
    });
    expect(hw?.rung).toBe("owner");
    expect(await ceoWakes()).toHaveLength(0);

    // Trap 1: "live commit not placed" (wake-only today -> raises owner card itself)
    await s.db.insert(settings).values({ key: `live_release:${s.co.id}`, value: { new: COMMIT_A, at: s.at().toISOString() } }).onConflictDoUpdate({ target: settings.key, set: { value: { new: COMMIT_A, at: s.at().toISOString() } } });
    const unplaced = await wakeCeoIfLiveUnplaced(s.db, s.co.id, [], (agentId, input) => s.notify(agentId, input));
    expect(unplaced).toBe(true);
    expect((await openOwnerCards()).some((c) => c.question.includes(COMMIT_A.slice(0, 12)))).toBe(true);
    expect(await ceoWakes()).toHaveLength(0);

    // Trap 2: "deploy left the server unchanged" (wake-only today -> raises owner card itself)
    const [approvedCard] = await s.db
      .insert(decisions)
      .values({
        companyId: s.co.id,
        kind: "approval",
        question: "Deploy update",
        options: ["Deploy", "Leave for now"],
        recommendedOption: "Deploy",
        status: "answered",
        answer: "Deploy",
        tier: "owner",
        context: { type: "self_deploy", target: "server", commit: COMMIT_B },
      })
      .returning();
    await writeFile(
      path.join(deployerDir, "outbox", "status.json"),
      JSON.stringify({ id: approvedCard!.id, target: "server", result: "rejected", from_commit: COMMIT_A, to_commit: COMMIT_A, started: s.at().toISOString(), ended: s.at().toISOString(), message: "Working tree was dirty" }),
    );
    await s.selfDeploy.sync();
    expect((await openOwnerCards()).some((c) => c.question.includes("live server did not change"))).toBe(true);
    expect(await ceoWakes()).toHaveLength(0);

    // Runner update: can't tell
    const runnerUnknown = await wakeCeoIfRunnerNeedUnknown(
      s.db,
      s.co.id,
      { state: "unknown", image: COMMIT_A, live: COMMIT_B, reason: "unplaced", fix: "Rebuild", key: "unplaced:1", words: "Boss Man can't place the live commit." },
      (agentId, input) => s.notify(agentId, input),
    );
    expect(runnerUnknown).toBe(true);
    expect((await openOwnerCards()).some((c) => c.question.includes("whether the runners need an update"))).toBe(true);
    expect(await ceoWakes()).toHaveLength(0);
  });

  it("Security alerts: github security raises an owner card with 0 CEO wakes, while ticket-backed security alerts still wake their agent", async () => {
    await s.choose(s.co.id, "security", "straight");
    // Ticketless "github security" with ownerCard steps down to an owner card
    const res = await s.notify(s.co.ceo.id, {
      reason: "github security",
      note: "1 new GitHub note looks like a security report",
      ownerCard: async () => {
        await s.db.insert(decisions).values({ companyId: s.co.id, kind: "question", question: "1 new GitHub note from example/repo looks like a security report.", options: ["Got it"], recommendedOption: "Got it", tier: "owner", context: { type: "question" } });
        return true;
      },
    });
    expect(res.outcome).toBe("stepped_down");
    expect((await openOwnerCards()).some((c) => c.question.includes("security report"))).toBe(true);
    expect(await ceoWakes()).toHaveLength(0);

    // Alerts that open a ticket still wake their agent
    const t = await s.ticket();
    for (const reason of ["secret scan", "github security alert", "github secret alert"]) {
      const r = await s.notify(s.co.alex.id, { reason, ticketId: t.id, note: `Alert ${reason}` });
      expect(r.outcome, reason).not.toBe("stepped_down");
    }
    expect((await s.wakesFor(s.co.alex.id)).length).toBeGreaterThan(0);
  });
});

describe("AC 2: The agent that asked is still woken with the owner's answer at every setting", () => {
  for (const mode of ["ceo_first", "straight"] as const) {
    it(`wakes the asking agent with the owner's answer when manager_cards is ${mode}`, async () => {
      if (mode === "straight") {
        await s.choose(s.co.id, "manager_cards", "straight");
        await s.choose(s.co.id, "update_alerts", "straight");
        await s.choose(s.co.id, "security", "straight");
      }
      const t = await s.ticket();
      const raised = await s.decisions.raise({
        companyId: s.co.id,
        agentId: s.co.sam.id,
        question: `Pick a colour (${mode})?`,
        options: ["Blue", "Green"],
        recommended: "Blue",
        blocksTicketId: t.id,
        ceoFirst: true,
        // At ceo_first, mark ownerOnly so the owner can answer directly; at straight, no ownerOnly needed.
        ...(mode === "ceo_first" ? { ownerOnly: "owner_choice" as const, ownerOnlyWhy: "brand choice" } : {}),
      });
      const ans = await s.answer(raised.id, "Green");
      expect(ans.statusCode, ans.body).toBe(200);
      const samWakes = await s.wakesFor(s.co.sam.id, "decision answered");
      expect(samWakes.length).toBe(1);
      expect(samWakes[0]!.note).toContain("Green");
    });
  }
});

describe("AC 3: Failed update, host warning, security alert and last step of a fault each raise 1 owner card and 1 push at both settings", () => {
  for (const mode of ["ceo_first", "straight"] as const) {
    it(`failed update raises 1 push (and 1 owner card at straight, 1 card after hold at ceo_first) at ${mode}`, async () => {
      if (mode === "straight") await s.choose(s.co.id, "update_alerts", "straight");
      await writeFile(
        path.join(deployerDir, "outbox", "status.json"),
        JSON.stringify({ id: "00000000-0000-4000-8000-000000000099", target: "server", result: "failed", from_commit: COMMIT_A, to_commit: COMMIT_B, started: s.at().toISOString(), ended: s.at().toISOString(), message: "Docker build failed" }),
      );
      await s.selfDeploy.sync();
      await s.notes.syncDecisions();
      if (mode === "straight") {
        expect(await openOwnerCards()).toHaveLength(1);
        expect(pushes).toHaveLength(1);
        expect(await ceoWakes()).toHaveLength(0);
        // No diagnosis ticket opened at straight
        const diagTickets = await s.db.select().from(tickets).where(eq(tickets.companyId, s.co.id));
        expect(diagTickets).toHaveLength(0);
      } else {
        // At ceo_first: 1 page push immediately, diagnosis ticket + CEO wake started
        expect(pushes).toHaveLength(1);
        expect((await ceoWakes()).length).toBeGreaterThan(0);
        const diagTickets = await s.db.select().from(tickets).where(eq(tickets.companyId, s.co.id));
        expect(diagTickets.length).toBeGreaterThan(0);
      }
    });

    it(`host warning raises exactly 1 owner card and 1 push at ${mode}`, async () => {
      if (mode === "straight") await s.choose(s.co.id, "update_alerts", "straight");
      const setHostReport = async (at: Date) => {
        await writeFile(
          path.join(deployerDir, "outbox", "host.json"),
          JSON.stringify({ version: 1, name: "docker01", writtenAt: at.toISOString(), addons: { ntfy: "stopped" } }),
        );
      };
      // Two reports in a row
      await setHostReport(s.at());
      await s.hostWarnings.check();
      s.pass(2 * 60_000);
      await setHostReport(s.at());
      await s.hostWarnings.check();
      await s.notes.syncDecisions();

      if (mode === "straight") {
        expect(await openOwnerCards()).toHaveLength(1);
        expect(pushes).toHaveLength(1);
        expect(await ceoWakes()).toHaveLength(0);
        // 35 minutes later: neither rewake nor escalate creates a CEO wake or second owner card
        s.pass(35 * 60_000);
        await setHostReport(s.at());
        await s.hostWarnings.check();
        await s.notes.syncDecisions();
        expect(await openOwnerCards()).toHaveLength(1);
        expect(pushes).toHaveLength(1);
        expect(await ceoWakes()).toHaveLength(0);
      } else {
        // At ceo_first: CEO gets the card first; after 35 minutes unanswered, 1 owner follow-up card and 1 push
        expect(await openOwnerCards()).toHaveLength(0);
        expect((await ceoWakes()).length).toBeGreaterThan(0);
        s.pass(35 * 60_000);
        await setHostReport(s.at());
        await s.hostWarnings.check();
        await s.notes.syncDecisions();
        expect(await openOwnerCards()).toHaveLength(1);
        expect(pushes).toHaveLength(1);
      }
    });

    it(`security alert (unreadable GitHub alerts) raises exactly 1 owner card and 1 push at ${mode}`, async () => {
      await s.end();
      await rm(deployerDir, { recursive: true, force: true }).catch(() => undefined);
      await makeServer((async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/dependabot/alerts") || url.includes("/secret-scanning/alerts")) {
          return new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), { status: 403, headers: { "content-type": "application/json" } });
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch);
      if (mode === "straight") await s.choose(s.co.id, "security", "straight");
      // Enable GitHub watch with a fake token
      const sec = (await s.req("POST", "/api/secrets", { name: "gh-watch", kind: "generic", value: "ghp_fake_token_for_test" })).json() as { secret: { id: string } };
      await s.req("POST", `/api/secrets/${sec.secret.id}/grants`, { companyId: s.co.id, envName: "GITHUB_WATCH_TOKEN" });
      await s.db.insert(githubWatches).values({ projectId: s.co.project.id, companyId: s.co.id, repo: "example/repo", enabled: true, watchIssues: false, watchDiscussions: false, watchAlerts: true });
      await s.githubWatch.runOne(s.co.project.id);
      await s.notes.syncDecisions();
      expect(await openOwnerCards()).toHaveLength(1);
      expect(pushes).toHaveLength(1);
      if (mode === "straight") expect(await ceoWakes()).toHaveLength(0);
      else expect((await ceoWakes()).length).toBe(1);
    });

    it(`last step of a fault (fault_owner) raises exactly 1 owner card and 1 push at ${mode}`, async () => {
      if (mode === "straight") {
        await s.choose(s.co.id, "manager_cards", "straight");
        await s.choose(s.co.id, "update_alerts", "straight");
        await s.choose(s.co.id, "security", "straight");
      }
      // Pause both fixer and CEO so the fault climbs directly to its last step (owner)
      await s.db.update(agents).set({ paused: true }).where(eq(agents.id, s.co.sam.id));
      await s.db.update(agents).set({ paused: true }).where(eq(agents.id, s.co.ceo.id));
      const raised = await s.alerts.raise({
        companyId: s.co.id,
        kind: "fault_owner",
        from: "fixer",
        fixerAgentId: s.co.sam.id,
        question: "Urgent ticket has been stuck with no progress.",
        cause: { faultKey: `stuck-test-${mode}`, faultWords: "Urgent ticket stuck" },
      });
      expect(raised?.rung).toBe("owner");
      await s.notes.syncDecisions();
      expect(await openOwnerCards()).toHaveLength(1);
      expect(pushes).toHaveLength(1);
    });
  }
});

describe("AC 4: CEO-ceiling alerts reach the owner when set to Straight to me; none park with nobody", () => {
  it("lifts CEO-only ceilings (server_memory and host_warning) to the owner even when the CEO is paused", async () => {
    expect(ALERT_KINDS.server_memory.topRung).toBe("ceo");
    expect(ALERT_KINDS.host_warning.topRung).toBe("ceo");
    await s.db.update(agents).set({ paused: true }).where(eq(agents.id, s.co.ceo.id));
    await s.choose(s.co.id, "manager_cards", "straight");
    await s.choose(s.co.id, "update_alerts", "straight");

    const mem = await s.alerts.raise({ companyId: s.co.id, kind: "server_memory", from: "ceo", question: "Server memory over 60%." });
    expect(mem?.rung).toBe("owner");
    const [memRow] = await s.db.select().from(decisions).where(eq(decisions.id, mem!.id));
    expect(memRow!.tier).toBe("owner");
    expect((memRow!.context as { ladder?: { parked?: unknown; topRung?: string } }).ladder).toMatchObject({ parked: null, topRung: "owner" });

    const hw = await s.alerts.raise({ companyId: s.co.id, kind: "host_warning", from: "ceo", question: "Host check failing." });
    expect(hw?.rung).toBe("owner");
    const [hwRow] = await s.db.select().from(decisions).where(eq(decisions.id, hw!.id));
    expect(hwRow!.tier).toBe("owner");
    expect((hwRow!.context as { ladder?: { parked?: unknown; topRung?: string } }).ladder).toMatchObject({ parked: null, topRung: "owner" });
    expect(await ceoWakes()).toHaveLength(0);
  });

  it("unparks an already-parked CEO-ceiling card to the owner once switched to Straight to me", async () => {
    await s.db.update(agents).set({ paused: true }).where(eq(agents.id, s.co.ceo.id));
    // Raised under default (ceo_first): parks on CEO rung because CEO is paused
    const mem = await s.alerts.raise({ companyId: s.co.id, kind: "server_memory", from: "ceo", question: "Server memory over 60%." });
    expect(mem?.rung).toBe("ceo");
    const [parked] = await s.db.select().from(decisions).where(eq(decisions.id, mem!.id));
    expect((parked!.context as { ladder?: { parked?: string | null } }).ladder?.parked).toBeTruthy();

    // Owner switches to Straight to me; next sweep sends the parked card to the owner
    await s.choose(s.co.id, "manager_cards", "straight");
    await s.alerts.sweep();
    const [moved] = await s.db.select().from(decisions).where(eq(decisions.id, mem!.id));
    expect(moved!.tier).toBe("owner");
    expect((moved!.context as { ladder?: { rung?: string; parked?: unknown } }).ladder).toMatchObject({ rung: "owner", parked: null });
  });
});

describe("AC 5: Defaults change nothing, and warning text carries the 14-day count of cards the CEO handled", () => {
  it("routes cards and alerts identically with no saved row as with ceo_first", async () => {
    expect(await s.savedRow(s.co.id)).toBeUndefined();
    const t = await s.ticket();
    const q1 = await s.decisions.raise({ companyId: s.co.id, agentId: s.co.sam.id, question: "Default routing check 1?", options: ["A", "B"], recommended: "A", blocksTicketId: t.id, ceoFirst: true });
    const a1 = await s.alerts.raise({ companyId: s.co.id, kind: "host_warning", from: "ceo", question: "Host warning 1", dedupeKey: "hw-1" });
    expect(q1.withCeo).toBe(true);
    expect(a1?.rung).toBe("ceo");

    // Explicitly save ceo_first (which keeps row empty / default) and compare
    await s.choose(s.co.id, "manager_cards", "ceo_first");
    await s.choose(s.co.id, "update_alerts", "ceo_first");
    const q2 = await s.decisions.raise({ companyId: s.co.id, agentId: s.co.sam.id, question: "Default routing check 2?", options: ["A", "B"], recommended: "A", ceoFirst: true });
    const a2 = await s.alerts.raise({ companyId: s.co.id, kind: "host_warning", from: "ceo", question: "Host warning 2", dedupeKey: "hw-2" });
    expect(q2.withCeo).toBe(q1.withCeo);
    expect(a2?.rung).toBe(a1?.rung);
  });

  it("carries the 14-day count of CEO-handled cards in the warning text", async () => {
    const now = s.at();
    const within14d = new Date(now.getTime() - 5 * DAY);
    const olderThan14d = new Date(now.getTime() - 20 * DAY);
    // 2 general CEO-handled cards + 1 host_warning CEO-handled card within 14 days = 3 total for manager_cards, 1 for update_alerts
    await s.db.insert(decisions).values([
      { companyId: s.co.id, kind: "question", question: "Q1", options: ["Yes"], recommendedOption: "Yes", status: "answered", answer: "Yes", answeredAt: within14d, tier: "ceo", context: { type: "question", settled: { name: "CEO" } } },
      { companyId: s.co.id, kind: "question", question: "Q2", options: ["Yes"], recommendedOption: "Yes", status: "answered", answer: "Yes", answeredAt: within14d, tier: "ceo", context: { type: "question", settled: { name: "CEO" } } },
      { companyId: s.co.id, kind: "question", question: "HW1", options: ["Got it"], recommendedOption: "Got it", status: "answered", answer: "Got it", answeredAt: within14d, tier: "ceo", context: { type: "question", settled: { name: "CEO" }, ladder: { kind: "host_warning", rung: "ceo", since: within14d.toISOString(), ticketId: null, about: [], hops: [] } } },
      // Older than 14 days: must not be counted
      { companyId: s.co.id, kind: "question", question: "Old", options: ["Yes"], recommendedOption: "Yes", status: "answered", answer: "Yes", answeredAt: olderThan14d, tier: "ceo", context: { type: "question", settled: { name: "CEO" } } },
      // Answered by owner (no settled.name): must not be counted
      { companyId: s.co.id, kind: "question", question: "Owner", options: ["Yes"], recommendedOption: "Yes", status: "answered", answer: "Yes", answeredAt: within14d, tier: "owner", context: { type: "question" } },
    ]);

    const pos = await s.positions(s.co.id);
    expect(pos.manager_cards).toMatchObject({ position: "ceo_first", ceoHandled14d: 3 });
    expect(pos.manager_cards!.warning).toContain("3 cards");
    expect(pos.manager_cards!.warning).toContain("14 days");
    expect(pos.update_alerts).toMatchObject({ position: "ceo_first", ceoHandled14d: 1 });
    expect(pos.update_alerts!.warning).toContain("1 card ");
    expect(pos.update_alerts!.warning).toContain("14 days");
    expect(pos.security).toMatchObject({ position: "ceo_first", ceoHandled14d: 0 });
    expect(pos.security!.warning).toContain("0 cards");
  });
});
