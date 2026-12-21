import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import { DeviceReport, tallestReading } from "@boss-man/shared";

// Real wheel over the REAL Kanban board (BOS-962, regression of BOS-554; BOS-1915 the third time).
// This mounts the actual Board page in a browser (Vite in-process, /api answered with fixtures) and
// turns the mouse wheel with real input events, asserting the page moves.
//
// Why the BOS-962 version missed BOS-1915: it only sent perfectly vertical wheel ticks (deltaX 0),
// from the top of the page, over three points of a small board. A real mouse or trackpad on a Mac
// adds a pixel or two of sideways movement. The browser hands such an event to the board (it can
// scroll sideways) and the board drops the vertical part; Safari then keeps the whole gesture on
// the board, so the page stops responding. A vertical-only tick never shows that. So this version:
//   - fills the board like the owner's (19+ cards in the busy lanes, the live-check, merging and
//     "Your review" lanes, the "waiting on you" and "other projects" banners at the top),
//   - points at every area (banners, filter row, lane headers, the long lane description, cards,
//     the gap between two cards, the empty part of a short lane, an empty lane's text, the cut-off
//     column at the right edge, the tabs),
//   - from the top and part-way down the page, with the board's sideways scroll at 0 and not at 0,
//   - sends both a vertical-only tick and a tick with a little sideways movement, and a whole
//     gesture of such ticks,
//   - and checks sideways input (a sideways swipe, shift+wheel) still scrolls the board.
//
// Skipped, not failed, where no browser or Vite is installed (the runner and CI have both).

type Page = Awaited<ReturnType<Browser["newPage"]>>;
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<any>;
  close: () => Promise<void>;
};

async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string; args?: string[]; ignoreDefaultArgs?: string[] }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  // Real scrollbars, as on the owner's screens: headless Chromium hides them by default, and the
  // BOS-3685 test drags the board's sideways scrollbar.
  const ignoreDefaultArgs = ["--hide-scrollbars"];
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath, args: ["--no-sandbox"], ignoreDefaultArgs } : { args: ["--no-sandbox"], ignoreDefaultArgs });
    } catch {
      // try the next one
    }
  }
  return null;
}

type Server = { resolvedUrls: { local: string[] }; listen: () => Promise<void>; close: () => Promise<void> };
async function startVite(): Promise<Server | null> {
  let vite: typeof import("vite");
  try {
    vite = await import("vite");
  } catch {
    return null;
  }
  try {
    const server = await vite.createServer({ configFile: new URL("../vite.config.ts", import.meta.url).pathname, server: { port: 0, host: "127.0.0.1" }, logLevel: "silent" });
    await server.listen();
    if (!server.resolvedUrls?.local[0]) return null;
    return { resolvedUrls: { local: server.resolvedUrls.local }, listen: async () => { await server.listen(); }, close: async () => { await server.close(); } };
  } catch {
    return null;
  }
}

// The owner's unfolding foldable, as the devices tool recorded it: 1667 CSS px wide, a 724 px tall
// viewport (the browser chrome of the installed app), pixel ratio 3, touch.
const foldable: DeviceReport = DeviceReport.parse({
  label: "Brave · 1667px · touch",
  browser: "Brave",
  fingerprint: "bos-962-foldable",
  readings: [
    { width: 1667, height: 1668, pixelRatio: 3, coarsePointer: true, displayMode: "standalone", units: { vh: 724, dvh: 724, svh: 724, lvh: 724, visual: 724 }, afterScroll: false },
  ],
});
// The owner's desktop with a mouse (BOS-1915 was reported there), as the devices tool recorded it:
// 1550 CSS px wide, a 1594 px visual viewport. Its pixel ratio is 2, but this runs at 1: Playwright's
// emulated ratio hands the page half the wheel amount (deltaY 30 for a 60 px tick) while the
// browser's own scroll moves the full 60, which a real Retina screen doesn't do, and which would
// make the page-scrolled-by-code case look short. The ratio plays no part in which element gets the wheel.
const desktop = { width: 1550, height: 1594, deviceScaleFactor: 1 };

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

// A board as full as the owner's on 19 Nov: 13 in Backlog, 1 in Ready, 19 in progress, 19 blocked
// plus 16 merged and waiting for a live check (their own lane, with its long description), an empty
// "In review" lane, 8 approved and merging, 2 waiting on the owner ("Your review" lane and the
// banner at the top), Done, and the "Working on other projects" banner.
const agent = { id: "a1", name: "Bungle - Web Developer", role: "engineer", status: "idle" };
const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", agents: [agent] };
const project = { id: "p1", companyId: "c1", name: "Development", repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null };
const ticket = (id: string, state: string, n: number, extra: Record<string, unknown> = {}) => ({ id, title: `Ticket number ${n} with a title long enough to wrap onto two lines in a card`, number: n, systemState: state, outcome: null, assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: "b", risk: "low", size: 2, planFirst: false, plan: null, planApprovedAt: null, featureId: null, body: null, lastActivityAt: new Date().toISOString(), waitingOnOwner: false, ...extra });
const counts = { backlog: 13, ready: 1, in_progress: 19, blocked: 19, watching: 0, review: 0, done: 20 } as const;
const columns = (Object.keys(counts) as Array<keyof typeof counts>).map((state, i) => {
  const tickets = Array.from({ length: counts[state] }, (_, j) => ticket(`t${i}-${j}`, state, i * 100 + j));
  if (state === "watching") for (let j = 0; j < 16; j++) tickets.push(ticket(`lc${j}`, state, 900 + j, { mergeCommit: "abc1234", goLiveNote: "Merged and live. Waiting for the agent to report the after-merge check. Nothing for you to do." }));
  if (state === "review") {
    for (let j = 0; j < 8; j++) tickets.push(ticket(`m${j}`, state, 800 + j, { reviewStage: "merging" }));
    tickets.push(ticket("w1", state, 700, { waitingOnOwner: true }), ticket("w2", state, 701, { waitingOnOwner: true }));
  }
  return { id: `col${i}`, name: state, systemState: state, wipLimit: null, tickets };
});
const otherProjects = [{ id: "r1", agent: "Brian - Release Manager", ticketId: "x1", ticketNumber: 1912, ticketTitle: "Website: set the analytics settings for the site publish, republish, then run the live visit and click check", projectId: "p2", projectName: "Boss Man Website", startedAt: new Date().toISOString() }];
const board = { project, workingAgents: 0, withoutTicket: [], otherProjects, columns };
const api: Record<string, unknown> = {
  "/api/setup": { needsSetup: false },
  "/api/me": { username: "owner" },
  "/api/companies": [company],
  "/api/decisions": [],
  "/api/decisions/advised": [],
  "/api/decisions/with-team": [],
  "/api/decisions/closed-notices": [],
  "/api/runs": [],
  "/api/notifications": { items: [], unread: 0 },
  "/api/maintenance": {},
  "/api/feedback/unprocessed": {},
  "/api/setup-progress": { dismissed: true },
  "/api/companies/c1/merge-queue": { waitingCount: 0, stuckCount: 0 },
  "/api/companies/c1/projects": [project],
  "/api/projects/p1/board": board,
  "/api/companies/c1/features": { features: [], criteria: [] },
  "/api/companies/c1/objectives": { objectives: [], keyResults: [] },
  "/api/companies/c1/review-policy": {},
  "/api/companies/c1/watchdog": { settings: { enabled: false }, lastSweepAt: null, trippedAt: null, trippedReason: null, openFlags: 0 },
  "/api/policy": {},
};

// The owner's BOS-3685 board: filtered down to one card, so every lane is short and the page has
// nothing to scroll up and down, while the columns still run off the right edge.
const shortBoard = {
  ...board,
  otherProjects: [],
  columns: columns.map((c) => ({ ...c, tickets: c.systemState === "in_progress" ? c.tickets.slice(0, 1) : [] })),
};

async function openBoard(opts: { width: number; height: number; deviceScaleFactor?: number; hasTouch?: boolean; short?: boolean }): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width: opts.width, height: opts.height }, deviceScaleFactor: opts.deviceScaleFactor, hasTouch: !!opts.hasTouch, isMobile: !!opts.hasTouch })) as Page;
  const answers: Record<string, unknown> = opts.short ? { ...api, "/api/projects/p1/board": shortBoard } : api;
  await page.route("**/api/**", (route: any) => {
    const path = new URL(route.request().url()).pathname;
    // An answer in flight when the test closes its page rejects with "has been closed": expected, not a failure (BOS-1708).
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answers[path] ?? {}) }).catch((e: unknown) => {
      if (!/closed/i.test(String((e as Error)?.message ?? e))) throw e;
    });
  });
  await page.goto(`${server!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "networkidle" });
  // The board paints once its data poll answers; wait for the last lane's cards, so every lane is there.
  if (!opts.short) await page.waitForSelector(".board-scroll #lane-live-check", { timeout: 15_000 });
  await page.waitForSelector(".board-scroll .ticket h3", { timeout: 15_000 });
  return page;
}

/** The pixel point of an element, clipped into the window. */
async function pointOf(page: Page, selector: string, fx = 0.5, fy = 0.5): Promise<{ x: number; y: number }> {
  return page.evaluate(([sel, fx, fy]: [string, number, number]) => {
    const r = (document.querySelector(sel) as HTMLElement).getBoundingClientRect();
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    return { x: Math.round(Math.min(vw - 4, Math.max(1, r.left + r.width * fx))), y: Math.round(Math.min(vh - 4, Math.max(1, r.top + r.height * fy))) };
  }, [selector, fx, fy]);
}

/**
 * Every area of the board the pointer can rest on, as a point in the window right now, or null
 * when that area is scrolled out of view. Run in the page.
 */
const AREAS = ["waiting-on-you banner", "other-projects banner", "filter row", "lane header", "live-check lane description", "card", "gap between cards", "below a short lane", "empty lane text", "cut-off column at the right edge", "tabs"] as const;
type Area = (typeof AREAS)[number];

async function areaPoint(page: Page, area: Area): Promise<{ x: number; y: number } | null> {
  return page.evaluate((area: string) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const r = (sel: string, i = 0) => (document.querySelectorAll(sel)[i] as HTMLElement | undefined)?.getBoundingClientRect() ?? null;
    const inside = (x: number, y: number) => (x >= 1 && x <= vw - 4 && y >= 1 && y <= vh - 4 ? { x: Math.round(x), y: Math.round(y) } : null);
    const mid = (b: DOMRect | null) => (b ? inside(Math.max(b.left, 0) + Math.min(b.width, vw - Math.max(b.left, 0)) / 2, Math.max(b.top, 0) + Math.min(b.height, vh - Math.max(b.top, 0)) / 2) : null);
    const lanes = Array.from(document.querySelectorAll(".board-scroll .lane")) as HTMLElement[];
    const visibleLane = lanes.find((l) => { const b = l.getBoundingClientRect(); return b.left >= 0 && b.right <= vw; });
    switch (area) {
      case "waiting-on-you banner": return mid(r("a.strip"));
      case "other-projects banner": return mid(r(".unticketed"));
      case "filter row": { const b = r(".board-bar"); return b ? inside(b.left + b.width * 0.7, b.top + b.height / 2) : null; }
      case "lane header": return visibleLane ? mid(visibleLane.querySelector(".lane-head")!.getBoundingClientRect()) : null;
      case "live-check lane description": { const l = document.getElementById("lane-live-check")?.closest(".lane"); return mid(l?.querySelector(".lane-hint")?.getBoundingClientRect() ?? null); }
      case "card": { const cards = Array.from(document.querySelectorAll(".board-scroll .ticket")) as HTMLElement[]; const c = cards.find((c) => mid(c.getBoundingClientRect()) && c.getBoundingClientRect().right <= vw); return c ? mid(c.getBoundingClientRect()) : null; }
      case "gap between cards": {
        for (const lane of lanes) {
          const cards = Array.from(lane.querySelectorAll(":scope > .ticket, :scope > * > .ticket")) as HTMLElement[];
          for (let i = 0; i + 1 < cards.length; i++) {
            const a = cards[i]!.getBoundingClientRect();
            const b = cards[i + 1]!.getBoundingClientRect();
            const p = a.right <= vw ? inside(a.left + a.width / 2, (a.bottom + b.top) / 2) : null;
            if (p && b.top - a.bottom >= 2) return p;
          }
        }
        return null;
      }
      case "below a short lane": {
        const ready = lanes.find((l) => l.querySelector("h2")?.textContent === "ready")?.getBoundingClientRect();
        return ready ? inside(ready.left + ready.width / 2, Math.max(ready.bottom + 60, 60)) : null;
      }
      case "empty lane text": { const e = Array.from(document.querySelectorAll(".board-scroll .lane-empty")).map((e) => e.getBoundingClientRect()).find((b) => b.right <= vw); return mid(e ?? null); }
      case "cut-off column at the right edge": {
        // The board's own right edge cuts the column (the board stops short of the window edge).
        const edge = Math.min(vw, (document.querySelector(".board-scroll") as HTMLElement).getBoundingClientRect().right);
        // The last few pixels before that edge: the cut-off column's sliver (or, at a width where a
        // gap falls there, the gap beside it), whichever the layout puts under the pointer.
        const top = lanes[0]!.getBoundingClientRect().top;
        return inside(edge - 4, Math.max(top + 120, 120));
      }
      case "tabs": return mid(r(".tabs"));
      default: return null;
    }
  }, area);
}

type ScrollState = { y: number; left: number };
async function setScroll(page: Page, s: ScrollState): Promise<void> {
  await page.evaluate(([y, left]: [number, number]) => {
    window.scrollTo(0, y);
    (document.querySelector(".board-scroll") as HTMLElement).scrollLeft = left;
  }, [s.y, s.left]);
}
const read = (page: Page): Promise<ScrollState> => page.evaluate(() => ({ y: window.scrollY, left: (document.querySelector(".board-scroll") as HTMLElement).scrollLeft }));

// One browser debug session per page, opened on the first wheel and dropped with the page: opening
// one per wheel (about 80 in the first test) was the slowest part on a busy GitHub runner (BOS-1949).
const sessions = new WeakMap<object, Promise<any>>();
function cdpFor(page: Page): Promise<any> {
  let s = sessions.get(page);
  if (!s) {
    s = page.context().newCDPSession(page) as Promise<any>;
    sessions.set(page, s);
  }
  return s;
}

// Each walk sends ~20 real wheel turns, each waiting for the scroll to settle (3 quiet reads);
// on a runner several times slower than ours that can pass the 30 s default. Each wait inside has its
// own 10 s deadline, so this limit only bounds the whole walk: a hung wheel still fails.
const WALK_TIMEOUT_MS = 150_000;

// Wheel event times (CDP `timestamp`, seconds): one tick per frame inside a gesture, and a rest
// longer than wheel-to-page.ts's GESTURE_GAP_MS (250 ms) between gestures.
const TICK_S = 0.016;
const REST_S = 0.3;
const lastStamp = new WeakMap<object, number>();
/**
 * Fallback only (BOS-4196): how long the page's scroll position must hold still, in real time, before
 * a wheel's move counts as finished when the browser has no `scrollend` event. The browser's own
 * `scrollend` is the proof a compositor-driven smooth scroll has ended; a held-still window can be
 * fooled by a starved main thread that pauses the animation for longer than the window.
 */
const SETTLE_MS = 400;
/**
 * The fallback quiet window lasts this much longer than SETTLE_MS, so a scroll the starved runner only
 * paused for a while is not mistaken for a finished one (BOS-3863). It is one continuous quiet window
 * read inside the browser, not a fixed sleep after it: any movement restarts the window.
 */
const CONFIRM_MS = 200;

/** Until a gesture spanning `span` seconds and ending now would open REST_S after the page's last tick (usually already so: settling takes longer). */
async function waitUntilRested(page: Page, span: number): Promise<void> {
  const last = lastStamp.get(page);
  if (last === undefined) return;
  while (Date.now() / 1000 - span < last + REST_S) await new Promise((r) => setTimeout(r, 20));
}

/**
 * Start watching for the end of the scroll a wheel is about to cause. Returns true when the browser
 * has the `scrollend` event (Chromium 114+), the browser's own proof that a scroll sequence has
 * finished. Under a starved main thread (the gate at load 23 to 33, BOS-4196) a smooth scroll can
 * pause for longer than any wall-clock quiet window, so a polled "held still" position was read part
 * way (338 px against 359, 7 Dec). Installed before the ticks are sent, so a scroll that finishes
 * quickly on a fast machine cannot end before the watcher exists.
 */
async function watchScrollEnd(page: Page, before: ScrollState): Promise<boolean> {
  return page.evaluate(([y0, l0]: [number, number]) => {
    const w = window as unknown as {
      __scrollEnd?: { pageMoved: boolean; boardMoved: boolean; pageEnded: boolean; boardEnded: boolean };
      __scrollEndOff?: () => void;
    };
    const board = document.querySelector(".board-scroll") as HTMLElement;
    const state = { pageMoved: false, boardMoved: false, pageEnded: false, boardEnded: false };
    w.__scrollEnd = state;
    // Track the last position seen so a scroller that moves again clears its "ended" flag: the
    // multi-tick gestures (the 6-tick vertical walk, the 4-tick wobble swipes) send their ticks one
    // by one, and under CPU load an early tick's scroll can finish and fire `scrollend` before later
    // ticks have arrived. Without this the next tick's scroll found `pageEnded`/`boardEnded` still
    // true and settle() read mid-scroll, the "338 against 359" failure this ticket fixes (BOS-4196,
    // review must-fix 1).
    let lastY = y0;
    let lastLeft = l0;
    // Watch the page and the board separately: one gesture can move both (the helper scrolls the page
    // for a vertical tick while the board takes a sideways one), and waiting for the first scrollend
    // alone left the other still animating for the next gesture to read (BOS-4196).
    const onScroll = () => {
      if (window.scrollY !== lastY) {
        lastY = window.scrollY;
        state.pageMoved = true;
        state.pageEnded = false; // moved again: the earlier scrollend no longer says this scroll is done
      }
      if (board.scrollLeft !== lastLeft) {
        lastLeft = board.scrollLeft;
        state.boardMoved = true;
        state.boardEnded = false;
      }
    };
    // Only a scroller that actually moved may end this wheel: a `scrollend` left over from the setup
    // scroll (setScroll) or the previous wheel must not settle this one.
    const onPageEnd = () => { if (state.pageMoved) state.pageEnded = true; };
    const onBoardEnd = () => { if (state.boardMoved) state.boardEnded = true; };
    window.addEventListener("scrollend", onPageEnd, { passive: true });
    document.addEventListener("scrollend", onPageEnd, { passive: true });
    board.addEventListener("scrollend", onBoardEnd, { passive: true });
    window.addEventListener("scroll", onScroll, { passive: true });
    board.addEventListener("scroll", onScroll, { passive: true });
    w.__scrollEndOff = () => {
      window.removeEventListener("scrollend", onPageEnd);
      document.removeEventListener("scrollend", onPageEnd);
      board.removeEventListener("scrollend", onBoardEnd);
      window.removeEventListener("scroll", onScroll);
      board.removeEventListener("scroll", onScroll);
    };
    return "onscrollend" in window;
  }, [before.y, before.left]);
}

/**
 * Wait until the wheel's scroll has finished. Prefers the browser's `scrollend` event and falls back
 * to the held-still quiet window (BOS-3828, BOS-3863) when the browser has no `scrollend` or a starved
 * thread never delivers one. The page and the board must each have finished if either moved. A wheel
 * that moved nothing never fires scrollend, so it ends when the waits run out with moved 0, as
 * before. The timeouts only bound a hung wheel.
 */
async function settle(page: Page, before: ScrollState, scrollEndSupported: boolean): Promise<void> {
  // Each path gets its own slice: `scrollend` alone would spend the whole budget, leaving the
  // fallback barely above the quiet window (review note on BOS-4196). Both together stay bounded.
  const scrollEndWaitMs = 12_000;
  const fallbackWaitMs = 12_000;
  if (scrollEndSupported) {
    const ended = await page
      .waitForFunction(
        () => {
          const s = (window as unknown as { __scrollEnd?: { pageMoved: boolean; boardMoved: boolean; pageEnded: boolean; boardEnded: boolean } }).__scrollEnd;
          if (!s || !(s.pageMoved || s.boardMoved)) return false;
          return (!s.pageMoved || s.pageEnded) && (!s.boardMoved || s.boardEnded);
        },
        undefined,
        { timeout: scrollEndWaitMs, polling: 50 },
      )
      .then(() => true)
      .catch(() => false);
    await page.evaluate(() => (window as unknown as { __scrollEndOff?: () => void }).__scrollEndOff?.()).catch(() => undefined);
    if (ended) return;
  }
  // Fallback: the position must hold still for the whole quiet window, with any movement restarting it.
  // Clear a held-still mark left by the previous gesture so one ending at these same coordinates
  // cannot satisfy the window on its first poll (review must-fix 1, BOS-4196).
  await page.evaluate(() => { delete (window as unknown as { __wheelHeld?: unknown }).__wheelHeld; }).catch(() => undefined);
  const quietFor = SETTLE_MS + CONFIRM_MS;
  await page.waitForFunction(
    ([y0, l0, settleMs]: [number, number, number]) => {
      const w = window as unknown as { __wheelHeld?: { at: string; since: number } };
      const now = `${window.scrollY},${(document.querySelector(".board-scroll") as HTMLElement).scrollLeft}`;
      if (now === `${y0},${l0}`) return false;
      const t = performance.now();
      if (!w.__wheelHeld || w.__wheelHeld.at !== now) { w.__wheelHeld = { at: now, since: t }; return false; }
      return t - w.__wheelHeld.since >= settleMs;
    },
    [before.y, before.left, quietFor],
    { timeout: fallbackWaitMs, polling: 50 },
  ).then(() => undefined).catch(() => undefined); // ran out of time: read what we have (a hung wheel fails the assertion below)
}

/**
 * Real wheel events at one point (one per entry in `ticks`, sent back to back like one gesture),
 * then wait for the page or the board to move and for that move to finish. A timeout is not an
 * error here: the caller's assertion reports a wheel that did nothing.
 */
async function wheel(page: Page, x: number, y: number, ticks: Array<{ dx: number; dy: number }>, modifiers = 0): Promise<{ moved: ScrollState; under: string }> {
  const cdp = await cdpFor(page);
  const before = await read(page);
  const under = await page.evaluate(([x, y]: [number, number]) => {
    const e = document.elementFromPoint(x, y);
    return e ? `${e.tagName}.${String((e as HTMLElement).className)}` : "nothing";
  }, [x, y]);
  // Each tick carries its own event time: 16 ms apart inside a gesture (a real trackpad's pace), and
  // a gesture starts at least REST_S after the last tick of the one before (the hand rested, past
  // the helper's 250 ms GESTURE_GAP_MS). Without it the event time was when the tick reached the
  // browser: one round trip per tick, which on a busy GitHub runner passed 250 ms mid-swipe, so the
  // helper saw the wobble as a new vertical gesture and the test failed (BOS-3685, 6 Dec). The
  // stamps make the gesture timing the same on every machine. They end at "now" and run backwards,
  // never ahead of the clock (a stamp in the future sometimes hung the wheel here).
  const span = (ticks.length - 1) * TICK_S;
  const send = async (): Promise<ScrollState> => {
    await waitUntilRested(page, span);
    const scrollEndSupported = await watchScrollEnd(page, before);
    let stamp = Date.now() / 1000 - span;
    for (const t of ticks) {
      // A tick the browser never acknowledges fails here, by name, instead of as the walk's timeout.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: t.dx, deltaY: t.dy, modifiers, pointerType: "mouse", timestamp: stamp }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`wheel tick ${JSON.stringify(t)} at ${x},${y} not acknowledged by the browser in 20 s`)), 20_000); }),
      ]).finally(() => clearTimeout(timer));
      lastStamp.set(page, stamp);
      stamp += TICK_S;
    }
    // Wait for the move to finish. The old quiet window (BOS-3828's SETTLE_MS, made continuous by
    // BOS-3863's CONFIRM_MS) could still say "still" while a starved main thread had only paused the
    // smooth scroll (338 px against 359, 7 Dec, BOS-4196). So wait on the browser's `scrollend`
    // event, with that quiet window kept only as the fallback.
    await settle(page, before, scrollEndSupported);
    const after = await read(page);
    return { y: after.y - before.y, left: after.left - before.left };
  };
  let moved = await send();
  // A starved browser can drop a wheel event entirely: nothing moves, and no wait can recover a
  // delivery that never happened. Swipe once more, as a hand would, so the test measures the
  // product's response rather than the browser's event delivery under load (BOS-4196). A real
  // regression (a board that swallows the wheel) moves nothing on either try.
  if (moved.y === 0 && moved.left === 0) moved = await send();
  return { moved, under };
}

/**
 * The board must be sideways-only: it may be wider than its frame, but never taller. A
 * sideways-only box that is even one pixel taller than its frame becomes a vertical scroll
 * container and swallows the wheel (BOS-554), so assert the cause, not just the symptom.
 */
async function expectSidewaysOnly(page: Page, selector: string): Promise<void> {
  const m = await page.evaluate((sel: string) => {
    const el = document.querySelector(sel) as HTMLElement;
    return { sh: el.scrollHeight, ch: el.clientHeight, oy: getComputedStyle(el).overflowY };
  }, selector);
  expect(m.sh, `${selector} must not be taller than its frame`).toBeLessThanOrEqual(m.ch + 1);
  expect(m.oy, `${selector} must set overflow-y: hidden`).toBe("hidden");
}

describe.skipIf(!browser || !server)("the mouse wheel over the real Kanban board scrolls the page (BOS-962, BOS-1915)", () => {
  // One test per starting position (BOS-1949): the whole walk in one test was ~80 wheel turns and went over the limit on a slow runner.
  it.each([
    { label: "top of the page, board at its left edge", y: 0, at: 0 },
    { label: "top of the page, board half way across", y: 0, at: 0.5 },
    { label: "400 px down, board at its left edge", y: 400, at: 0 },
    { label: "400 px down, board at its right end", y: 400, at: 1 },
  ])("at the owner's desktop, $label: every area, plain and slightly sideways wheels", async ({ y, at }) => {
    const page = await openBoard(desktop);
    try {
      await expectSidewaysOnly(page, ".board-scroll");
      const maxLeft = await page.evaluate(() => { const b = document.querySelector(".board-scroll") as HTMLElement; return b.scrollWidth - b.clientWidth; });
      expect(maxLeft, "the full board must be wider than the window, as the owner's is").toBeGreaterThan(100);
      const failures: string[] = [];
      for (const start of [{ y, left: Math.round(maxLeft * at) }]) {
        for (const area of AREAS) {
          // At the top of the page every area must be on screen, so none is skipped by accident.
          await setScroll(page, start);
          const p = await areaPoint(page, area);
          if (!p) {
            // BOS-2337: "Your review" now leads the board, so the empty review lanes sit right of the first screen at left 0.
            if (start.y === 0 && !(area === "cut-off column at the right edge" && start.left > 0) && !(area === "empty lane text" && start.left === 0)) failures.push(`${area} not found on screen at ${JSON.stringify(start)}`);
            continue;
          }
          for (const ticks of [[{ dx: 0, dy: 100 }], [{ dx: 2, dy: 100 }]]) {
            await setScroll(page, start);
            const r = await wheel(page, p.x, p.y, ticks);
            const what = `${area} at ${JSON.stringify(start)}, wheel ${JSON.stringify(ticks[0])} over ${r.under}`;
            if (r.moved.y <= 0) failures.push(`${what}: the page did not move`);
            if (r.moved.left !== 0) failures.push(`${what}: the board moved sideways by ${r.moved.left}`);
          }
        }
      }
      expect(failures, failures.join("\n")).toEqual([]);
    } finally {
      await page.close();
    }
  }, WALK_TIMEOUT_MS);

  it("a whole gesture with a little sideways movement keeps scrolling the page (the Magic Mouse and trackpad case)", async () => {
    const page = await openBoard(desktop);
    try {
      for (const area of ["card", "gap between cards", "below a short lane"] as const) {
        await setScroll(page, { y: 0, left: 0 });
        const p = (await areaPoint(page, area))!;
        // The baseline: the same six ticks straight down, which the browser hands to the page. (The
        // pixel ratio scales the delivered amount, so compare with this, not with 6 x 60.)
        const straight = await wheel(page, p.x, p.y, Array.from({ length: 6 }, () => ({ dx: 0, dy: 60 })));
        expect(straight.moved.y, `straight-down gesture over ${area} (${straight.under}) should scroll the page`).toBeGreaterThan(0);
        await setScroll(page, { y: 0, left: 0 });
        const r = await wheel(page, p.x, p.y, Array.from({ length: 6 }, (_, i) => ({ dx: i % 2 ? 0 : 1, dy: 60 })));
        // Every tick must reach the page, not just the purely vertical ones: before BOS-1915 the
        // ones with a sideways pixel went to the board and the page moved half as far (about 180 of
        // 360). So the regression is a HALF-distance page, not a pixel-short one. Compare against the
        // straight gesture, but allow one tick's worth of slack: on a starved runner the browser can
        // coalesce or drop one of six back-to-back wheel events before the page sees it, which left
        // the gesture 21 px short (338 against 359, 6 Dec, BOS-3863). One lost tick is still far
        // above the half that the bug caused, so the guard holds; it just no longer flakes. (waiting
        // for both scrolls to settle is handled in wheel()).
        const oneTick = Math.max(60, Math.round(straight.moved.y / 6));
        expect(r.moved.y, `gesture over ${area} (${r.under}) should scroll the page nearly as far as a straight-down one, not half`).toBeGreaterThanOrEqual(Math.min(straight.moved.y, 6 * oneTick) - oneTick);
        expect(r.moved.left, `gesture over ${area} must not move the board sideways`).toBe(0);
      }
    } finally {
      await page.close();
    }
  });

  it("at the owner's foldable: over the middle of the board, the page moves", async () => {
    const t = tallestReading(foldable);
    const page = await openBoard({ width: t.width, height: t.units.visual, hasTouch: t.coarsePointer });
    try {
      await expectSidewaysOnly(page, ".board-scroll");
      const p = await pointOf(page, ".board-scroll .ticket", 0.5, 0.5);
      for (const ticks of [[{ dx: 0, dy: 400 }], [{ dx: 3, dy: 400 }]]) {
        await setScroll(page, { y: 0, left: 0 });
        const r = await wheel(page, p.x, p.y, ticks);
        expect(r.moved.y, `wheel ${JSON.stringify(ticks[0])} over ${r.under} should scroll the page`).toBeGreaterThan(0);
      }
    } finally {
      await page.close();
    }
  });

  // One test per board and per page position (BOS-3828): one test for both positions was ~50 wheel
  // turns, 20 s here but over the 150 s limit on a busy GitHub runner (the 6 Dec main run timed out;
  // on one CPU shared with 9 busy loops it takes 83 s). Half the turns each keeps the same
  // coverage and the same limit.
  it.each(
    [
      { label: "full board, owner's desktop", size: desktop, short: false },
      { label: "full board, owner's foldable", size: { width: 1667, height: 724 }, short: false },
      // The owner's desktop width in a Safari window shorter than the page (the BOS-3685 screenshot's
      // window was 1145 px; shorter still here so even the one-card board can be scrolled down).
      { label: "short filtered board, owner's desktop", size: { width: desktop.width, height: 600 }, short: true },
      { label: "short filtered board, owner's foldable", size: { width: 1667, height: 600 }, short: true },
    ].flatMap((b) => [
      { ...b, where: "at the top", down: false },
      { ...b, where: "scrolled down", down: true },
    ]),
  )("sideways still works ($label), $where: swipes, shift+wheel and the scrollbar reach the columns past the edge, and the page stays put", async ({ size, short, down }) => {
    // Why the BOS-1915 version missed BOS-3685 ("I need to be right at the top"):
    //  - it only tried sideways input with the page at the top, over one card of a full board;
    //  - it sent each swipe as one big clean tick. A real swipe wobbles: it opens with, or passes
    //    through, a tiny tick that leans vertical (a couple of pixels each way). The listener took
    //    that tick (preventDefault) and scrolled the page a little mid-swipe, and Safari ties the
    //    rest of the gesture to how its events were handled. Chromium still moves the board
    //    afterwards, so the board's movement alone can't show it: the test also records, after the
    //    board's listener, whether any tick of a sideways gesture was taken from the browser. None
    //    may be. The opening tick is a sideways one carrying a tiny vertical wobble (dx 2, dy 1):
    //    a tick whose up-and-down is the larger part (dx 1, dy 2) is claimed by Chromium's own
    //    gesture targeting for the page before the helper sees it, which points at the browser, not
    //    at this code, and flaked under load (BOS-4196). The threshold itself (a tick up to twice as
    //    vertical as sideways stays with the board) is pinned load-free by wheel-to-page.test.ts;
    //  - it never tried the scrollbar, which sat at the bottom of a board taller than the window,
    //    out of reach once the page was scrolled down.
    const page = await openBoard({ ...size, short });
    try {
      await page.evaluate(() => {
        const w = window as unknown as { __taken: number };
        w.__taken = 0;
        window.addEventListener("wheel", (e) => { if (e.defaultPrevented) w.__taken++; }, { passive: true });
      });
      const failures: string[] = [];
      const m = await page.evaluate(() => { const b = document.querySelector(".board-scroll") as HTMLElement; return { maxLeft: b.scrollWidth - b.clientWidth, maxY: document.documentElement.scrollHeight - window.innerHeight }; });
      expect(m.maxLeft, "the columns must run off the right edge, as the owner's do").toBeGreaterThan(100);
      expect(m.maxY, "the page must be scrollable, so 'scrolled down' is a real position").toBeGreaterThan(40);
      for (const y of [down ? Math.min(400, Math.round(m.maxY / 2)) : 0]) {
        for (const area of ["card", "lane header", "empty lane text", "below a short lane"] as const) {
          await setScroll(page, { y, left: 0 });
          const p = await areaPoint(page, area);
          if (!p) continue;
          // The point must land on the board itself: on a short filtered board a lane header can sit
          // under the sticky tab strip, where the wheel is the page's, not the board's, and the
          // "board did not scroll sideways" failure below would be about the pointer, not the product
          // (BOS-4196). Skip it then, as for an area that is off screen.
          const overBoard = await page.evaluate(([x, y]: [number, number]) => !!document.elementFromPoint(x, y)?.closest(".board-scroll"), [p.x, p.y]);
          if (!overBoard) continue;
          for (const [label, ticks, modifiers] of [
            ["a sideways trackpad swipe", [{ dx: 300, dy: 0 }], 0],
            ["a mostly sideways swipe", [{ dx: 300, dy: 20 }], 0],
            ["shift+wheel", [{ dx: 0, dy: 300 }], 8],
            ["a swipe opening with a slightly downward tick", [{ dx: 2, dy: 1 }, { dx: 30, dy: 1 }, { dx: 60, dy: 0 }, { dx: 60, dy: 0 }], 0],
            ["a swipe opening with a slightly upward tick", [{ dx: 2, dy: -1 }, { dx: 30, dy: -1 }, { dx: 60, dy: 0 }, { dx: 60, dy: 0 }], 0],
            ["a swipe that wobbles vertical half way", [{ dx: 30, dy: 1 }, { dx: 2, dy: 6 }, { dx: 1, dy: 8 }, { dx: 60, dy: 0 }], 0],
          ] as const) {
            await setScroll(page, { y, left: 0 });
            await page.evaluate(() => { (window as unknown as { __taken: number }).__taken = 0; });
            // The hand rests between gestures (wheel() stamps this one REST_S after the last), so
            // the helper's sideways-gesture latch from the last one can't hide a tick this one's
            // opening would have taken.
            const r = await wheel(page, p.x, p.y, [...ticks], modifiers);
            const taken = await page.evaluate(() => (window as unknown as { __taken: number }).__taken);
            const what = `page at ${y}: ${label} over ${area} (${r.under})`;
            if (r.moved.left <= 0) failures.push(`${what}: the board did not scroll sideways`);
            // A pixel or two of vertical wobble on the opening tick is the browser's own rounding,
            // not the page jump this guards (that moved the page tens or hundreds of pixels, BOS-3685).
            if (Math.abs(r.moved.y) > 4) failures.push(`${what}: the page moved by ${r.moved.y}`);
            if (taken) failures.push(`${what}: ${taken} tick(s) taken from the browser (preventDefault), which stops the gesture in Safari`);
          }
        }
        // The sideways scrollbar: in the window at this scroll position, and dragging it moves the
        // columns. A starved browser can miss the drag entirely, so try it once more (BOS-4196).
        let before: ScrollState = { y: 0, left: 0 };
        let after: ScrollState = { y: 0, left: 0 };
        let dragged = false;
        let barProblem = false; // already reported (no bar, out of reach), so no duplicate "did not move"
        for (let attempt = 0; attempt < 2 && !dragged; attempt++) {
          await setScroll(page, { y, left: 0 });
          const bar = await page.evaluate(() => {
            const el = document.querySelector(".sideways-bar") as HTMLElement | null;
            if (!el || el.hidden) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, bottom: r.bottom, height: r.height, vh: window.innerHeight };
          });
          if (!bar) { if (attempt === 0) { failures.push(`page at ${y}: no sideways scrollbar shown`); barProblem = true; } break; }
          if (bar.top < 0 || bar.bottom > bar.vh + 0.5 || bar.height < 8) { if (attempt === 0) { failures.push(`page at ${y}: the sideways scrollbar is out of reach (${JSON.stringify(bar)})`); barProblem = true; } break; }
          before = await read(page);
          await page.mouse.move(bar.left + 60, bar.top + bar.height / 2);
          await page.mouse.down();
          await page.mouse.move(bar.left + 460, bar.top + bar.height / 2, { steps: 8 });
          await page.mouse.up();
          await page.waitForFunction((l0: number) => (document.querySelector(".board-scroll") as HTMLElement).scrollLeft !== l0, before.left, { timeout: 10_000, polling: 50 }).catch(() => undefined);
          after = await read(page);
          dragged = after.left - before.left > 0;
        }
        if (!dragged && !barProblem) failures.push(`page at ${y}: dragging the sideways scrollbar did not move the columns`);
        if (after.y !== before.y) failures.push(`page at ${y}: dragging the sideways scrollbar moved the page by ${after.y - before.y}`);
      }
      expect(failures, failures.join("\n")).toEqual([]);
    } finally {
      await page.close();
    }
  }, WALK_TIMEOUT_MS);

  it("an empty board shows no sideways scrollbar when nothing runs off the edge, and vertical wheel still scrolls the page", async () => {
    // Usability criterion: full, short and empty boards. An empty board at a width that fits every column has nothing to scroll sideways.
    const empty = { ...board, otherProjects: [], columns: columns.map((c) => ({ ...c, tickets: [] })) };
    const page = (await browser!.newPage({ viewport: { width: 3200, height: 600 } })) as Page;
    try {
      await page.route("**/api/**", (route: any) => {
        const path = new URL(route.request().url()).pathname;
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(path === "/api/projects/p1/board" ? empty : api[path] ?? {}) }).catch((e: unknown) => {
          if (!/closed/i.test(String((e as Error)?.message ?? e))) throw e;
        });
      });
      await page.goto(`${server!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "networkidle" });
      await page.waitForSelector(".board-scroll .lane-empty", { timeout: 15_000 });
      const s = await page.evaluate(() => { const b = document.querySelector(".board-scroll") as HTMLElement; return { over: b.scrollWidth - b.clientWidth, barHidden: (document.querySelector(".sideways-bar") as HTMLElement).hidden }; });
      expect(s.over, "every column fits at 3200 px").toBeLessThanOrEqual(1);
      expect(s.barHidden, "no scrollbar for nothing to scroll").toBe(true);
    } finally {
      await page.close();
    }
  });

  it("the tabs' one-pixel-taller strip does not eat the wheel either", async () => {
    const page = await openBoard({ width: 1440, height: 900 });
    try {
      // The tabs are 1px taller than their frame (3px border, -1px margin): without
      // `overflow-y: hidden` the wheel over them scrolls a pixel and stops (BOS-554).
      const strip = await page.evaluate(() => {
        const t = document.querySelector(".tabs") as HTMLElement;
        return { sh: t.scrollHeight, ch: t.clientHeight, oy: getComputedStyle(t).overflowY };
      });
      expect(strip.sh).toBeGreaterThan(strip.ch);
      expect(strip.oy).toBe("hidden");
      const p = await pointOf(page, ".tabs", 0.5, 0.5);
      await setScroll(page, { y: 0, left: 0 });
      const r = await wheel(page, p.x, p.y, [{ dx: 0, dy: 400 }]);
      expect(r.moved.y, `wheel over ${r.under} should scroll the page`).toBeGreaterThan(0);
    } finally {
      await page.close();
    }
  });
});
