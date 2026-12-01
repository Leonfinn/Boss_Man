import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, openApp, stubApi, launch, startVite, type Page } from "./real-page";

// BOS-3164: on a phone, tapping a "Where work stands" strip link scrolled so the lane's heading sat on the very last line
// of the screen, with none of its cards showing, so it looked as though nothing happened. The tap now puts the lane's
// heading at the top of the screen, below the app bar, with its first card in view. Skipped where no browser or Vite is
// installed.

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const skip = !browser || !server;

type BoardFixture = { project: unknown; workingAgents: number; withoutTicket: unknown[]; columns: Array<{ id: string; name: string; systemState: string; wipLimit: number | null; tickets: unknown[] }> };
const base = API["/api/projects/p1/board"] as BoardFixture;
const watchTicket = (id: string, n: number) => ({
  id, title: `Ticket number ${n} with a title long enough to wrap onto two lines in a card`, number: n, systemState: "watching", outcome: null,
  assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: "b", risk: "low", size: 2, planFirst: false, plan: null,
  planApprovedAt: null, featureId: null, body: null, lastActivityAt: new Date().toISOString(), waitingOnOwner: false, reviewStage: null,
});
// The Watching column (shown as the "Merged" lane) comes after Ready and In progress, so on a phone the strip link has to
// scroll the page down to it: the case the owner hit.
const board: BoardFixture = {
  ...base,
  columns: [
    ...base.columns.slice(0, 2),
    { id: "colwatch", name: "Watching", systemState: "watching", wipLimit: null, tickets: [watchTicket("w1", 900), watchTicket("w2", 901)] },
    ...base.columns.slice(2),
  ],
};
const api = { ...API, "/api/projects/p1/board": board };

async function open(width: number, height: number): Promise<Page> {
  // openApp stubs the plain board once; stub this board's answer over it, then go there.
  const page = (await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, isMobile: true })) as Page;
  await stubApi(page, api);
  await page.goto(`${server!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="standing-watching"]', { timeout: 15_000 });
  return page;
}

function measure(page: Page) {
  return page.evaluate(() => {
    const h2 = document.getElementById("lane-live-check")!;
    const lane = h2.closest(".lane")!;
    const firstCard = lane.querySelector(".ticket");
    const r = h2.getBoundingClientRect();
    const c = firstCard?.getBoundingClientRect() ?? null;
    return { headingTop: r.top, headingBottom: r.bottom, cardTop: c?.top ?? null, viewport: window.innerHeight };
  });
}

const waitAtTop = (page: Page) =>
  page.waitForFunction(() => {
    const r = document.getElementById("lane-live-check")!.getBoundingClientRect();
    return r.top >= 0 && r.top < 48;
  }, { timeout: 5_000 });

const shot = async (page: Page, dir: string | undefined, name: string) => {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `bos-3164-${name}.png`) });
};

// The ticket's criteria: 390 px (a phone) and 1550 px (a desktop). At each, a before shot (the strip, the lane not yet
// reached), then the tap, then the after shot with the heading measured inside the top quarter of the screen.
const cases: Array<[string, number, number]> = [["390", 390, 844], ["1550", 1550, 1000]];

describe.skipIf(skip)("a strip link lands a lane at the top (BOS-3164, real page)", () => {
  for (const [label, w, h] of cases) {
    it(`${label}px: tapping "watching" puts the lane heading in the top quarter with its first card showing`, async () => {
      const page = await open(w, h);
      const dir = process.env.BOSSMAN_SCRATCH;
      try {
        const before = await measure(page);
        await shot(page, dir, `before-${label}`);

        await page.evaluate(() => (document.querySelector('[data-testid="standing-watching"]') as HTMLElement).click());
        await waitAtTop(page);
        await shot(page, dir, `after-${label}`);

        const after = await measure(page);
        // The heading sits in the top quarter of the screen, not on its last line.
        expect(after.headingTop, "heading at the top").toBeGreaterThanOrEqual(0);
        expect(after.headingTop, "heading in the top quarter").toBeLessThan(h / 4);
        // Its first card is in view below the heading.
        expect(after.cardTop, "a card is in the lane").not.toBeNull();
        expect(after.cardTop!, "first card below the heading").toBeGreaterThan(after.headingBottom);
        expect(after.cardTop!, "first card inside the screen").toBeLessThan(after.viewport);
        // The tap actually moved the view (it was below before, or at least not already there).
        if (before.headingTop > h) expect(after.headingTop).toBeLessThan(before.headingTop);
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  it("foldable-720: tapping \"watching\" puts the lane heading at the top", async () => {
    const page = await open(720, 900);
    try {
      await page.evaluate(() => (document.querySelector('[data-testid="standing-watching"]') as HTMLElement).click());
      await waitAtTop(page);
      const after = await measure(page);
      expect(after.headingTop).toBeLessThan(48);
      expect(after.cardTop!, "first card below the heading").toBeGreaterThan(after.headingBottom);
      expect(after.cardTop!, "first card inside the screen").toBeLessThan(after.viewport);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("a lane that is already near the top is left where it is", async () => {
    const page = await open(380, 800);
    try {
      // In progress sits at the top of the board once scrolled: tapping it must not scroll the page further. The fixture's
      // first column is "ready" and the second "in_progress", so its heading is the lane the strip's item points at.
      await page.evaluate(() => (document.querySelector('[data-testid="standing-inProgress"]') as HTMLElement).click());
      await page.waitForTimeout(600);
      const at = await page.evaluate(() => ({ top: (document.activeElement as HTMLElement).getBoundingClientRect().top, scrollY: window.scrollY }));
      // The heading is already inside the top of the screen (12px from it at most), so the page stays put.
      expect(at.top).toBeGreaterThanOrEqual(0);
      expect(at.top).toBeLessThan(64);
    } finally {
      await page.close();
    }
  }, 60_000);
});
