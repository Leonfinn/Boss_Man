import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { figureText, type StartHold } from "@boss-man/shared";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// BOS-5074: the shared start answer on the real screens (Vite in-process, real styles.css) in headless Chromium:
// the wizard's tick, the Board card, the task page, the Dashboard and Decisions bar, for the fence, the guard,
// "kept stopped", a missing runner, eating a quiet-hours wait, a started task, and the setup + fence both missing.
// Checks Soo's words, the fix button, Sooty's layout fixes (one row per reason, 44px phone buttons, grey waiting,
// banner margins) at 1440, 390 and 380 px, and saves screenshots to BOSSMAN_SCRATCH.

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const skip = !browser || !server;
const scratch = process.env.BOSSMAN_SCRATCH;

const ceo = { id: "ceo1", name: "CEO", role: "ceo", agentKind: "claude", status: "idle", companyId: "c1", model: "claude-sonnet-4-5", fundingSourceId: "f1", paused: false, starred: false, duty: null };
const company = { id: "c1", name: "App Co", mission: "Ship it", paused: false, ticketPrefix: "APP", agents: [ceo] };
const project = { id: "p1", companyId: "c1", name: "Site", repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null };

const fenceHold: StartHold = { code: "fence", agentName: "CEO", agentId: "ceo1", companyName: "App Co", projectName: "Site", cardId: "d1" };
const fenceGate: StartHold = { code: "fence", companyName: "App Co", cardId: "d1" };
const fenceDecision = {
  id: "d1", companyId: "c1", kind: "question",
  question: "App Co's agent work is held: its fence setting is on, but its runner can't fence agents. Either fix the host or run agents without the fence.",
  options: ["Keep agents stopped", "Run agents without the fence"], recommendedOption: "Keep agents stopped",
  tier: "owner", createdAt: new Date().toISOString(), companyName: "App Co", agentName: null, blocks: [],
  score: 1, parts: { blocking: 1, urgency: 0, age: 0, liveRun: 0 }, reasons: [], ageReason: "", dueDate: null,
  context: { type: "fence_unavailable" },
};
const guardHold: StartHold = { code: "guard", agentName: "CEO", agentId: "ceo1", companyName: "App Co", projectName: "Site", cardId: "d2" };
const guardGate: StartHold = { code: "guard", companyName: "App Co", cardId: "d2" };
const stoppedHold: StartHold = { code: "fence", variant: "stopped", agentName: "CEO", agentId: "ceo1", companyName: "App Co", projectName: "Site" };
const runnerHold: StartHold = { code: "runner", agentName: "CEO", agentId: "ceo1", companyName: "App Co", projectName: "Site" };
const startingHold: StartHold = { code: "starting", agentName: "CEO", agentId: "ceo1", companyName: "App Co", projectName: "Site" };
const waitingHold: StartHold = { code: "quiet_hours", agentName: "CEO", agentId: "ceo1", companyName: "App Co", projectName: "Site", until: ", on 29 Dec at 07:00 UTC" };

const ticket = (hold: StartHold) => ({
  id: "t1", ref: "APP-1", title: "Draft a one-page proposal template", number: 1, systemState: "backlog", outcome: null, assigneeAgentId: "ceo1", assignee: "CEO", assignedToOwner: false,
  dueDate: null, blockedBy: [], blockedUntil: null, blockedUntilReason: null, branch: null, risk: null, size: null, planFirst: false, plan: null, planApprovedAt: null,
  featureId: null, milestoneId: null, body: null, lastActivityAt: new Date().toISOString(), createdAt: new Date().toISOString(), waitingOnOwner: false, reviewStage: null,
  projectId: "p1", project: "Site", companyId: "c1", repoUrl: null, defaultBranch: "main", mergeCommit: null, landing: "merge", verifyCommand: null, ownerSignoff: false,
  pullRequestUrl: null, pullRequestNumber: null, pullRequestNote: null, watcherAgentId: null, watchEveryMinutes: null, watchedAt: null, monitorAt: null, monitorNote: null,
  monitorAttempts: 0, monitorMax: 0, acceptanceCriteria: [], ownerSetup: null, noCode: false, urgent: false, stateNote: null, startHold: hold,
});

const board = (hold: StartHold) => ({
  project,
  workingAgents: 0,
  withoutTicket: [],
  columns: ["backlog", "ready", "in_progress", "blocked", "review", "done"].map((state, i) => ({
    id: `col${i}`,
    name: state === "backlog" ? "Backlog" : state,
    systemState: state,
    wipLimit: null,
    tickets: state === "backlog" ? [{ ...ticket(hold), statusLine: undefined }] : [],
  })),
});

const wizardApi = (holds: StartHold[]) => ({
  ...API,
  "/api/companies": [company],
  "/api/setup-progress": { dismissed: false, step: 7, companyId: "c1" },
  "/api/companies/c1/projects": [project],
  "/api/companies/c1/setup-checklist": [],
  "/api/companies/c1/start-block": { items: [], noFunding: [], holds, companyId: "c1", companyName: "App Co", someCanStart: holds.length === 0 },
});

const boardApi = (hold: StartHold) => ({
  ...API,
  "/api/companies": [company],
  "/api/companies/c1/projects": [project],
  "/api/projects/p1/board": board(hold),
});

const ticketApi = (hold: StartHold) => ({
  ...API,
  "/api/companies": [company],
  "/api/tickets/t1": ticket(hold),
  "/api/tickets/t1/reviews": [],
  "/api/tickets/t1/links": { waitsOn: [], blocks: [] },
  "/api/tickets/t1/record": { runs: { total: 0, errored: 0 }, spendMicros: 0, capMicros: null, lastCheck: null },
  "/api/tickets/t1/checks": { checks: [] },
  "/api/tickets/t1/state-history": { state: "backlog", complete: true, transitions: [] },
  "/api/tickets/t1/artifacts": [],
  "/api/tickets/t1/images": [],
  "/api/tickets/t1/messages": { items: [], hasMore: false, live: null },
  "/api/tickets/t1/runs": [],
  "/api/companies/c1/objectives": [],
  "/api/companies/c1/features": { features: [], criteria: [] },
  "/api/companies/c1/start-block": { items: [], noFunding: [], holds: [], companyId: "c1", companyName: "App Co" },
});

const startBlock = (items: Array<{ id: "claude" | "funding" | "runner"; label: string }>, holds: StartHold[], someCanStart: boolean) => ({
  items,
  noFunding: items.some((i) => i.id === "claude") ? ["ceo1"] : [],
  blockedNames: items.some((i) => i.id === "claude") ? ["the CEO"] : [],
  ceoBlocked: items.some((i) => i.id === "claude"),
  holds,
  companyId: "c1",
  companyName: "App Co",
  someCanStart,
});

const dashboardApi = (block: ReturnType<typeof startBlock>) => ({
  ...API,
  "/api/companies": [company],
  "/api/decisions/tally": { open: 0, waiting: 0 },
  "/api/companies/c1/start-block": block,
  "/api/companies/c1/dashboard": {
    agents: [],
    health: { usage: { agents: 0, accounts: [], firstResetAt: null } },
    stats: { agents: 1, running: 0, paused: 0, inProgress: 0, inReview: 0, open: 0, blocked: 0, decisionsWaiting: 0, monthCostMicros: 0, monthSubscriptionTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, monthSubscriptionRuns: 0, monthSubscriptionUnrecorded: 0 },
    runsByDay: [],
    ticketsByDay: [],
    recentTickets: [],
  },
  "/api/companies/c1/import-checklist": { steps: [] },
});

// The Decisions page with the fence choice card that the bar's Choose button opens (tally 1, not 0 over a waiting card).
const decisionsApi = (block: ReturnType<typeof startBlock>) => ({
  ...dashboardApi(block),
  "/api/decisions": [fenceDecision],
  "/api/decisions/tally": { open: 1, waiting: 0 },
});

type Kind = "wizard" | "board" | "ticket" | "dashboard" | "decisions";
const hashFor: Record<Kind, string> = { wizard: "#/setup", board: "#board/p1", ticket: "#/tickets/t1", dashboard: "#/dashboard", decisions: "#/decisions" };
const waitFor: Record<Kind, string> = {
  wizard: "#setup-ticket-title",
  board: '[data-testid="board-start-hold"]',
  ticket: '[data-testid="not-started"]',
  dashboard: '[data-testid="start-block-bar"]',
  decisions: '[data-testid="start-block-bar"]',
};

async function open(kind: Kind, api: Record<string, unknown>, width: number): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height: width < 700 ? 844 : 900 }, deviceScaleFactor: 1, hasTouch: width < 700, isMobile: width < 700 })) as Page;
  await stubApi(page, api);
  await page.goto(`${server!.resolvedUrls.local[0]}${hashFor[kind]}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForSelector(waitFor[kind], { timeout: 30_000 });
  if (kind === "ticket") await page.waitForSelector(".activity-compose textarea", { timeout: 30_000 });
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
  return page;
}

const shot = async (page: Page, name: string, width: number) => {
  if (!scratch) return;
  const dir = path.join(scratch, "start-holds");
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `bos-5074-${name}-${width}.png`), fullPage: true });
};

describe.skipIf(skip)("the shared start answer on the real screens (BOS-5074)", () => {
  for (const width of [1440, 390, 380]) {
    const phone = width < 700;

    it(`${width}px: the wizard tick names the fence choice, sits with the first line, and never promises a start`, async () => {
      const held = await open("wizard", wizardApi([fenceHold]), width);
      try {
        const r = await held.evaluate(() => {
          const card = document.querySelector(".setup-card") as HTMLElement;
          const link = [...card.querySelectorAll("a")].find((x) => x.textContent?.trim() === "Choose now") as HTMLAnchorElement | undefined;
          const label = link?.closest("label") ?? card.querySelector('label[for="setup-ticket-to-ceo"]');
          const input = card.querySelector('input[type="checkbox"]') as HTMLInputElement;
          const box = card.querySelector('label[for="setup-ticket-to-ceo"]') as HTMLElement;
          const lr = link?.getBoundingClientRect();
          const br = box?.getBoundingClientRect();
          const ir = input?.getBoundingClientRect();
          const rr = label?.getBoundingClientRect();
          return {
            text: card.innerText,
            href: link?.getAttribute("href") ?? "",
            visible: !!lr && lr.width > 0 && lr.height > 0,
            height: lr?.height ?? 0,
            underText: !!lr && !!br && lr.top >= br.bottom - 1,
            indented: !!lr && !!br && Math.abs(lr.left - br.left) <= 2,
            notInLabel: !!link && !link.closest("label"),
            tickAligned: Math.abs((ir?.top ?? 0) - (rr?.top ?? 0)) <= 5,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(r.text).toContain("Give it to the CEO. They can't start until you choose how agents may work on this machine.");
        expect(r.text).not.toMatch(/starts straight away/);
        expect(r.href).toBe("#/decisions/d1");
        expect(r.visible).toBe(true);
        expect(r.underText).toBe(true);
        expect(r.indented).toBe(true);
        expect(r.notInLabel).toBe(true);
        expect(r.tickAligned).toBe(true);
        if (phone) expect(r.height).toBeGreaterThanOrEqual(44);
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(held, "wizard-held", width);
      } finally {
        await held.close();
      }
      const stopped = await open("wizard", wizardApi([stoppedHold]), width);
      try {
        const text = await stopped.evaluate(() => (document.querySelector(".setup-card") as HTMLElement).innerText);
        expect(text).toContain("Give it to the CEO. They can't start while agents are stopped on this machine.");
        expect(text).toContain("Change this");
        await shot(stopped, "wizard-stopped", width);
      } finally {
        await stopped.close();
      }
      const starting = await open("wizard", wizardApi([]), width);
      try {
        const text = await starting.evaluate(() => (document.querySelector(".setup-card") as HTMLElement).innerText);
        expect(text).toContain("Give it to the CEO now. They start within a minute or so, if they are free.");
        expect(text).not.toMatch(/starts straight away/);
        await shot(starting, "wizard-starting", width);
      } finally {
        await starting.close();
      }
    });

    it(`${width}px: the Board card keeps icon and text on one row, the fix button below, full size on a phone`, async () => {
      const held = await open("board", boardApi(fenceHold), width);
      try {
        const r = await held.evaluate(() => {
          const line = document.querySelector('[data-testid="board-start-hold"]') as HTMLElement;
          const card = line.closest(".ticket") as HTMLElement;
          const main = line.querySelector(".start-hold-main") as HTMLElement;
          const ico = main.querySelector(".ico") as HTMLElement;
          const text = main.children[1] as HTMLElement;
          const a = line.querySelector("a") as HTMLAnchorElement | null;
          const l = line.getBoundingClientRect();
          const c = card.getBoundingClientRect();
          const mr = main.getBoundingClientRect();
          const ir = ico.getBoundingClientRect();
          const tr = text.getBoundingClientRect();
          const ar = a?.getBoundingClientRect();
          return {
            text: line.innerText,
            href: a?.getAttribute("href") ?? "",
            aria: a?.getAttribute("aria-label") ?? "",
            inside: l.left >= c.left - 1 && l.right <= c.right + 1,
            visible: !!ar && ar.width > 0 && ar.height > 0,
            sameRow: Math.abs(ir.top - tr.top) <= 3 && tr.left >= ir.right - 1,
            buttonBelow: !!ar && ar.top >= mr.bottom - 1,
            buttonLeft: !!ar && ar.left >= c.left - 1,
            height: ar?.height ?? 0,
            overflow: card.scrollWidth - card.clientWidth,
          };
        });
        expect(r.text).toContain("Not started: your choice needed");
        expect(r.href).toBe("#/decisions/d1");
        expect(r.aria).toBe("Choose, APP-1");
        expect(r.visible).toBe(true);
        expect(r.inside).toBe(true);
        expect(r.sameRow).toBe(true);
        expect(r.buttonBelow).toBe(true);
        expect(r.buttonLeft).toBe(true);
        if (phone) expect(r.height).toBeGreaterThanOrEqual(44);
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(held, "board-held", width);
      } finally {
        await held.close();
      }
      const runner = await open("board", boardApi(runnerHold), width);
      try {
        const r = await runner.evaluate(() => {
          const card = document.querySelector('[data-testid="board-start-hold"]')!.closest(".ticket") as HTMLElement;
          const a = document.querySelector('[data-testid="board-start-hold"] a') as HTMLAnchorElement | null;
          const ar = a?.getBoundingClientRect();
          const cr = card.getBoundingClientRect();
          return { text: card.innerText, label: a?.textContent?.trim() ?? "", aria: a?.getAttribute("aria-label") ?? "", fits: !!ar && ar.right <= cr.right + 1, height: ar?.height ?? 0, overflow: card.scrollWidth - card.clientWidth };
        });
        expect(r.text).toContain("Not started: runner is off");
        expect(r.label).toBe("Open the runner page");
        expect(r.aria).toBe("Open the runner page, APP-1");
        expect(r.fits).toBe(true);
        if (phone) expect(r.height).toBeGreaterThanOrEqual(44);
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(runner, "board-runner", width);
      } finally {
        await runner.close();
      }
      const starting = await open("board", boardApi(startingHold), width);
      try {
        const r = await starting.evaluate(() => {
          const line = document.querySelector('[data-testid="board-start-hold"]') as HTMLElement;
          return { text: line.innerText, links: line.querySelectorAll("a,button").length, act: line.classList.contains("act") };
        });
        expect(r.text).toContain("Starting soon");
        expect(r.links).toBe(0);
        expect(r.act).toBe(false);
        await shot(starting, "board-starting", width);
      } finally {
        await starting.close();
      }
      const waiting = await open("board", boardApi(waitingHold), width);
      try {
        const r = await waiting.evaluate(() => {
          const line = document.querySelector('[data-testid="board-start-hold"]') as HTMLElement;
          return { text: line.innerText, links: line.querySelectorAll("a,button").length };
        });
        expect(r.text).toContain("Waiting: quiet hours");
        expect(r.links).toBe(0);
        await shot(waiting, "board-waiting", width);
      } finally {
        await waiting.close();
      }
    });

    it(`${width}px: the task page banner has margins, puts its button beside the text on a computer, and is grey when waiting`, async () => {
      const held = await open("ticket", ticketApi(fenceHold), width);
      try {
        const r = await held.evaluate(() => {
          const banner = document.querySelector('[data-testid="not-started"]') as HTMLElement;
          const cs = getComputedStyle(banner);
          const a = banner.querySelector("a") as HTMLAnchorElement | null;
          const text = banner.querySelector("span") as HTMLElement;
          const b = banner.getBoundingClientRect();
          const tr = text.getBoundingClientRect();
          const ar = a?.getBoundingClientRect();
          return {
            text: banner.innerText,
            href: a?.getAttribute("href") ?? "",
            inside: !!ar && ar.left >= b.left - 1 && ar.right <= b.right + 1,
            visible: !!ar && ar.width > 0 && ar.height > 0,
            marginTop: cs.marginTop,
            marginLeft: cs.marginLeft,
            marginRight: cs.marginRight,
            beside: !!ar && ar.left >= tr.right - 1,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(r.text).toContain("The CEO can't start this yet: the agent fence, the lock that keeps each agent to its own files, isn't working on this machine. Choose whether agents may work without it.");
        expect(r.href).toBe("#/decisions/d1");
        expect(r.visible).toBe(true);
        expect(r.inside).toBe(true);
        expect(r.marginTop).toBe("12px");
        expect(r.marginLeft).toBe("18px");
        expect(r.marginRight).toBe("18px");
        expect(r.beside).toBe(!phone);
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(held, "ticket-held", width);
      } finally {
        await held.close();
      }
      const starting = await open("ticket", ticketApi(startingHold), width);
      try {
        const r = await starting.evaluate(() => {
          const banner = document.querySelector('[data-testid="not-started"]') as HTMLElement;
          const probe = document.createElement("span");
          probe.style.background = "var(--grey-soft)";
          document.body.appendChild(probe);
          const grey = getComputedStyle(probe).backgroundColor;
          probe.remove();
          const cs = getComputedStyle(banner);
          return {
            text: banner.innerText,
            links: banner.querySelectorAll("a,button").length,
            waitClass: banner.classList.contains("start-wait"),
            grey: cs.backgroundColor === grey,
            border: cs.borderTopWidth,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(r.text).toContain("The CEO has this and will start in a moment.");
        expect(r.links).toBe(0);
        expect(r.waitClass).toBe(true);
        expect(r.grey).toBe(true);
        expect(r.border).toBe("1px");
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(starting, "ticket-starting", width);
      } finally {
        await starting.close();
      }
      const stopped = await open("ticket", ticketApi(stoppedHold), width);
      try {
        const r = await stopped.evaluate(() => {
          const banner = document.querySelector('[data-testid="not-started"]') as HTMLElement;
          return { text: banner.innerText, href: banner.querySelector("a")?.getAttribute("href") ?? "", act: banner.classList.contains("start-block") };
        });
        expect(r.text).toContain("The CEO can't start this yet: you chose to keep agents stopped on this machine.");
        expect(r.href).toBe("#/settings/c1/runner");
        expect(r.act).toBe(true);
        await shot(stopped, "ticket-stopped", width);
      } finally {
        await stopped.close();
      }
      const guard = await open("ticket", ticketApi(guardHold), width);
      try {
        const r = await guard.evaluate(() => {
          const banner = document.querySelector('[data-testid="not-started"]') as HTMLElement;
          return { text: banner.innerText, href: banner.querySelector("a")?.getAttribute("href") ?? "" };
        });
        expect(r.text).toContain("The CEO can't start this yet: the network guard, which keeps agents off your home network, isn't working on this machine. Choose whether agents may work without it.");
        expect(r.href).toBe("#/decisions/d2");
        await shot(guard, "ticket-guard", width);
      } finally {
        await guard.close();
      }
      const help = await open("ticket", ticketApi(startingHold), width);
      try {
        if (phone) await help.click(".props-toggle");
        await help.waitForSelector('button[aria-label="About Assigned to"]', { state: "visible" });
        await help.click('button[aria-label="About Assigned to"]');
        const text = await help.evaluate(() => document.querySelector('[role="region"][aria-label="About Assigned to"]')?.textContent ?? "");
        expect(text).toContain("The agent you choose starts within a minute or so, if they are free and nothing is holding the task. In review, this shows who wrote the work.");
        expect(text).not.toMatch(/starts straight away/);
        await shot(help, "ticket-assigned-help", width);
      } finally {
        await help.close();
      }
    });

    it(`${width}px: the queue wait names the owner's items, or both queues, and fits`, async () => {
      const cases: Array<[string, StartHold, string]> = [
        ["owner-queue", { code: "queue", variant: "ownerQueue", agentName: "CEO", agentId: "ceo1", companyName: "App Co", projectName: "Site" }, "You set new tasks to wait while this many items need your answer. This starts when fewer are waiting."],
        ["both-queues", { code: "queue", variant: "ownerQueueBoth", agentName: "CEO", agentId: "ceo1", companyName: "App Co", projectName: "Site" }, "New tasks wait because items need your answer and finished work is still waiting to be checked or merged. This starts when both queues are shorter."],
      ];
      for (const [name, hold, sentence] of cases) {
        const page = await open("ticket", ticketApi(hold), width);
        try {
          const r = await page.evaluate(() => {
            const banner = document.querySelector('[data-testid="not-started"]') as HTMLElement;
            return { text: banner.innerText, href: banner.querySelector("a")?.getAttribute("href") ?? "", overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
          });
          expect(r.text).toContain(sentence);
          expect(r.text).toContain("Open Decisions");
          expect(r.href).toBe("#/decisions");
          expect(r.overflow).toBeLessThanOrEqual(1);
          await shot(page, `ticket-${name}`, width);
        } finally {
          await page.close();
        }
      }
      const boardPage = await open("board", boardApi(cases[0]![1]), width);
      try {
        const r = await boardPage.evaluate(() => {
          const line = document.querySelector('[data-testid="board-start-hold"]') as HTMLElement;
          return { text: line.innerText, href: line.querySelector("a")?.getAttribute("href") ?? "", overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
        });
        expect(r.text).toContain("Waiting: items need you");
        expect(r.href).toBe("#/decisions");
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(boardPage, "board-owner-queue", width);
      } finally {
        await boardPage.close();
      }
    });

    it(`${width}px: Dashboard and Decisions show one fence row with one button, and the Dashboard agrees underneath`, async () => {
      const fenceBlock = startBlock([], [fenceGate], false);
      const dash = await open("dashboard", dashboardApi(fenceBlock), width);
      try {
        const r = await dash.evaluate(() => {
          const bar = document.querySelector('[data-testid="start-block-bar"]') as HTMLElement;
          const links = [...bar.querySelectorAll("a.btn, button.btn")].map((a) => ({ text: a.textContent?.trim() ?? "", href: a.getAttribute("href") ?? "" }));
          const usage = [...document.querySelectorAll(".dash-line")].find((li) => li.textContent?.includes("No agent can start yet")) as HTMLElement | undefined;
          const ulink = usage?.querySelector("a") as HTMLAnchorElement | null;
          return {
            bar: bar.innerText,
            links,
            page: document.body.innerText,
            usage: usage?.innerText ?? "",
            usageHref: ulink?.getAttribute("href") ?? "",
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(r.bar).toContain("Your agents can't start yet.");
        expect(r.bar).toContain("The agent fence, the lock that keeps each agent to its own files, isn't working on this machine. Nothing starts until you choose what to do.");
        expect(r.links).toEqual([{ text: "Choose", href: "#/decisions/d1" }]);
        expect(r.page).not.toContain("Nothing needs you.");
        expect(r.page).toContain("No agent has a decision for you right now. When one needs an answer, an approval or more budget, it appears here.");
        if (!phone) {
          expect(r.usage).toContain("No agent can start yet");
          expect(r.usage).toContain("First, choose how agents may work on this machine.");
        }
        expect(r.usage).toContain("Open Decisions.");
        expect(r.usageHref).toBe("#/decisions/d1");
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(dash, "dashboard-fence", width);
      } finally {
        await dash.close();
      }
      const bothBlock = startBlock([{ id: "claude", label: "an account to run on" }], [{ code: "account", agentId: "ceo1", agentName: "the CEO", ceoBlocked: true, companyName: "App Co" }, fenceGate], false);
      const both = await open("dashboard", dashboardApi(bothBlock), width);
      try {
        const r = await both.evaluate(() => {
          const bar = document.querySelector('[data-testid="start-block-bar"]') as HTMLElement;
          const links = [...bar.querySelectorAll("a.btn, button.btn")].map((a) => ({ text: a.textContent?.trim() ?? "", href: a.getAttribute("href") ?? "" }));
          return { bar: bar.innerText, links, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
        });
        expect(r.bar).toContain("Missing: an account to run on.");
        expect(r.links).toEqual([{ text: "Finish setting up", href: "#/setup" }]);
        expect(r.bar).not.toContain("Choose");
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(both, "dashboard-account-and-fence", width);
      } finally {
        await both.close();
      }
      const dec = await open("decisions", decisionsApi(fenceBlock), width);
      try {
        const r = await dec.evaluate(() => {
          const bar = document.querySelector('[data-testid="start-block-bar"]') as HTMLElement;
          const links = [...bar.querySelectorAll("a.btn, button.btn")].map((a) => ({ text: a.textContent?.trim() ?? "", href: a.getAttribute("href") ?? "" }));
          return { bar: bar.innerText, links, page: document.body.innerText, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
        });
        expect(r.bar).toContain("The agent fence, the lock that keeps each agent to its own files, isn't working on this machine.");
        expect(r.links).toEqual([{ text: "Choose", href: "#/decisions/d1" }]);
        expect(r.page).not.toContain("Nothing needs you.");
        expect(r.page).not.toContain("NaN");
        expect(r.page).toContain(`${figureText("decisions.needYou", 1)} in App Co`);
        expect(r.page).toContain("App Co's agent work is held");
        expect(r.page).toContain("Keep agents stopped");
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(dec, "decisions-fence", width);
      } finally {
        await dec.close();
      }
      const guard = await open("dashboard", dashboardApi(startBlock([], [guardGate], false)), width);
      try {
        const r = await guard.evaluate(() => {
          const bar = document.querySelector('[data-testid="start-block-bar"]') as HTMLElement;
          return { bar: bar.innerText, links: [...bar.querySelectorAll("a.btn, button.btn")].map((a) => a.textContent?.trim()) };
        });
        expect(r.bar).toContain("The network guard, which keeps agents off your home network, isn't working on this machine.");
        expect(r.links).toEqual(["Choose"]);
        await shot(guard, "dashboard-guard", width);
      } finally {
        await guard.close();
      }
    });
  }

  it("leaves the start line off a Board card while an agent is shown working on it", async () => {
    const api = boardApi({ code: "no_start", agentName: "CEO", agentId: "ceo1", companyName: "App Co", projectName: "Site" });
    const b = api["/api/projects/p1/board"] as ReturnType<typeof board>;
    Object.assign(b.columns[0]!.tickets[0]!, { working: ["CEO"], workingSince: new Date().toISOString() });
    const page = (await browser!.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })) as Page;
    await stubApi(page, api);
    await page.goto(`${server!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForSelector('[data-live-work-mark="card"]', { timeout: 30_000 });
    try {
      const r = await page.evaluate(() => ({
        holds: document.querySelectorAll('[data-testid="board-start-hold"]').length,
        working: document.querySelector('[data-live-work-mark="card"]')?.textContent?.trim() ?? "",
      }));
      expect(r.holds).toBe(0);
      expect(r.working).toContain("CEO");
    } finally {
      await page.close();
    }
  });
});
