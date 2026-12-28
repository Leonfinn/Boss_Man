import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// BOS-5074: the shared start answer on the real screens (Vite in-process, real styles.css) in headless Chromium:
// the wizard's tick, the Board card and the task page, held for the fence and only starting. Checks the words,
// the fix button and that nothing runs off the screen at 1440 and 390 px, and saves screenshots to BOSSMAN_SCRATCH.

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

const fenceHold = { code: "fence", agentName: "CEO", agentId: "ceo1", companyName: "App Co", projectName: "Site", cardId: "d1" };
const startingHold = { code: "starting", agentName: "CEO", agentId: "ceo1", companyName: "App Co", projectName: "Site" };

const ticket = (hold: typeof fenceHold | typeof startingHold) => ({
  id: "t1", ref: "APP-1", title: "Draft a one-page proposal template", number: 1, systemState: "backlog", outcome: null, assigneeAgentId: "ceo1", assignee: "CEO", assignedToOwner: false,
  dueDate: null, blockedBy: [], blockedUntil: null, blockedUntilReason: null, branch: null, risk: null, size: null, planFirst: false, plan: null, planApprovedAt: null,
  featureId: null, milestoneId: null, body: null, lastActivityAt: new Date().toISOString(), createdAt: new Date().toISOString(), waitingOnOwner: false, reviewStage: null,
  projectId: "p1", project: "Site", companyId: "c1", repoUrl: null, defaultBranch: "main", mergeCommit: null, landing: "merge", verifyCommand: null, ownerSignoff: false,
  pullRequestUrl: null, pullRequestNumber: null, pullRequestNote: null, watcherAgentId: null, watchEveryMinutes: null, watchedAt: null, monitorAt: null, monitorNote: null,
  monitorAttempts: 0, monitorMax: 0, acceptanceCriteria: [], ownerSetup: null, noCode: false, urgent: false, stateNote: null, startHold: hold,
});

const board = (hold: typeof fenceHold | typeof startingHold) => ({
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

const wizardApi = (held: boolean) => ({
  ...API,
  "/api/companies": [company],
  "/api/setup-progress": { dismissed: false, step: 7, companyId: "c1" },
  "/api/companies/c1/projects": [project],
  "/api/companies/c1/setup-checklist": [],
  "/api/companies/c1/start-block": { items: [], noFunding: [], holds: held ? [fenceHold] : [], companyId: "c1", companyName: "App Co", someCanStart: true },
});

const boardApi = (held: boolean) => ({
  ...API,
  "/api/companies": [company],
  "/api/companies/c1/projects": [project],
  "/api/projects/p1/board": board(held ? fenceHold : startingHold),
});

const ticketApi = (held: boolean) => ({
  ...API,
  "/api/companies": [company],
  "/api/tickets/t1": ticket(held ? fenceHold : startingHold),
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

type Kind = "wizard" | "board" | "ticket";
type State = "held" | "starting";
const apiFor = (kind: Kind, state: State) => (kind === "wizard" ? wizardApi(state === "held") : kind === "board" ? boardApi(state === "held") : ticketApi(state === "held"));
const hashFor: Record<Kind, string> = { wizard: "#/setup", board: "#board/p1", ticket: "#/tickets/t1" };

async function open(kind: Kind, state: State, width: number): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height: width < 700 ? 844 : 900 }, deviceScaleFactor: 1, hasTouch: width < 700, isMobile: width < 700 })) as Page;
  await stubApi(page, apiFor(kind, state));
  await page.goto(`${server!.resolvedUrls.local[0]}${hashFor[kind]}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  if (kind === "wizard") await page.waitForSelector("#setup-ticket-title", { timeout: 30_000 });
  else if (kind === "board") await page.waitForSelector('[data-testid="board-start-hold"]', { timeout: 30_000 });
  else {
    await page.waitForSelector(".activity-compose textarea", { timeout: 30_000 });
    try {
      await page.waitForSelector('[data-testid="not-started"]', { timeout: 8_000 });
    } catch (e) {
      const text = await page.evaluate(() => (document.querySelector(".activity") as HTMLElement | null)?.innerText ?? document.body.innerText);
      throw new Error(`not-started missing on ${kind}/${state} ${width}: ${text.slice(0, 600)}`);
    }
  }
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
  return page;
}

const shot = async (page: Page, kind: Kind, state: State, width: number) => {
  if (!scratch) return;
  const dir = path.join(scratch, "start-holds");
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `bos-5074-${kind}-${state}-${width}.png`), fullPage: true });
};

describe.skipIf(skip)("the shared start answer on the real screens (BOS-5074)", () => {
  for (const width of [1440, 390]) {
    it(`${width}px: the wizard tick names the fence choice and never promises a start`, async () => {
      const held = await open("wizard", "held", width);
      try {
        const text = await held.evaluate(() => (document.querySelector(".setup-card") as HTMLElement).innerText);
        expect(text).toContain("Give it to CEO. They can't start until you choose how agents may work on this machine.");
        expect(text).not.toMatch(/starts straight away/);
        expect(text).toContain("Choose now");
        const link = await held.evaluate(() => {
          const a = [...document.querySelectorAll(".setup-card a")].find((x) => x.textContent?.trim() === "Choose now") as HTMLAnchorElement | undefined;
          const r = a?.getBoundingClientRect();
          return { href: a?.getAttribute("href") ?? "", visible: !!r && r.width > 0 && r.height > 0, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
        });
        expect(link.href).toBe("#/decisions/d1");
        expect(link.visible).toBe(true);
        expect(link.overflow).toBeLessThanOrEqual(1);
        await shot(held, "wizard", "held", width);
      } finally {
        await held.close();
      }
      const starting = await open("wizard", "starting", width);
      try {
        const text = await starting.evaluate(() => (document.querySelector(".setup-card") as HTMLElement).innerText);
        expect(text).toContain("Give it to CEO now. They start within a minute or so, if they are free.");
        expect(text).not.toMatch(/starts straight away/);
        await shot(starting, "wizard", "starting", width);
      } finally {
        await starting.close();
      }
    });

    it(`${width}px: the Board card says why it has not started, with its fix button, or that it is starting`, async () => {
      const held = await open("board", "held", width);
      try {
        const r = await held.evaluate(() => {
          const line = document.querySelector('[data-testid="board-start-hold"]') as HTMLElement;
          const card = line.closest(".ticket") as HTMLElement;
          const a = line.querySelector("a") as HTMLAnchorElement | null;
          const l = line.getBoundingClientRect();
          const c = card.getBoundingClientRect();
          const ar = a?.getBoundingClientRect();
          return { text: line.innerText, href: a?.getAttribute("href") ?? "", inside: l.left >= c.left - 1 && l.right <= c.right + 1, visible: !!ar && ar.width > 0 && ar.height > 0, overflow: card.scrollWidth - card.clientWidth };
        });
        expect(r.text).toContain("Not started: your choice needed");
        expect(r.href).toBe("#/decisions/d1");
        expect(r.visible).toBe(true);
        expect(r.inside).toBe(true);
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(held, "board", "held", width);
      } finally {
        await held.close();
      }
      const starting = await open("board", "starting", width);
      try {
        const r = await starting.evaluate(() => {
          const line = document.querySelector('[data-testid="board-start-hold"]') as HTMLElement;
          return { text: line.innerText, links: line.querySelectorAll("a,button").length };
        });
        expect(r.text).toContain("Starting soon");
        expect(r.links).toBe(0);
        await shot(starting, "board", "starting", width);
      } finally {
        await starting.close();
      }
    });

    it(`${width}px: the task page banner says why it has not started with its button, or that it is starting`, async () => {
      const held = await open("ticket", "held", width);
      try {
        const r = await held.evaluate(() => {
          const banner = document.querySelector('[data-testid="not-started"]') as HTMLElement;
          const a = banner.querySelector("a") as HTMLAnchorElement | null;
          const b = banner.getBoundingClientRect();
          const ar = a?.getBoundingClientRect();
          return { text: banner.innerText, href: a?.getAttribute("href") ?? "", inside: !!ar && ar.left >= b.left - 1 && ar.right <= b.right + 1, visible: !!ar && ar.width > 0 && ar.height > 0, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
        });
        expect(r.text).toContain("The CEO can't start this yet: this machine can't provide the agent fence, the lock that keeps each agent to its own files. Choose whether agents may work without it.");
        expect(r.href).toBe("#/decisions/d1");
        expect(r.visible).toBe(true);
        expect(r.inside).toBe(true);
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(held, "ticket", "held", width);
      } finally {
        await held.close();
      }
      const starting = await open("ticket", "starting", width);
      try {
        const r = await starting.evaluate(() => {
          const banner = document.querySelector('[data-testid="not-started"]') as HTMLElement;
          return { text: banner.innerText, links: banner.querySelectorAll("a,button").length, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
        });
        expect(r.text).toContain("The CEO has this and will start in a moment.");
        expect(r.links).toBe(0);
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(starting, "ticket", "starting", width);
      } finally {
        await starting.close();
      }
    });
  }
});
