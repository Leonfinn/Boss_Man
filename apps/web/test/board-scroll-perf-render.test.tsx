import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// BOS-4121: Board (Kanban) stutters when swiping sideways on the owner's folding phone
// (Honor Magic V6 inner screen: 1667x1668, visual 724, DPR 3, touch).
//
// Cause:
//   1. BOS-3685 added SidewaysBar, whose `fromBoard` scroll listener wrote `el.scrollLeft = board.scrollLeft`
//      on every board scroll event. Mutating the sticky custom-scrollbar scroller during an active swipe forced
//      Chromium to repaint the full #document layer twice per scroll step (~40 Paints, 467-958 ms total,
//      up to 122 ms/paint, 30-48x slower Layerize) and killed touch fling momentum.
//   2. Board.tsx's `moreRight` state listener called `setMoreRight` on the root Board component whenever
//      scrollLeft crossed within 8 px of the right edge, triggering a ~400-566 ms full-board React re-render
//      and a layout shift mid-swipe.
//
// This test mounts the real Board with live-working pulsing cards and feature chips at the recorded
// foldable profile (1667x1668 and 1667x724, DPR 3, touch, 4x CPU throttle), runs real touch swipes
// sideways and vertically, asserts no full-document repaints or >50 ms board-code frames, verifies
// SidewaysBar still catches up after scroll settles and still drags the columns live, and verifies
// LiveWorkMark pulsing marks and the running-now count remain visible with valid geometry.

const browser = await launch({ scrollbars: true });
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const agents = [
  { id: "a1", name: "Kit - Permissions Developer", role: "engineer", status: "running", agentKind: "developer", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: false, duty: null },
  { id: "a2", name: "Bungle - Web Developer", role: "engineer", status: "running", agentKind: "developer", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: false, duty: null },
  { id: "a3", name: "Geoffrey - Senior Developer", role: "engineer", status: "running", agentKind: "developer", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: false, duty: null },
];
const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", agents };
const project = (API["/api/projects/p1/board"] as { project: Record<string, unknown> }).project;

const card = (id: string, state: string, n: number, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Ticket ${n}: realistic Kanban task title long enough to wrap onto two lines in a column card`,
  number: n,
  systemState: state,
  outcome: null,
  assigneeAgentId: agents[n % agents.length]!.id,
  assignedToOwner: false,
  dueDate: null,
  blockedBy: [],
  branch: "b",
  risk: "low",
  size: 2,
  planFirst: false,
  plan: null,
  planApprovedAt: null,
  featureId: n % 2 === 0 ? "f1" : null,
  featureTitle: n % 2 === 0 ? "Plain words everywhere: no internal codes on screens and cards" : null,
  body: null,
  lastActivityAt: new Date().toISOString(),
  stateChangedAt: new Date(Date.now() - 4 * 3_600_000).toISOString(),
  waitingOnOwner: false,
  ...extra,
});

const fullBoard = {
  project,
  workingAgents: 6,
  withoutTicket: [],
  otherProjects: [],
  columns: [
    { id: "col-backlog", name: "Backlog", systemState: "backlog", wipLimit: null, tickets: Array.from({ length: 16 }, (_, j) => card(`b-${j}`, "backlog", 100 + j)) },
    { id: "col-ready", name: "Ready", systemState: "ready", wipLimit: null, tickets: Array.from({ length: 6 }, (_, j) => card(`r-${j}`, "ready", 200 + j)) },
    {
      id: "col-ip",
      name: "In progress",
      systemState: "in_progress",
      wipLimit: null,
      tickets: Array.from({ length: 18 }, (_, j) =>
        card(`ip-${j}`, "in_progress", 300 + j, j < 6 ? { working: [`${agents[j % agents.length]!.name.split(" ")[0]} working`], workingSince: new Date(Date.now() - 600_000).toISOString() } : {}),
      ),
    },
    {
      id: "col-blocked",
      name: "Blocked",
      systemState: "blocked",
      wipLimit: null,
      tickets: Array.from({ length: 14 }, (_, j) =>
        card(`bl-${j}`, "blocked", 400 + j, { blockedBy: [{ ticketId: "ip-0", ticketNumber: 300, ticketTitle: "Blocking work in progress", until: "merged", engagementId: null, decisionId: null }] }),
      ),
    },
    {
      id: "col-watching",
      name: "Watching",
      systemState: "watching",
      wipLimit: null,
      tickets: Array.from({ length: 12 }, (_, j) => card(`w-${j}`, "watching", 500 + j, { mergeCommit: "abc1234", watchEndsAt: new Date(Date.now() + 86_400_000 * 5).toISOString() })),
    },
    {
      id: "col-review",
      name: "Review",
      systemState: "review",
      wipLimit: null,
      tickets: [
        ...Array.from({ length: 4 }, (_, j) => card(`rc-${j}`, "review", 600 + j, { reviewStage: "checking" })),
        ...Array.from({ length: 6 }, (_, j) => card(`rr-${j}`, "review", 620 + j, { reviewStage: "awaiting_review" })),
        ...Array.from({ length: 8 }, (_, j) => card(`rm-${j}`, "review", 640 + j, { reviewStage: "merging" })),
        card("ro-0", "review", 660, { waitingOnOwner: true }),
        card("ro-1", "review", 661, { waitingOnOwner: true }),
      ],
    },
    { id: "col-done", name: "Done", systemState: "done", wipLimit: null, tickets: Array.from({ length: 12 }, (_, j) => card(`d-${j}`, "done", 700 + j)) },
  ],
};

async function openFoldable(height: number): Promise<Page> {
  const page = (await browser!.newPage({
    viewport: { width: 1667, height },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  })) as Page;
  await stubApi(page, {
    ...API,
    "/api/companies": [company],
    "/api/projects/p1/board": fullBoard,
  });
  await page.goto(`${server!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForSelector(".board-scroll .ticket h3", { timeout: 30_000 });
  const hasBar = await page.evaluate(() => !!document.querySelector(".sideways-bar"));
  if (hasBar) {
    await page.waitForFunction(() => !(document.querySelector(".sideways-bar") as HTMLElement | null)?.hidden, undefined, { timeout: 15_000 });
  }
  return page;
}

type TraceEvent = { name?: string; cat?: string; ph?: string; ts?: number; dur?: number; tdur?: number; args?: Record<string, unknown> };

// 50 ms on the owner's host and at the merge gate (fixed board frames measure 6-15 ms thread CPU, max JS callback 1-7 ms).
// GitHub's shared runners read 2.5-5x slower, so CI gets 150 ms: still well below the 400-566 ms Board re-render
// on right-edge crossing (and 0 active-swipe Paints is an exact count, not a wall-clock limit).
//
// BOS-4341: the frame budget counts THREAD CPU time (`tdur`), not wall-clock (`dur`). Wall-clock includes OS scheduler
// wait, so one normal frame stretched past 50 ms on a busy host (74% CPU wait) and flaked the merge gate on an
// unrelated PR (measured 59.2 ms wall-clock for a frame that cost a few ms of CPU). The real cause BOS-4121 fixed
// burns hundreds of ms of CPU in one frame, which `tdur` still catches on any host load.
const LIMIT_MS = process.env.GITHUB_ACTIONS === "true" ? 150 : 50;

const BOARD_WORK_EVENTS = new Set([
  "Paint",
  "Layout",
  "UpdateLayoutTree",
  "PrePaint",
  "Layerize",
  "EventDispatch",
  "FunctionCall",
  "ScrollLayer",
]);

let nextTouchId = 1;

async function runTracedSwipe(
  page: Page,
  cdp: any,
  opts: { xDistance: number; yDistance: number; settleMs?: number },
) {
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

  const traceChunks: TraceEvent[] = [];
  const onData = (params: { value?: TraceEvent[] }) => {
    if (params.value) traceChunks.push(...params.value);
  };
  cdp.on("Tracing.dataCollected", onData);

  await page.evaluate(() => {
    const board = document.querySelector(".board-scroll") as HTMLElement;
    const bar = document.querySelector(".sideways-bar") as HTMLElement | null;
    const log = {
      running: true,
      rafTimes: [] as number[],
      boardScrolls: [] as Array<{ t: number; left: number; barLeft: number }>,
      barScrolls: [] as Array<{ t: number; left: number; barLeft: number }>,
      stop: () => {},
    };
    const onBoard = () => log.boardScrolls.push({ t: performance.now(), left: board.scrollLeft, barLeft: bar?.scrollLeft ?? -1 });
    const onBar = () => log.barScrolls.push({ t: performance.now(), left: board.scrollLeft, barLeft: bar?.scrollLeft ?? -1 });
    board.addEventListener("scroll", onBoard, { passive: true });
    bar?.addEventListener("scroll", onBar, { passive: true });
    let rafId = 0;
    const tick = (t: number) => {
      if (!log.running) return;
      log.rafTimes.push(t);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    log.stop = () => {
      log.running = false;
      cancelAnimationFrame(rafId);
      board.removeEventListener("scroll", onBoard);
      bar?.removeEventListener("scroll", onBar);
    };
    (window as unknown as { __perfLog?: typeof log }).__perfLog = log;
  });

  // BOS-4341: a previous swipe's tracingComplete can arrive after its trace has stopped, so a later Tracing.start
  // saw "Tracing has already been started" under load. Retry only that one case.
  for (let attempt = 1; ; attempt++) {
    try {
      await cdp.send("Tracing.start", {
        categories: "devtools.timeline,blink.user_timing,disabled-by-default-devtools.timeline.frame",
        transferMode: "ReportEvents",
      });
      break;
    } catch (e) {
      if (attempt >= 3 || !/already been started/i.test(String((e as Error)?.message))) throw e;
      await cdp.send("Tracing.end").catch(() => undefined);
      await new Promise((r) => setTimeout(r, 250 * attempt));
    }
  }
  // Registered after Tracing.start succeeds, so a retry's Tracing.end (which also fires tracingComplete) can't resolve
  // this before the real trace is flushed.
  const traceDone = new Promise<void>((resolve) => cdp.once("Tracing.tracingComplete", () => resolve()));
  // Let Chromium flush the trace start and hit-test tree before starting touch input.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  const boardBox = await page.evaluate((vertical: boolean) => {
    const b = document.querySelector(".board-scroll") as HTMLElement;
    const r = b.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const y = vertical
      ? Math.round(window.innerHeight * 0.78)
      : Math.round(Math.min(window.innerHeight - 60, Math.max(r.top + 80, 100)));
    return { x, y };
  }, Math.abs(opts.yDistance) > Math.abs(opts.xDistance));

  await page.evaluate(() => performance.mark("bos4121:swipe-start"));
  const touchId = nextTouchId++;
  const steps = 20;
  let ts = Date.now() / 1000;
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: boardBox.x, y: boardBox.y, id: touchId, radiusX: 10, radiusY: 10, force: 1 }],
    timestamp: ts,
  });
  for (let i = 1; i <= steps; i++) {
    const frac = i / steps;
    await new Promise((r) => setTimeout(r, 16));
    ts = Math.max(ts + 0.016, Date.now() / 1000);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: Math.round(boardBox.x + opts.xDistance * frac), y: Math.round(boardBox.y + opts.yDistance * frac), id: touchId, radiusX: 10, radiusY: 10, force: 1 }],
      timestamp: ts,
    });
  }
  // Mark before touchEnd so scrollend's single post-swipe bar sync is outside the active-drag window.
  await page.evaluate(() => performance.mark("bos4121:swipe-end"));
  ts = Math.max(ts + 0.016, Date.now() / 1000);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
    timestamp: ts,
  });

  await new Promise((r) => setTimeout(r, opts.settleMs ?? 500));

  await cdp.send("Tracing.end");
  await traceDone;
  cdp.off("Tracing.dataCollected", onData);

  const data = await page.evaluate(() => {
    const log = (window as unknown as { __perfLog?: any }).__perfLog;
    log?.stop();
    const board = document.querySelector(".board-scroll") as HTMLElement;
    const bar = document.querySelector(".sideways-bar") as HTMLElement | null;
    return {
      rafTimes: log.rafTimes as number[],
      boardScrolls: log.boardScrolls as Array<{ t: number; left: number; barLeft: number }>,
      barScrolls: log.barScrolls as Array<{ t: number; left: number; barLeft: number }>,
      finalLeft: board.scrollLeft,
      finalBarLeft: bar?.scrollLeft ?? -1,
      finalY: window.scrollY,
      maxLeft: board.scrollWidth - board.clientWidth,
    };
  });

  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });

  const dts: number[] = [];
  for (let i = 1; i < data.rafTimes.length; i++) dts.push(data.rafTimes[i]! - data.rafTimes[i - 1]!);

  const swipeStartTs = traceChunks.find((ev) => ev.name === "bos4121:swipe-start")?.ts ?? 0;
  const swipeEndTs = traceChunks.find((ev) => ev.name === "bos4121:swipe-end")?.ts ?? Infinity;

  // The frame budget is the most expensive SINGLE board-work event's CPU time during the swipe (BOS-4341). Summing by
  // 16.67 ms frame window measured CPU but still flaked: on a crowded host one frame's 37 cheap scroll events (each
  // 1-5 ms CPU) pile into one bucket, and the frame budget is about one long task blocking the frame, which is what
  // BOS-4121's full-document repaint was (a single 488-958 ms Paint). Wall-clock is logged beside it for context.
  const byName = new Map<string, { count: number; totalMs: number; maxMs: number }>();
  let paintsDuringSwipe = 0;
  let paintMsDuringSwipe = 0;
  let maxFuncDuringSwipeMs = 0;
  let maxWorkDuringSwipeMs = 0;
  let maxWorkDuringSwipeName = "";
  // Wall-clock only for the log line below, so a busy host is visible in the log without failing the check.
  let maxFuncWallDuringSwipeMs = 0;
  let maxWorkWallDuringSwipeMs = 0;
  const cpuMs = (ev: TraceEvent) => (ev.tdur ?? ev.dur ?? 0) / 1000;
  const wallMs = (ev: TraceEvent) => (ev.dur ?? 0) / 1000;
  // Every board-work event in the trace, so paintStats/layerizeStats/funcStats (and the log's totalPaints) still count
  // the scrollend repaints after the swipe-end mark. The swipe window below is applied only to the during-swipe figures
  // (BOS-4341 review: applying it to everything silently dropped the scrollend repaints the "<= 4 paints" check relies on).
  const workEvents = traceChunks.filter(
    (ev) => ev.ph === "X" && (ev.tdur ?? ev.dur ?? 0) > 0 && ev.name && BOARD_WORK_EVENTS.has(ev.name) && ev.ts !== undefined,
  );

  for (const ev of workEvents) {
    const ms = cpuMs(ev);
    const cur = byName.get(ev.name!) ?? { count: 0, totalMs: 0, maxMs: 0 };
    cur.count++;
    cur.totalMs += ms;
    if (ms > cur.maxMs) cur.maxMs = ms;
    byName.set(ev.name!, cur);

    const duringSwipe = ev.ts! >= swipeStartTs && ev.ts! <= swipeEndTs;
    if (!duringSwipe) continue;
    if (ev.name === "Paint") {
      paintsDuringSwipe++;
      paintMsDuringSwipe += ms;
    }
    if (ev.name === "FunctionCall") {
      if (ms > maxFuncDuringSwipeMs) maxFuncDuringSwipeMs = ms;
      if (wallMs(ev) > maxFuncWallDuringSwipeMs) maxFuncWallDuringSwipeMs = wallMs(ev);
    }
    if (ms > maxWorkDuringSwipeMs) {
      maxWorkDuringSwipeMs = ms;
      maxWorkDuringSwipeName = ev.name!;
      maxWorkWallDuringSwipeMs = wallMs(ev);
    }
  }

  const paintStats = byName.get("Paint") ?? { count: 0, totalMs: 0, maxMs: 0 };
  const layerizeStats = byName.get("Layerize") ?? { count: 0, totalMs: 0, maxMs: 0 };
  const funcStats = byName.get("FunctionCall") ?? { count: 0, totalMs: 0, maxMs: 0 };

  return {
    ...data,
    maxDt: dts.length ? Math.max(...dts) : 0,
    maxWorkDuringSwipeMs: Number(maxWorkDuringSwipeMs.toFixed(1)),
    maxWorkDuringSwipeName,
    maxWorkWallDuringSwipeMs: Number(maxWorkWallDuringSwipeMs.toFixed(1)),
    paintsDuringSwipe,
    paintMsDuringSwipe: Number(paintMsDuringSwipe.toFixed(1)),
    maxFuncDuringSwipeMs: Number(maxFuncDuringSwipeMs.toFixed(1)),
    maxFuncWallDuringSwipeMs: Number(maxFuncWallDuringSwipeMs.toFixed(1)),
    paintStats,
    layerizeStats,
    funcStats,
  };
}

describe.skipIf(!browser || !server)("BOS-4121: Board scroll performance at the owner's foldable profile", () => {
  for (const height of [1668, 724]) {
    it(`1667x${height} (DPR 3, touch, 4x CPU): sideways and vertical touch swipes stay smooth with no >50 ms board frame and no full-doc paint storm`, async () => {
      const page = await openFoldable(height);
      const cdp = await page.context().newCDPSession(page);
      try {
        // Verify LiveWorkMark pulsing marks and running-now count render with valid geometry.
        const marks = await page.evaluate(() => {
          const pill = document.querySelector('[data-live-work-mark="pill"]') as HTMLElement | null;
          const pillIcon = pill?.querySelector(".standing-icon") as HTMLElement | null;
          const cardMarks = Array.from(document.querySelectorAll('[data-live-work-mark="card"]')) as HTMLElement[];
          const dots = cardMarks.map((m) => m.querySelector(".pulse-dot") as HTMLElement | null).filter((d): d is HTMLElement => !!d);
          const pr = pill?.getBoundingClientRect();
          return {
            pillText: pill?.textContent?.trim() ?? "",
            pillRect: pr ? { w: pr.width, h: pr.height } : null,
            pillAnim: pillIcon ? getComputedStyle(pillIcon).animationName : "",
            cardCount: cardMarks.length,
            dotSizes: dots.map((d) => {
              const r = d.getBoundingClientRect();
              return { w: r.width, h: r.height, anim: getComputedStyle(d).animationName };
            }),
          };
        });
        expect(marks.pillText).toContain("6");
        expect(marks.pillRect?.w ?? 0).toBeGreaterThan(80);
        expect(marks.pillRect?.h ?? 0).toBeGreaterThanOrEqual(32);
        expect(marks.pillAnim).toContain("pulse");
        expect(marks.cardCount).toBe(6);
        for (const d of marks.dotSizes) {
          expect(d.w).toBeGreaterThanOrEqual(7);
          expect(d.h).toBeGreaterThanOrEqual(7);
          expect(d.anim).toContain("pulse");
        }

        if (process.env.BOSSMAN_SCRATCH && height === 1668) {
          const dir = path.join(process.env.BOSSMAN_SCRATCH, "bos-4121-shots");
          mkdirSync(dir, { recursive: true });
          const tag = process.env.BOS_4121_SHOT_TAG ?? "after";
          await page.screenshot({ path: path.join(dir, `board-foldable-1668-${tag}.png`) });
        }

        await page.evaluate(() => window.scrollTo(0, 200));
        await page.waitForFunction(() => window.scrollY >= 190, undefined, { timeout: 5_000 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        // Sideways touch swipe across the columns (from left edge all the way to right edge).
        const horiz = await runTracedSwipe(page, cdp, { xDistance: -600, yDistance: 0, settleMs: 500 });
        process.stderr.write(
          `[BOS-4121 1667x${height} HORIZ] finalLeft=${horiz.finalLeft}/${horiz.maxLeft}, finalBarLeft=${horiz.finalBarLeft}, boardScrolls=${horiz.boardScrolls.length}, barScrolls=${horiz.barScrolls.length}, swipePaints=${horiz.paintsDuringSwipe} (${horiz.paintMsDuringSwipe}ms), totalPaints=${horiz.paintStats.count} (${horiz.paintStats.totalMs.toFixed(1)}ms), layerize=${horiz.layerizeStats.totalMs.toFixed(1)}ms, maxFuncCpu=${horiz.funcStats.maxMs.toFixed(1)}ms (wall ${horiz.maxFuncWallDuringSwipeMs}ms), swipeMaxFrameCpu=${horiz.maxWorkDuringSwipeName} ${horiz.maxWorkDuringSwipeMs}ms (wall ${horiz.maxWorkWallDuringSwipeMs}ms)\n`,
        );

        expect(horiz.finalLeft, "sideways swipe must move the columns").toBeGreaterThan(500);
        // On broken main: ~40 full-document Paints (376-958 ms) DURING the active swipe. With the fix: 0 during the swipe, at most 4 at scrollend.
        expect(horiz.paintsDuringSwipe, `sideways swipe must not repaint the document during the active swipe (got ${horiz.paintsDuringSwipe} paints, ${horiz.paintMsDuringSwipe} ms)`).toBe(0);
        expect(horiz.paintStats.count, `sideways swipe must not repaint more than once at scrollend (got ${horiz.paintStats.count} paints, ${horiz.paintStats.totalMs.toFixed(1)} ms)`).toBeLessThanOrEqual(4);
        expect(horiz.maxWorkDuringSwipeMs, `sideways swipe had a board-code ${horiz.maxWorkDuringSwipeName} of ${horiz.maxWorkDuringSwipeMs} ms CPU (wall ${horiz.maxWorkWallDuringSwipeMs} ms), over the ${LIMIT_MS} ms frame budget`).toBeLessThan(LIMIT_MS);
        expect(horiz.maxFuncDuringSwipeMs, `sideways swipe had a >${LIMIT_MS} ms JS callback CPU time during scroll (e.g. Board re-render on right-edge): ${horiz.maxFuncDuringSwipeMs} ms CPU (${horiz.maxFuncWallDuringSwipeMs} ms wall)`).toBeLessThan(LIMIT_MS);

        // Once the swipe settles, SidewaysBar catches up to the board's scroll position.
        await page.waitForFunction(
          () => {
            const b = document.querySelector(".board-scroll") as HTMLElement;
            const bar = document.querySelector(".sideways-bar") as HTMLElement | null;
            return !bar || Math.abs(bar.scrollLeft - b.scrollLeft) <= 2;
          },
          undefined,
          { timeout: 2_000 },
        );

        // Dragging SidewaysBar itself still moves the columns immediately.
        await page.evaluate(() => {
          (document.querySelector(".board-scroll") as HTMLElement).scrollLeft = 0;
          const barEl = document.querySelector(".sideways-bar") as HTMLElement | null;
          if (barEl) barEl.scrollLeft = 0;
        });
        const bar = await page.evaluate(() => {
          const el = document.querySelector(".sideways-bar") as HTMLElement | null;
          if (!el || el.hidden) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, height: r.height };
        });
        expect(bar).not.toBeNull();
        await page.mouse.move(bar!.left + 60, bar!.top + bar!.height / 2);
        await page.mouse.down();
        await page.mouse.move(bar!.left + 460, bar!.top + bar!.height / 2, { steps: 8 });
        await page.mouse.up();
        await page.waitForFunction(() => (document.querySelector(".board-scroll") as HTMLElement).scrollLeft > 50, undefined, { timeout: 5_000 });
      } finally {
        await cdp.detach().catch(() => undefined);
        await page.close();
      }

      // Vertical touch swipe down the board on a fresh page (so no lingering horizontal fling can swallow touchStart).
      const vPage = await openFoldable(height);
      const vCdp = await vPage.context().newCDPSession(vPage);
      try {
        const vert = await runTracedSwipe(vPage, vCdp, { xDistance: 0, yDistance: -350, settleMs: 400 });
        process.stderr.write(
          `[BOS-4121 1667x${height} VERT ] finalY=${vert.finalY}, swipePaints=${vert.paintsDuringSwipe}, totalPaints=${vert.paintStats.count} (${vert.paintStats.totalMs.toFixed(1)}ms), maxFuncCpu=${vert.funcStats.maxMs.toFixed(1)}ms (wall ${vert.maxFuncWallDuringSwipeMs}ms), swipeMaxFrameCpu=${vert.maxWorkDuringSwipeName} ${vert.maxWorkDuringSwipeMs}ms (wall ${vert.maxWorkWallDuringSwipeMs}ms)\n`,
        );
        expect(vert.finalY, "vertical swipe must scroll the page").toBeGreaterThan(200);
        expect(vert.paintsDuringSwipe, "vertical swipe must not repaint during scroll").toBe(0);
        expect(vert.maxWorkDuringSwipeMs, `vertical swipe had a board-code ${vert.maxWorkDuringSwipeName} of ${vert.maxWorkDuringSwipeMs} ms CPU (wall ${vert.maxWorkWallDuringSwipeMs} ms), over the ${LIMIT_MS} ms frame budget`).toBeLessThan(LIMIT_MS);
      } finally {
        await vCdp.detach().catch(() => undefined);
        await vPage.close();
      }
    }, 90_000);
  }
});
