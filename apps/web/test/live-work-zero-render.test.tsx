import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, stubApi, launch, startVite, type Page } from "./real-page";

// BOS-3534 (DR-089 part B): with 0 live runs, NO screen shows a pulse — checked in headless Chromium
// over the real Board strip, the In progress lane, and the Dashboard at phone width (and desktop width).
// Mounted in the real app (Vite in-process, real styles.css). Skipped, not failed, where no browser is installed.

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const skip = !browser || !server;

type Card = Record<string, unknown> & { id: string; systemState: string };
type BoardFixture = {
  project: unknown;
  workingAgents: number;
  withoutTicket: unknown[];
  columns: Array<{ id: string; name: string; systemState: string; wipLimit: number | null; tickets: Card[] }>;
};

const baseBoard = API["/api/projects/p1/board"] as BoardFixture;

const idleCard = (id: string, n: number, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Idle task ${n} with a title long enough to wrap cleanly inside a phone card`,
  number: n,
  systemState: "in_progress",
  outcome: null,
  assigneeAgentId: "a1",
  assignedToOwner: false,
  dueDate: null,
  blockedBy: [],
  branch: "b",
  risk: "low",
  size: 2,
  planFirst: false,
  plan: null,
  planApprovedAt: null,
  featureId: null,
  body: null,
  lastActivityAt: new Date().toISOString(),
  waitingOnOwner: false,
  reviewStage: null,
  ...extra,
});

const zeroBoard: BoardFixture = {
  ...baseBoard,
  workingAgents: 0,
  columns: baseBoard.columns.map((c) =>
    c.systemState === "in_progress"
      ? {
          ...c,
          tickets: [
            idleCard("idle-1", 201, { idleReason: "update_hold" }),
            idleCard("idle-2", 202, { idleReason: "failed_check" }),
            idleCard("idle-3", 203, { planFirst: true, plan: null }),
          ],
        }
      : c,
  ),
};

const zeroDashboard = {
  agents: [],
  stats: {
    agents: 1,
    running: 0,
    paused: 0,
    inProgress: 3,
    inReview: 0,
    inProgressCounted: 3,
    nextUp: 2,
    beingChecked: 0,
    waitingGoLive: 0,
    watching: 0,
    open: 5,
    blocked: 0,
    decisionsWaiting: 0,
    monthCostMicros: 0,
    monthSubscriptionTokens: { input: 0, output: 0 },
    monthSubscriptionRuns: 0,
    monthSubscriptionUnrecorded: 0,
  },
  health: {},
  runsByDay: [],
  ticketsByDay: [],
  recentTickets: [],
};

const api: Record<string, unknown> = {
  ...API,
  "/api/projects/p1/board": zeroBoard,
  "/api/companies/c1/dashboard": zeroDashboard,
  "/api/companies/c1/start-block": { items: [], noFunding: [] },
};

async function open(hash: string, waitFor: string, width: number, height: number): Promise<Page> {
  const page = (await browser!.newPage({
    viewport: { width, height },
    deviceScaleFactor: 1,
    hasTouch: width < 700,
    isMobile: width < 700,
  })) as Page;
  await stubApi(page, api);
  await page.goto(`${server!.resolvedUrls.local[0]}${hash}`, { waitUntil: "networkidle" });
  await page.waitForSelector(waitFor, { timeout: 15_000 });
  return page;
}

const findPulsing = (page: Page) =>
  page.evaluate(() => {
    const pulsing: string[] = [];
    for (const el of document.querySelectorAll("*")) {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      if (style.animationName.split(",").some((n) => n.trim() === "pulse")) {
        pulsing.push(`${el.tagName.toLowerCase()}.${[...el.classList].join(".")}`);
      }
    }
    return {
      pulsing,
      pulseDots: document.querySelectorAll(".pulse-dot").length,
      cardWorking: document.querySelectorAll(".ticket .working").length,
      strip: ((document.querySelector('[data-testid="work-stands"]') as HTMLElement | null)?.innerText ?? "").replace(/\s+/g, " ").trim(),
      standingWorkingClass: (document.querySelector('[data-testid="standing-working"]') as HTMLElement | null)?.className ?? null,
      stripOverflow: (() => {
        const s = document.querySelector('[data-testid="work-stands"]') as HTMLElement | null;
        return s ? s.getBoundingClientRect().right - document.documentElement.clientWidth : 0;
      })(),
    };
  });

const shot = async (page: Page, dir: string | undefined, name: string) => {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `bos-3534-${name}.png`), fullPage: true });
};

describe.skipIf(skip)("0 live runs: no screen pulses (BOS-3534, DR-089)", () => {
  const viewports: Array<[string, number, number]> = [
    ["phone-390", 390, 844],
    ["phone-380", 380, 800],
    ["desktop-1550", 1550, 1000],
  ];

  for (const [label, w, h] of viewports) {
    it(`Board strip and In progress lane at ${label}: 0 pulsing elements`, async () => {
      const page = await open("#board/p1", '[data-testid="work-stands"]', w, h);
      try {
        const r = await findPulsing(page);
        expect(r.pulsing).toEqual([]);
        expect(r.pulseDots).toBe(0);
        expect(r.cardWorking).toBe(0);
        // Idle In progress cards are listed in the strip button, not as a live pulsing pill.
        expect(r.strip).toContain("in progress, nobody on them now");
        expect(r.stripOverflow).toBeLessThanOrEqual(1);
        await shot(page, process.env.BOSSMAN_SCRATCH, `board-zero-${label}`);
      } finally {
        await page.close();
      }
    });

    it(`Dashboard at ${label}: 0 pulsing elements and plain idle strip`, async () => {
      const page = await open("#/", '[data-testid="standing-working"]', w, h);
      try {
        const r = await findPulsing(page);
        expect(r.pulsing).toEqual([]);
        expect(r.pulseDots).toBe(0);
        expect(r.standingWorkingClass).toContain("idle");
        expect(r.strip).toContain("Nobody working now");
        expect(r.strip).toContain("3 tasks in progress");
        expect(r.stripOverflow).toBeLessThanOrEqual(1);
        await shot(page, process.env.BOSSMAN_SCRATCH, `dashboard-zero-${label}`);
      } finally {
        await page.close();
      }
    });
  }
});
