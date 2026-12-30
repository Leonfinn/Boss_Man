import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { StartHold, WorkInHandReport, WorkInHandSummary } from "@boss-man/shared";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = (name: string) => (scratch ? join(scratch, `bos-4468-${name}.png`) : null);

// BOS-4468 (Criterion 3): the Board's work-in-hand, limit and merged-per-day figures, the go-live pause notice,
// the held card's "Starts when…" line, and the Workflow report's Work in hand section, measured in headless Chromium
// against the real src/styles.css at laptop (1550, 1667) and phone (390, 380) widths.

const browser = await launch();
const server = browser ? await startVite() : null;
const skip = !browser || !server;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const geoff = { id: "a1", name: "Geoffrey", role: "worker", agentKind: "claude", status: "idle", companyId: "c1", model: "claude-sonnet-4-5", fundingSourceId: "f1", paused: false, starred: false, duty: null };
const company = { id: "c1", name: "App Co", mission: "Ship it", paused: false, ticketPrefix: "APP", agents: [geoff] };
const project = { id: "p1", companyId: "c1", name: "Development", repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null };

const normalSummary: WorkInHandSummary = {
  count: 18,
  limit: 40,
  kept: 3,
  ordinaryLimit: 37,
  keptInUse: 0,
  mergedLast7Days: 38,
  mergedPerDay: 5.4,
  nextToLand: { id: "t2", ref: "APP-4402", title: "Merge queue check", state: "review" },
};

const goLiveSummary: WorkInHandSummary = {
  count: 169,
  limit: 40,
  kept: 3,
  ordinaryLimit: 37,
  keptInUse: 1,
  mergedLast7Days: 308,
  mergedPerDay: 44,
  nextToLand: { id: "t2", ref: "APP-4402", title: "Merge queue check", state: "review" },
};

const agentHold: StartHold = {
  code: "hand_agent",
  agentName: "Geoffrey",
  agentId: "a1",
  companyName: "App Co",
  projectName: "Development",
  inHand: { full: "agent", count: 4, limit: 4, kept: 3, nextRef: "APP-4402" },
};

const companyHold: StartHold = {
  code: "hand_company",
  agentName: "Geoffrey",
  agentId: "a1",
  companyName: "App Co",
  projectName: "Development",
  inHand: { full: "company", count: 169, limit: 40, ordinaryLimit: 37, kept: 3, nextRef: "APP-4402" },
};

const bothFullHold: StartHold = {
  code: "hand_company",
  agentName: "Geoffrey",
  agentId: "a1",
  companyName: "App Co",
  projectName: "Development",
  inHand: { full: "company", count: 169, limit: 40, ordinaryLimit: 37, kept: 3, nextRef: "APP-4402", alsoAgent: { count: 4, limit: 4, nextRef: "APP-4402" } },
};

const boardPayload = (workInHand: WorkInHandSummary, hold: StartHold, extraHold?: StartHold) => ({
  project,
  workingAgents: 2,
  workInHand,
  withoutTicket: [],
  columns: ["backlog", "ready", "in_progress", "blocked", "review", "done"].map((state, i) => ({
    id: `col${i}`,
    name: state === "ready" ? "Ready" : state === "in_progress" ? "In progress" : state === "review" ? "In review" : state,
    systemState: state,
    wipLimit: null,
    tickets: state === "ready"
      ? [
          {
            id: "t1", number: 4468, title: "Show why starts pause at the limit", systemState: "ready", outcome: null,
            assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: null, risk: "medium",
            planFirst: false, planApprovedAt: null, hasPlan: false, featureId: null, featureTitle: null, working: [],
            startHold: hold,
          },
          ...(extraHold
            ? [{
                id: "t2", number: 4470, title: "Follow-up for full agent at company limit", systemState: "ready", outcome: null,
                assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: null, risk: "medium",
                planFirst: false, planApprovedAt: null, hasPlan: false, featureId: null, featureTitle: null, working: [],
                startHold: extraHold,
              }]
            : []),
        ]
      : [],
  })),
});

const DAY_MS = 86_400_000;
const nowUtc = new Date();
const todayUtc = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate());
const dayOffset = (daysAgo: number) => new Date(todayUtc - daysAgo * DAY_MS).toISOString().slice(0, 10);

const workflowReport: WorkInHandReport = {
  ...goLiveSummary,
  daily: [
    { date: dayOffset(6), merged: 42, cancelled: 3 },
    { date: dayOffset(5), merged: 45, cancelled: 1 },
    { date: dayOffset(4), merged: 39, cancelled: 0 },
    { date: dayOffset(3), merged: 46, cancelled: 2 },
    { date: dayOffset(2), merged: 44, cancelled: 1 },
    { date: dayOffset(1), merged: 48, cancelled: 4 },
    { date: dayOffset(0), merged: 44, cancelled: 2 },
  ],
};

const boardApi = (workInHand: WorkInHandSummary, hold: StartHold, extraHold?: StartHold) => ({
  ...API,
  "/api/companies": [company],
  "/api/companies/c1/projects": [project],
  "/api/projects/p1/board": boardPayload(workInHand, hold, extraHold),
});

const settingsApi = () => ({
  ...API,
  "/api/companies": [company],
  "/api/wip-limits": { agent: 2, company: null, defaultAgent: 2 },
  "/api/work-in-hand-limits": {
    agent: 4,
    company: 40,
    kept: 3,
    defaults: { agent: 4, company: 40, kept: 3 },
    byCompany: { c1: { count: 18, mergedLast7Days: 38, mergedPerDay: 5.4 } },
  },
  "/api/run-limits": { instance: 6, company: 6, background: 2, defaults: { instance: 6, company: 6, background: 2 } },
  "/api/settings/check-queue": { slots: 2, defaultSlots: 2, maxSlots: 6, train: true, runnersTooOld: [], workers: [] },
  "/api/settings/merge-carry": { on: true, turnMinutes: 30, refresh: true },
});

const workflowApi = () => ({
  ...API,
  "/api/companies": [company],
  "/api/companies/c1/workflow": {
    days: 14,
    costBasis: "estimate",
    byRole: [],
    byAgent: [],
    handoffs: [],
    features: [],
    sizes: [],
    sizeNotes: [],
    workInHand: workflowReport,
  },
  "/api/companies/c1/retros/latest": { retro: null, changes: [] },
});

type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number };
const overlaps = (a: Rect, b: Rect) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;

const PROFILES = [
  { name: "laptop-1550", width: 1550, height: 1000, touch: false },
  { name: "laptop-1667x724", width: 1667, height: 724, touch: true },
  { name: "phone-390", width: 390, height: 844, touch: true },
  { name: "phone-380", width: 380, height: 800, touch: true },
];

async function open(route: string, api: Record<string, unknown>, p: (typeof PROFILES)[number], selector: string): Promise<Page> {
  const page = (await browser!.newPage({
    viewport: { width: p.width, height: p.height },
    deviceScaleFactor: p.touch ? 2 : 1,
    hasTouch: p.touch,
    isMobile: p.width < 700,
  })) as Page;
  await stubApi(page, api);
  await page.goto(`${server!.resolvedUrls.local[0]}${route}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForSelector(selector, { timeout: 30_000 });
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
  return page;
}

describe.skipIf(skip)("Board work-in-hand figures, pause notice and Starts when line (BOS-4468)", () => {
  for (const p of PROFILES) {
    it(`${p.name}: normal board renders the three figures without overlap and shows the held card's Starts when line`, async () => {
      const page = await open("#board/p1", boardApi(normalSummary, agentHold), p, '[data-testid="board-work-in-hand"]');
      try {
        const g = await page.evaluate(() => {
          const rect = (sel: string) => {
            const el = document.querySelector(sel) as HTMLElement | null;
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, text: (el.textContent ?? "").replace(/\s+/g, " ").trim() };
          };
          const holdEl = document.querySelector('[data-testid="board-start-hold"]') as HTMLElement | null;
          const cardEl = holdEl?.closest(".ticket") as HTMLElement | null;
          const hr = holdEl?.getBoundingClientRect();
          const cr = cardEl?.getBoundingClientRect();
          return {
            count: rect('[data-testid="wih-count"]'),
            limit: rect('[data-testid="wih-limit"]'),
            merged: rect('[data-testid="wih-merged-per-day"]'),
            pause: rect('[data-testid="board-wih-pause"]'),
            holdText: holdEl?.innerText.trim() ?? "",
            holdInsideCard: !!hr && !!cr && hr.left >= cr.left - 1 && hr.right <= cr.right + 1,
            viewport: document.documentElement.clientWidth,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(g.count?.text).toContain("Work in hand 18");
        expect(g.limit?.text).toContain("Limit 40 (3 kept for urgent work)");
        expect(g.merged?.text).toContain("Merged 5.4 a day");
        expect(g.pause).toBeNull();
        const figs = [g.count!, g.limit!, g.merged!];
        for (const f of figs) {
          expect(f.width).toBeGreaterThan(20);
          expect(f.height).toBeGreaterThan(16);
          expect(f.left).toBeGreaterThanOrEqual(-1);
          expect(f.right).toBeLessThanOrEqual(g.viewport + 1);
        }
        expect(overlaps(figs[0]!, figs[1]!)).toBe(false);
        expect(overlaps(figs[0]!, figs[2]!)).toBe(false);
        expect(overlaps(figs[1]!, figs[2]!)).toBe(false);
        expect(g.holdText).toContain("Can start when one of Geoffrey's 4 tickets in hand finishes (APP-4402 looks closest)");
        expect(g.holdInsideCard).toBe(true);
        expect(g.overflow).toBeLessThanOrEqual(1);
      } finally {
        await page.close();
      }
    }, 60_000);

    it(`${p.name}: go-live day board shows calm pause/resume notice beside the three figures without overlap`, async () => {
      const page = await open("#board/p1", boardApi(goLiveSummary, companyHold, bothFullHold), p, '[data-testid="board-wih-pause"]');
      try {
        const g = await page.evaluate(() => {
          const rect = (sel: string) => {
            const el = document.querySelector(sel) as HTMLElement | null;
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, text: (el.textContent ?? "").replace(/\s+/g, " ").trim(), cls: el.className };
          };
          const holdEls = [...document.querySelectorAll('[data-testid="board-start-hold"]')] as HTMLElement[];
          const holdInsideAll = holdEls.every((el) => {
            const hr = el.getBoundingClientRect();
            const cr = el.closest(".ticket")?.getBoundingClientRect();
            return !!cr && hr.left >= cr.left - 1 && hr.right <= cr.right + 1;
          });
          return {
            count: rect('[data-testid="wih-count"]'),
            limit: rect('[data-testid="wih-limit"]'),
            merged: rect('[data-testid="wih-merged-per-day"]'),
            pause: rect('[data-testid="board-wih-pause"]'),
            holdTexts: holdEls.map((el) => el.innerText.trim()),
            holdInsideAll,
            viewport: document.documentElement.clientWidth,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(g.count?.text).toContain("Work in hand 169");
        expect(g.limit?.text).toContain("Limit 40 (3 kept for urgent work)");
        expect(g.merged?.text).toContain("Merged 44 a day");
        expect(g.pause?.cls).toContain("start-wait");
        expect(g.pause?.cls).not.toContain("start-block");
        expect(g.pause?.text).toContain("New tickets are waiting: 169 are already in hand (started but not finished) and the limit is 40, with 3 places kept for urgent work.");
        expect(g.pause?.text).toContain("Work already started carries on.");
        expect(g.pause?.text).toContain("in about 3 days at the pace of the last 7 days");
        expect(g.holdTexts[0]).toContain("Can start when fewer than 37 tickets are in hand (now 169)");
        expect(g.holdTexts[1]).toContain("Can start when fewer than 37 tickets are in hand (now 169) and one of Geoffrey's 4 finishes");
        expect(g.holdInsideAll).toBe(true);
        const boxes = [g.count!, g.limit!, g.merged!, g.pause!];
        for (const b of boxes) {
          expect(b.width).toBeGreaterThan(20);
          expect(b.height).toBeGreaterThan(16);
          expect(b.left).toBeGreaterThanOrEqual(-1);
          expect(b.right).toBeLessThanOrEqual(g.viewport + 1);
        }
        for (let i = 0; i < boxes.length; i++) {
          for (let j = i + 1; j < boxes.length; j++) {
            expect(overlaps(boxes[i]!, boxes[j]!)).toBe(false);
          }
        }
        expect(g.overflow).toBeLessThanOrEqual(1);
        const shot = p.name === "laptop-1550" ? shotPath("board-golive-laptop-1550") : null;
        if (shot) await page.screenshot({ path: shot });
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  for (const p of [PROFILES[0]!, PROFILES[3]!]) {
    it(`${p.name}: Workflow report shows Work in hand figures, pause line, and 7-day table without overflow`, async () => {
      const page = await open("#/workflow", workflowApi(), p, '[data-testid="workflow-work-in-hand"]');
      try {
        const g = await page.evaluate(() => {
          const sec = document.querySelector('[data-testid="workflow-work-in-hand"]') as HTMLElement;
          return {
            text: (sec.textContent ?? "").replace(/\s+/g, " ").trim(),
            rows: sec.querySelectorAll("tbody tr").length,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(g.text).toContain("Work in hand 169");
        expect(g.text).toContain("Limit 40 (3 kept for urgent work)");
        expect(g.text).toContain("Merged 44 a day");
        expect(g.text).toContain("in about 3 days at the pace of the last 7 days");
        expect(g.rows).toBe(7);
        expect(g.overflow).toBeLessThanOrEqual(1);
      } finally {
        await page.close();
      }
    }, 60_000);

    it(`${p.name}: Settings -> Limits and checks shows the 7-day merge pace and work-in-hand line without overflow`, async () => {
      const page = await open("#/settings/c1/limits", settingsApi(), p, '[data-testid="wih-measured"]');
      try {
        const g = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="wih-measured"]') as HTMLElement;
          const r = el.getBoundingClientRect();
          return {
            text: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
            width: r.width,
            height: r.height,
            right: r.right,
            viewport: document.documentElement.clientWidth,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(g.text).toBe("In the last 7 days 38 tickets merged, about 5.4 a day. 18 are in hand now.");
        expect(g.width).toBeGreaterThan(20);
        expect(g.height).toBeGreaterThan(14);
        expect(g.right).toBeLessThanOrEqual(g.viewport + 1);
        expect(g.overflow).toBeLessThanOrEqual(1);
        const shot = shotPath(`settings-limits-${p.name}`);
        if (shot) {
          await page.evaluate(() => {
            document.querySelector('[data-testid="wih-measured"]')?.scrollIntoView({ block: "center" });
          });
          await page.screenshot({ path: shot });
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
