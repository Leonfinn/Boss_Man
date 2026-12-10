import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// BOS-3905, from the BOS-3897 release walk: on the board's Kanban view, Chromium makes a sideways
// scroller focusable by itself, so Tab landed once on the aria-hidden `.sideways-bar` (the mouse and
// touch handle BOS-3685 added). A keyboard user got a stop where nothing is announced, and a screen
// reader heard nothing. The fix keeps the bar out of the Tab order (tabIndex -1) while leaving its
// mouse and touch behaviour alone. This mounts the real Board page in Chromium at the owner's wide
// screen and a phone and walks the whole tab order, asserting the bar is never the active element
// (and that it still mirrors the columns' scroll); it fails on current main, where the bar is a stop.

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
// A wide, full board: enough cards that the columns run off the right edge (so the bar shows) and
// below the fold (so the page scrolls), as on the owner's.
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

/**
 * What the Tab walk recorded: whether the bar ever took focus, how many distinct stops the whole page
 * has, and whether the walk got all the way round (so "never focused" means checked against every
 * stop, not just the first few).
 */
type Walk = { barFocused: boolean; stops: number; cycled: boolean; families: string[] };

/**
 * Tab from the page start through the WHOLE tab order, until it wraps back to where it began (or a
 * cap is reached), recording whether the bar ever took focus and how many stops there are.
 *
 * Why a whole cycle and not just 60 presses: the release walk that found this counted 60 Tab
 * presses on the owner's real board, where the bar was the 60th-odd stop. A test page with the app's
 * chrome (the side menu, the tabs) has more stops before the bar, so 60 presses would stop short of
 * it and pass whether or not the bug is there. Walking the full cycle finds the bar wherever it is
 * in the order, and the count is reported so the test can prove it looked at every stop.
 */
async function tabWalk(page: Page, cap: number): Promise<Walk> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  let barFocused = false;
  let cycled = false;
  const stops: string[] = [];
  const families = new Set<string>();
  let first = "";
  for (let i = 0; i < cap; i++) {
    await page.keyboard.press("Tab");
    const where = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return { key: "body", isBar: false, family: "" };
      // A stable name for the same control across the cycle: tag, class list, and a short label.
      const label = el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent?.trim().slice(0, 40) || "";
      // A coarse family ("ticket", "tab", "button", "link", "input"), enough to prove each kind is still reachable.
      const family = el.matches(".ticket") ? "ticket" : el.matches(".tabs *") || el.matches("[role=tab]") ? "tab" : el.matches("button") ? "button" : el.matches("a[href]") ? "link" : el.matches("input, select, textarea") ? "input" : el.matches("nav *") ? "nav" : "other";
      return { key: `${el.tagName.toLowerCase()}.${el.className}:${label}`, isBar: el.classList.contains("sideways-bar"), family };
    });
    if (where.isBar) barFocused = true;
    if (where.key === "body") continue;
    if (i === 0) first = where.key;
    else if (where.key === first) { cycled = true; break; }
    if (where.family) families.add(where.family);
    stops.push(where.key);
  }
  return { barFocused, stops: stops.length, cycled, families: [...families] };
}

const skip = !browser || !server;
// The owner's wide screen (Brave, 1667 px touch) and a phone.
const sizes: Array<[string, number, number, boolean]> = [["brave-1667-touch", 1667, 724, true], ["phone-390", 390, 800, true]];

describe.skipIf(skip)("BOS-3905: the board's sideways bar is never a Tab stop", () => {
  for (const [label, w, h, touch] of sizes) {
    it(`${label}: the whole tab order never lands on .sideways-bar, and the columns still scroll sideways`, async () => {
      const page = await open(w, h, touch);
      try {
        // The bar is on the page and shows, as it does when the columns run off the edge.
        const shown = await page.evaluate(() => {
          const bar = document.querySelector(".sideways-bar");
          return !!bar && !(bar as HTMLElement).hidden;
        });
        expect(shown, "the sideways bar is shown (the columns run off the edge)").toBe(true);

        const walk = await tabWalk(page, 200);
        expect(walk.barFocused, "Tab never lands on the sideways bar").toBe(false);
        expect(walk.stops, "the walk found real controls to Tab through").toBeGreaterThan(0);
        expect(walk.cycled, "the walk went all the way round the tab order, so every stop was checked").toBe(true);

        // No other Board control lost its place: the same walk still reaches the controls that were
        // in the Tab order before — the side links, buttons and the tabs — so taking the bar out left
        // the rest where they were. (Cards and lane headings are tabIndex -1 by design for the board's
        // arrow-key navigation and stay that way; the fix only touches the bar.)
        for (const family of ["link", "button", "tab"]) {
          expect(walk.families, `the walk still reaches ${family}s`).toContain(family);
        }

        // The bar keeps the mouse/touch behaviour BOS-3685 gave it: it still mirrors the columns.
        const scroll = await page.evaluate(async () => {
          const board = document.querySelector(".board-scroll") as HTMLElement;
          const bar = document.querySelector(".sideways-bar") as HTMLElement;
          bar.scrollLeft = 200;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return { boardLeft: board.scrollLeft, barLeft: bar.scrollLeft };
        });
        expect(scroll.barLeft, "the bar scrolls sideways").toBeGreaterThan(0);
        expect(scroll.boardLeft, "the board follows the bar").toBeCloseTo(scroll.barLeft, 0);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
