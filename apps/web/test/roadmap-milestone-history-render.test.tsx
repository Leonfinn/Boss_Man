// @vitest-environment node
// BOS-4925 (rule BOS-2511): the Roadmap's milestone history and "added since the date was set" lines, in the real app
// with apps/web/src/styles.css loaded as shipped, driven by playwright/chromium at the owner's three widths (724 the
// phone app, 1667 Brave, 390 a small phone). It fails if the added line or a history line runs out of the card, if the
// page scrolls sideways, or if the lines overlap. With BOSSMAN_SCRATCH set it saves an after screenshot per width.
// Skipped, not failed, where no browser is installed.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

const DAY = 86_400_000;
const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();

const history = (extra: Record<string, unknown> = {}) => ({
  dateSetAt: hoursAgo(24 * 20),
  firstTargetDate: day(-2),
  dateSetEstimated: true,
  dateChanges: [{ at: hoursAgo(24 * 5), oldDate: day(-2), newDate: day(12), who: "the owner", reason: "Needs a real install on both machine kinds", estimated: true }],
  doneAt: null,
  doneEstimated: false,
  scope: { at: hoursAgo(24 * 5), kind: "date_change", ticketCount: 12, points: 34, estimated: true },
  addedSince: {
    count: 8,
    points: 25,
    tickets: [
      { id: "t1", ref: "BOS-101", title: "A long ticket title for the added list", points: 8 },
      { id: "t2", ref: "BOS-102", title: "Another ticket", points: 5 },
      { id: "t3", ref: "BOS-103", title: "Third ticket", points: 3 },
      { id: "t4", ref: "BOS-104", title: "Fourth ticket", points: 2 },
      { id: "t5", ref: "BOS-105", title: "Fifth ticket", points: 1 },
      { id: "t6", ref: "BOS-106", title: "Sixth ticket", points: 1 },
      { id: "t7", ref: "BOS-107", title: "Seventh ticket", points: 3 },
      { id: "t8", ref: "BOS-108", title: "Eighth ticket", points: 2 },
    ],
  },
  ...extra,
});

const weeks = (i: number) => Array.from({ length: 8 }, (_, w) => ({ weekEnd: day(-7 * (7 - w)), done: w * 2 + i, total: 20 + w + i }));
const milestone = (id: string, title: string, status: string, h: ReturnType<typeof history>, extra: Record<string, unknown> = {}) => ({
  id, title, targetDate: day(12), total: 15, done: 12, blocked: 0, active: 1, status, horizon: "now", pinned: null, finishedAt: null,
  reason: null, reasonTickets: [], forecast: { pointsDone: 34, pointsLeft: 8, unsized: 0, pace: 4, expectedFinish: day(16), daysLate: 0 }, burnup: weeks(0),
  ceoManagesRisk: false, ceoPlan: null, history: h, ...extra,
});
const openOne = milestone("m1", "Ready for anyone to install", "on_track", history());
const openTwo = milestone("m2", "Your server stays up with the new history line", "late", history({
  dateSetAt: hoursAgo(24 * 3),
  firstTargetDate: day(10),
  dateSetEstimated: false,
  dateChanges: [],
  scope: { at: hoursAgo(24 * 3), kind: "date_set", ticketCount: 2, points: 5, estimated: false },
  addedSince: { count: 0, points: 0, tickets: [] },
}), { reason: "Late: its date passed 2 days ago and 8 points are not built and live yet." });
const doneOne = milestone("m3", "Finished milestone", "done", history({ doneAt: hoursAgo(24 * 7), doneEstimated: true, addedSince: { count: 0, points: 0, tickets: [] } }), { targetDate: day(-7), finishedAt: hoursAgo(24 * 7), total: 3, done: 3 });

const partial = milestone("m4", "Work already under way", "on_track", history({
  dateSetAt: null, firstTargetDate: null, dateSetEstimated: false, dateChanges: [], scope: null,
  addedSince: { partial: true, count: 1, points: 3, tickets: [{ id: "t9", ref: "BOS-109", title: "New work", points: 3 }] },
}), { targetDate: day(20) });
const api: Record<string, unknown> = {
  ...API,
  "/api/roadmap": [{ id: "c1", name: "Fernleaf Studio", objectives: [{ id: "o1", title: "Ready for anyone to install", priority: 1, status: "active", keyResults: [], milestones: [openOne, openTwo, partial, doneOne] }] }],
  "/api/roadmap/features": [],
};

const out = process.env.BOSSMAN_SCRATCH;
const shots = out ? path.join(out, "shots") : null;
if (shots) mkdirSync(shots, { recursive: true });

const browser = await launch();
const vite = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

type Box = { name: string; text: string; x: number; y: number; w: number; h: number };

const measure = () => {
  const card = document.querySelector(".rm-obj")!.getBoundingClientRect();
  const boxes: Box[] = [];
  for (const sel of [".rm-added", ".rm-added-all li", ".rm-history li", ".rm-done-history"]) {
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (!el.checkVisibility() || r.width === 0) continue;
      boxes.push({ name: sel, text: (el.textContent ?? "").slice(0, 45), x: r.x, y: r.y, w: r.width, h: r.height });
    }
  }
  return {
    card: { left: card.left, right: card.right },
    boxes,
    outside: boxes.filter((b) => b.x < card.left - 0.5 || b.x + b.w > card.right + 0.5).map((b) => `${b.name} "${b.text}"`),
    sideways: document.documentElement.scrollWidth > innerWidth,
    added: [...document.querySelectorAll(".rm-added")].map((e) => e.textContent ?? ""),
    addedAll: [...document.querySelectorAll(".rm-added-all li")].map((e) => e.textContent ?? ""),
    addedHeadings: [...document.querySelectorAll(".rm-added-all h4")].map((e) => e.textContent ?? ""),
    hist: [...document.querySelectorAll(".rm-history li")].map((e) => e.textContent ?? ""),
  };
};

const overlap = (boxes: Box[]) => {
  const bad: string[] = [];
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!,
        b = boxes[j]!;
      if (a.x + a.w - 1 > b.x && b.x + b.w - 1 > a.x && a.y + a.h - 1 > b.y && b.y + b.h - 1 > a.y) bad.push(`${a.name} over ${b.name}`);
    }
  return bad;
};

describe.skipIf(!browser || !vite)("Roadmap milestone history (BOS-4925)", () => {
  for (const width of [724, 1667, 1550, 390]) {
    it(`${width} px: history and added-since lines stay inside the card, wrap, and show the figures`, async () => {
      const page = await browser!.newPage({ viewport: { width, height: width === 724 ? 724 : 900 } });
      try {
        await stubApi(page, api);
        await page.goto(`${vite!.resolvedUrls.local[0]}#roadmap/timeline`, { waitUntil: "networkidle" });
        await page.waitForSelector(".rm-obj", { timeout: 15_000 });
        // Before opening, the row points to the expanded list instead of repeating six ticket references.
        const collapsed = await page.evaluate(measure);
        const scopeDay = await page.evaluate((at: string) => new Date(at).toLocaleDateString(undefined, {
          year: "numeric", month: "short", day: "numeric", timeZone: "UTC",
        }), openOne.history.scope.at);
        const summary = "8 tickets (25 points) added since its date last changed on " + scopeDay + " (estimated).";
        expect(collapsed.added[0]).toBe(summary + " Open this milestone to see the list.");
        expect(collapsed.added[0]).not.toContain("BOS-101");
        // Open the first milestone to show its full history.
        await page.locator(".rm-rowbtn").first().click();
        await page.waitForSelector(".rm-history", { timeout: 10_000 });
        // Open the Done group to measure its history line too.
        await page.locator(".rm-done > summary").click();
        if (shots) await page.screenshot({ path: path.join(shots, `roadmap-milestone-history-${width}.png`), fullPage: true });
        const got = await page.evaluate(measure);
        expect(got.sideways, "no sideways scroll").toBe(false);
        expect(got.outside, "nothing runs out of the card").toEqual([]);
        expect(overlap(got.boxes), "no history or added lines overlap").toEqual([]);
        expect(got.added[0]).toContain("added since its date last changed");
        expect(got.added[0]).toBe(summary);
        expect(got.added[0]).not.toContain("Open this milestone to see the list.");
        expect(got.added[0]).not.toContain("BOS-101");
        expect(got.addedHeadings).toEqual(["Added tickets"]);
        expect(got.addedAll).toEqual([
          "BOS-101 (8 points)",
          "BOS-102 (5 points)",
          "BOS-103 (3 points)",
          "BOS-104 (2 points)",
          "BOS-105 (1 point)",
          "BOS-106 (1 point)",
          "BOS-107 (3 points)",
          "BOS-108 (2 points)",
        ]);
        expect(got.added).toContainEqual(expect.stringContaining("No tickets added"));
        expect(got.added).toContain("Boss Man has no record of the starting ticket list. 1 ticket (3 points) added since tracking began is still in this milestone: BOS-109 (3 points)");
        expect(got.hist.join(" ")).toContain("First target date");
        expect(got.hist.join(" ")).toContain("date moved from");
        expect(got.hist.join(" ")).toContain("when its date last changed");
        expect(got.hist.join(" ")).toContain("(estimated)");
        // Every line wraps inside its own width rather than overflowing.
        const clipped = await page.evaluate(() => [...document.querySelectorAll(".rm-added, .rm-added-all li, .rm-history li, .rm-done-history")].filter((e) => e.checkVisibility() && e.scrollWidth > e.clientWidth + 1).map((e) => (e.textContent ?? "").slice(0, 40)));
        expect(clipped).toEqual([]);
      } finally {
        await page.close();
      }
    }, 90_000);
  }
});
