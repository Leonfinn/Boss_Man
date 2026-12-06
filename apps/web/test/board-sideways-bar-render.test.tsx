import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// BOS-3685: the owner could reach the board's right-hand columns only with the page scrolled right
// to the top. One reason: the board's own sideways scrollbar sits at its bottom edge, and a full
// board is taller than the window. The board now hides its own bar and shows `.sideways-bar`, which
// sticks to the bottom of the window while the board is on screen. This mounts the real page with the
// real src/styles.css in Chromium and measures that bar: in the window and full height when the page
// is scrolled down, as wide as the board, right under the columns at the page's end, and the board
// itself no taller for it (it must stay sideways-only, BOS-554). Dragging it is covered in
// board-wheel.test.ts. With BOSSMAN_SCRATCH set it saves the shots. Skipped where no browser or Vite is installed.

const browser = await launch({ scrollbars: true });
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const card = (id: string, state: string, n: number) => ({
  id, title: `Ticket ${n} with a title long enough to wrap onto two lines in a card`, number: n, systemState: state, outcome: null,
  assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: "b", risk: "low", size: 2, planFirst: false, plan: null,
  planApprovedAt: null, featureId: null, body: null, lastActivityAt: new Date().toISOString(), waitingOnOwner: false,
});
const states = ["backlog", "ready", "in_progress", "blocked", "watching", "review", "done"];
const board = {
  project: (API["/api/projects/p1/board"] as { project: unknown }).project,
  workingAgents: 0,
  withoutTicket: [],
  columns: states.map((s, i) => ({ id: `col${i}`, name: s, systemState: s, wipLimit: null, tickets: Array.from({ length: s === "in_progress" ? 18 : 2 }, (_, j) => card(`${s}${j}`, s, i * 100 + j)) })),
};

async function open(width: number, height: number, touch: boolean): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: touch ? 3 : 1, hasTouch: touch, isMobile: touch })) as Page;
  await stubApi(page, { ...API, "/api/projects/p1/board": board });
  await page.goto(`${server!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".board-scroll .ticket h3", { timeout: 15_000 });
  await page.waitForFunction(() => !(document.querySelector(".sideways-bar") as HTMLElement | null)?.hidden, undefined, { timeout: 15_000 });
  return page;
}

function measure(page: Page) {
  return page.evaluate(() => {
    const b = document.querySelector(".board-scroll") as HTMLElement;
    const bar = document.querySelector(".sideways-bar") as HTMLElement;
    const br = b.getBoundingClientRect();
    const r = bar.getBoundingClientRect();
    return {
      vh: window.innerHeight,
      bar: { top: r.top, bottom: r.bottom, height: r.height, left: r.left, width: r.width },
      board: { bottom: br.bottom, left: br.left, width: br.width, ownBar: b.offsetHeight - b.clientHeight, taller: b.scrollHeight - b.clientHeight },
      spacer: (bar.firstElementChild as HTMLElement).getBoundingClientRect().width,
      scrollWidth: b.scrollWidth,
    };
  });
}

const skip = !browser || !server;
// The owner's Safari desktop width, their foldable (devices tool), and a phone.
const sizes: Array<[string, number, number, boolean]> = [["safari-1550", 1550, 900, false], ["brave-1667-touch", 1667, 724, true], ["phone-380", 380, 800, true]];

describe.skipIf(skip)("the board's sideways scrollbar stays in reach (BOS-3685, real page)", () => {
  for (const [label, w, h, touch] of sizes) {
    it(`${label}: pinned to the window bottom when scrolled down, under the columns at the end`, async () => {
      const page = await open(w, h, touch);
      try {
        await page.evaluate(() => window.scrollTo(0, 300));
        const mid = await measure(page);
        expect(mid.board.ownBar, "the board's own scrollbar is hidden (one bar only)").toBe(0);
        expect(mid.board.taller, "the board stays sideways-only (BOS-554)").toBeLessThanOrEqual(1);
        expect(mid.board.bottom, "this board runs past the window bottom, as the owner's full board does").toBeGreaterThan(mid.vh);
        expect(mid.bar.bottom, "the bar sits on the window's bottom edge").toBeCloseTo(mid.vh, 0);
        expect(mid.bar.height, "the bar is tall enough to grab").toBeGreaterThanOrEqual(10);
        expect(mid.bar.left).toBeCloseTo(mid.board.left, 0);
        expect(mid.bar.width).toBeCloseTo(mid.board.width, 0);
        expect(mid.spacer, "the bar scrolls as far as the board").toBeCloseTo(mid.scrollWidth, 0);
        if (process.env.BOSSMAN_SCRATCH) {
          const dir = path.join(process.env.BOSSMAN_SCRATCH, "bos-3685-shots");
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: path.join(dir, `${label}-scrolled.png`) });
        }
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        const end = await measure(page);
        expect(end.bar.top - end.board.bottom, "at the page's end the bar sits right under the columns").toBeGreaterThanOrEqual(-0.5);
        expect(end.bar.top - end.board.bottom).toBeLessThanOrEqual(1);
      } finally {
        await page.close();
      }
    });
  }
});
