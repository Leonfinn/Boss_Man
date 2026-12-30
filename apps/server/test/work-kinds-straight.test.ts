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
import { deployWaitService } from "../src/services/deploy-wait.js";
import { HOST_FACTS_KEY } from "../src/services/host-facts.js";
import { wakeCeoIfLiveUnplaced } from "../src/services/missed-merges.js";
import { releaseWatchService } from "../src/services/release-watch.js";
import { raiseCheckStuck } from "../src/services/review-common.js";
import { wakeCeoIfRunnerNeedUnknown } from "../src/services/runner-update-need.js";
import { raiseStraightCard } from "../src/services/work-kind-settings.js";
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

    // Sibling raiseCheckStuck also starts with the owner directly, 0 CEO wakes
    const checkCard = await raiseCheckStuck(s.db, { id: t.id, title: t.title, companyId: s.co.id }, "pnpm test", "timed out", "output");
    expect(checkCard?.ceoFirst).toBe(false);
    const [cRow] = await s.db.select().from(decisions).where(eq(decisions.id, checkCard!.id));
    expect(cRow!.tier).toBe("owner");
    expect(await ceoWakes()).toHaveLength(0);

    // Owner answering a Boss Man-raised card with a note does not create a CEO hand-back card or wake the CEO
    const [sysCard] = await s.db
      .insert(decisions)
      .values({ companyId: s.co.id, kind: "question", question: "Boss Man alert", options: ["Got it"], recommendedOption: "Got it", tier: "owner", context: { type: "question" } })
      .returning();
    const handBackAns = await s.answer(sysCard!.id, "Got it", { note: "I will check this later" });
    expect(handBackAns.statusCode, handBackAns.body).toBe(200);
    expect(await ceoWakes()).toHaveLength(0);
    const ceoCards = await s.db.select().from(decisions).where(and(eq(decisions.companyId, s.co.id), eq(decisions.tier, "ceo"), eq(decisions.status, "open")));
    expect(ceoCards).toHaveLength(0);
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
    await s.notes.syncDecisions();
    const unchangedCards = (await openOwnerCards()).filter((c) => c.question.includes("live server did not change"));
    expect(unchangedCards).toHaveLength(1);
    expect(await ceoWakes()).toHaveLength(0);
    // Single notification & single push for deploy-unchanged (linked via decisionId)
    const unchangedNotices = await s.db.select().from(notifications).where(eq(notifications.decisionId, unchangedCards[0]!.id));
    expect(unchangedNotices).toHaveLength(1);
    expect(pushes.filter((p) => p.body.includes("Working tree was dirty") || p.body.includes("live server did not change"))).toHaveLength(1);

    // Sibling updater watch incident (release-watch.ts) raises 1 owner card, 0 CEO wakes, 0 phone pushes (quiet flag)
    const pushesBeforeUpdater = pushes.length;
    const rw = releaseWatchService(s.db, {
      env: { BOSSMAN_IMAGE_INSTALL: "1", BOSSMAN_RELEASE_REPO: "example/repo", BOSSMAN_VERSION: "0.2.0", BOSSMAN_UPDATER_URL: "http://127.0.0.1:9999", BOSSMAN_UPDATER_KEY_FILE: "/dev/null" },
      now: () => s.at(),
      notify: (n) => s.notes.notify(n),
      hasNtfy: async () => true,
      readKey: () => "test-key",
      wakeCeo: async (note, reason, ownerCard) => {
        await s.notify(s.co.ceo.id, { reason, note, ...(ownerCard ? { ownerCard } : {}) });
      },
    });
    const incReported = await rw.syncWatchIncident({
      version: 1,
      enabled: true,
      checkedAt: s.at().toISOString(),
      state: "healthy",
      consecutiveFails: 0,
      alertChannel: "ntfy_local",
      heartbeatConfigured: false,
      downSince: null,
      pausedUntil: null,
      lastIncident: { id: "upd-inc-1", startedAt: s.at().toISOString(), recoveredAt: s.at().toISOString(), cause: "http_502", action: "restart", outcome: "recovered", paged: true, alertUndelivered: false, evidenceFile: null },
    });
    expect(incReported).toBe(true);
    await s.notes.syncDecisions();
    const updaterCards = (await openOwnerCards()).filter((c) => c.dedupeKey === "updater-watch-incident:upd-inc-1");
    expect(updaterCards).toHaveLength(1);
    expect(await ceoWakes()).toHaveLength(0);
    expect(pushes.length).toBe(pushesBeforeUpdater);
    const [updaterNotice] = await s.db.select().from(notifications).where(eq(notifications.decisionId, updaterCards[0]!.id));
    expect(updaterNotice?.body).not.toContain("A report has been sent to the CEO");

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
        // With available.json still pointing to the failed commit, sync does not churn/re-raise a Deploy card
        await writeFile(
          path.join(deployerDir, "outbox", "available.json"),
          JSON.stringify({ deployed: COMMIT_A, tip: COMMIT_B, commits: [{ sha: COMMIT_B, subject: "feat: something" }], checkedAt: s.at().toISOString() }),
        );
        await s.selfDeploy.sync();
        expect(await openOwnerCards()).toHaveLength(1);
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
        const cards = await openOwnerCards();
        expect(cards).toHaveLength(1);
        // Owner-addressed wording (no CEO-directed instructions)
        expect(cards[0]!.question).not.toContain("The owner has not been asked");
        expect(cards[0]!.question).not.toContain("open a ticket");
        expect(cards[0]!.question).toContain("Straight to me");
        // Panel handling reports owner_told when open and owner_answered once answered
        const hOpen = await s.hostWarnings.handling();
        expect(hOpen["addon.ntfy"]?.state).toBe("owner_told");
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
        await s.answer(cards[0]!.id, "Got it");
        const hAnswered = await s.hostWarnings.handling();
        expect(hAnswered["addon.ntfy"]?.state).toBe("owner_answered");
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

  it("self-deploy restore, watch incident, and deploy-wait unsent each raise 1 owner card and at most 1 push at straight", async () => {
    await s.choose(s.co.id, "update_alerts", "straight");
    // 1. syncSelfUpdateRestore: 1 card, 1 notification, 1 push, 0 CEO wakes
    await writeFile(
      path.join(deployerDir, "outbox", "self-update.json"),
      JSON.stringify({ result: "restored", failedCommit: COMMIT_B, reason: "syntax error", restoredAt: s.at().toISOString() }),
    );
    await s.selfDeploy.sync();
    await s.notes.syncDecisions();
    const restoreCards = (await openOwnerCards()).filter((c) => c.dedupeKey?.startsWith("deployer-restored:"));
    expect(restoreCards).toHaveLength(1);
    expect(await s.db.select().from(notifications).where(eq(notifications.decisionId, restoreCards[0]!.id))).toHaveLength(1);
    expect(pushes).toHaveLength(1);
    expect(await ceoWakes()).toHaveLength(0);

    // 2. syncWatchIncident: 1 card, 1 notification, 0 extra pushes (quiet flag noPush: true), 0 CEO wakes
    await writeFile(
      path.join(deployerDir, "outbox", "watch.json"),
      JSON.stringify({ version: 1, checkedAt: s.at().toISOString(), state: "healthy", consecutiveFails: 0, alertChannel: "ntfy_local", heartbeatConfigured: false, lastIncident: { id: "host-inc-1", startedAt: s.at().toISOString(), recoveredAt: s.at().toISOString(), cause: "oom", action: "restart", outcome: "recovered", paged: true } }),
    );
    await s.selfDeploy.sync();
    await s.notes.syncDecisions();
    const watchCards = (await openOwnerCards()).filter((c) => c.dedupeKey === "watch-incident:host-inc-1");
    expect(watchCards).toHaveLength(1);
    expect(await s.db.select().from(notifications).where(eq(notifications.decisionId, watchCards[0]!.id))).toHaveLength(1);
    expect(pushes).toHaveLength(1);
    expect(await ceoWakes()).toHaveLength(0);

    // 3. deploy-wait unsent end: 1 card, 1 notification, 1 push (not 2), 0 CEO wakes
    const [approveCard] = await s.db
      .insert(decisions)
      .values({ companyId: s.co.id, kind: "approval", question: "Deploy?", options: ["Deploy"], recommendedOption: "Deploy", status: "answered", answer: "Deploy", tier: "owner", context: { type: "self_deploy", target: "server", commit: COMMIT_B } })
      .returning();
    const dw = deployWaitService(s.db, {
      headroom: async () => ({ version: 1, availableMb: 500, needMb: 2000, writtenAt: s.at().toISOString() }),
      checksRunning: async () => 0,
      openRuns: async () => 0,
      send: async () => undefined,
      takeBack: async () => true,
      requestWaiting: async () => false,
      status: async () => null,
      available: async () => ({ deployed: COMMIT_A, tip: COMMIT_B, commits: [], paths: [], infraPaths: [], runnerChanged: false, changedServices: [], pendingServices: [], checkedAt: s.at().toISOString() }),
      trialUntil: async () => null,
      runnerCardOpen: async () => false,
      drainOn: async () => false,
      notify: (n) => s.notes.notify(n),
      tellCeo: (note, ownerCard) => s.selfDeploy.tellCeo(note, undefined, ownerCard),
      now: () => s.at(),
    });
    await dw.begin({ decisionId: approveCard!.id, commit: COMMIT_B, fromCommit: COMMIT_A, origin: "approve" });
    s.pass(200 * 60_000);
    await dw.step();
    await s.notes.syncDecisions();
    const unsentCards = (await openOwnerCards()).filter((c) => c.dedupeKey === `deploy-unsent:${approveCard!.id}`);
    expect(unsentCards).toHaveLength(1);
    expect(await s.db.select().from(notifications).where(eq(notifications.decisionId, unsentCards[0]!.id))).toHaveLength(1);
    expect(pushes).toHaveLength(2); // 1 from restore + 1 from deploy-wait unsent
    expect(await ceoWakes()).toHaveLength(0);
  });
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

  it("carries the 14-day count of CEO-handled cards in the warning text (excluding judge and non-CEO settlements, including advice.handled)", async () => {
    const now = s.at();
    const within14d = new Date(now.getTime() - 5 * DAY);
    const olderThan14d = new Date(now.getTime() - 20 * DAY);
    // 1 CEO settled + 1 CEO advice.handled + 1 host_warning CEO settled within 14 days = 3 total for manager_cards, 1 for update_alerts
    await s.db.insert(decisions).values([
      { companyId: s.co.id, kind: "question", question: "Q1", options: ["Yes"], recommendedOption: "Yes", status: "answered", answer: "Yes", answeredAt: within14d, tier: "ceo", context: { type: "question", settled: { agentId: s.co.ceo.id, name: "CEO" } } },
      { companyId: s.co.id, kind: "question", question: "Q2", options: ["Yes"], recommendedOption: "Yes", status: "answered", answer: "Yes", answeredAt: within14d, tier: "ceo", context: { type: "question", advice: { state: "handled", by: "CEO" } } },
      { companyId: s.co.id, kind: "question", question: "HW1", options: ["Got it"], recommendedOption: "Got it", status: "answered", answer: "Got it", answeredAt: within14d, tier: "ceo", context: { type: "question", settled: { agentId: s.co.ceo.id, name: "CEO" }, ladder: { kind: "host_warning", rung: "ceo", since: within14d.toISOString(), ticketId: null, about: [], hops: [] } } },
      // Older than 14 days: must not be counted
      { companyId: s.co.id, kind: "question", question: "Old", options: ["Yes"], recommendedOption: "Yes", status: "answered", answer: "Yes", answeredAt: olderThan14d, tier: "ceo", context: { type: "question", settled: { agentId: s.co.ceo.id, name: "CEO" } } },
      // Permission judge settlement: must not be counted
      { companyId: s.co.id, kind: "question", question: "Judge", options: ["Allow once"], recommendedOption: "Allow once", status: "answered", answer: "Allow once", answeredAt: within14d, tier: "ceo", context: { type: "permission", settled: { agentId: null, name: "the permission judge", by: "judge" } } },
      // Non-CEO agent (e.g. Scrum Master) settlement: must not be counted
      { companyId: s.co.id, kind: "question", question: "SM", options: ["Got it"], recommendedOption: "Got it", status: "answered", answer: "Got it", answeredAt: within14d, tier: "ceo", context: { type: "question", settled: { agentId: s.co.sam.id, name: "Sam" } } },
      // Answered by owner (no settled / advice.handled): must not be counted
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

  it("releases answered Straight-to-me alert keys after 24 hours and immediately when runner-need-unknown clears", async () => {
    const t0 = s.at();
    const first = await raiseStraightCard(s.db, { companyId: s.co.id, dedupeKey: "straight-repeat:test", question: "First alert", at: t0 });
    expect(first).toBeTruthy();
    await s.db.update(decisions).set({ status: "answered", answer: "Got it", answeredAt: t0 }).where(eq(decisions.id, first!));

    // Inside 24 hours: still quiet
    const inside = await raiseStraightCard(s.db, { companyId: s.co.id, dedupeKey: "straight-repeat:test", question: "Too soon", at: new Date(t0.getTime() + 23 * 3_600_000) });
    expect(inside).toBeNull();

    // Past 24 hours: key is freed and a new card is raised
    const after = await raiseStraightCard(s.db, { companyId: s.co.id, dedupeKey: "straight-repeat:test", question: "Returned after 24h", at: new Date(t0.getTime() + DAY + 60_000) });
    expect(after).toBeTruthy();
    expect(after).not.toBe(first);

    // runner-need-unknown: clearing releases the key immediately so a returning problem raises again
    await s.choose(s.co.id, "update_alerts", "straight");
    const unknownNeed = { state: "unknown" as const, image: null, live: COMMIT_A, key: "image-unrecorded", reason: "runners haven't reported", fix: "Press Build and update runners", words: "unknown" };
    await wakeCeoIfRunnerNeedUnknown(s.db, s.co.id, unknownNeed, (agentId, input) => s.scheduler.notify(agentId, input));
    const [card1] = await s.db.select().from(decisions).where(eq(decisions.dedupeKey, "runner-need-unknown:image-unrecorded"));
    expect(card1).toBeTruthy();
    await s.db.update(decisions).set({ status: "answered", answer: "Got it", answeredAt: t0 }).where(eq(decisions.id, card1!.id));

    // Problem clears -> key is freed
    await wakeCeoIfRunnerNeedUnknown(s.db, s.co.id, { state: "not_needed", image: COMMIT_A, live: COMMIT_A, tickets: [], words: "ok" }, (agentId, input) => s.scheduler.notify(agentId, input));
    // Problem returns immediately -> raises a fresh owner card
    await wakeCeoIfRunnerNeedUnknown(s.db, s.co.id, unknownNeed, (agentId, input) => s.scheduler.notify(agentId, input));
    const [card2] = await s.db.select().from(decisions).where(eq(decisions.dedupeKey, "runner-need-unknown:image-unrecorded"));
    expect(card2).toBeTruthy();
    expect(card2!.id).not.toBe(card1!.id);
  });
});
