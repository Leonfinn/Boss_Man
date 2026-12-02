import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, stubApi, launch, startVite, type Page } from "./real-page";

// Drives the real headless Chromium (playwright) at the owner's devices and a 390 px phone, so the stripe of pixels
// measured is the browser's own layout, not jsdom's zeros.
const playwright = (() => {
  try {
    return createRequire(import.meta.url)("playwright") as { chromium: { launch: (o?: { executablePath?: string }) => Promise<unknown> } };
  } catch {
    return null;
  }
})();

// BOS-3164: on a phone, tapping a "Where work stands" strip link scrolled so the lane's heading sat on the very last line
// of the screen, with none of its cards showing, so it looked as though nothing happened. The tap now puts the lane's
// heading at the top of the screen, below the app bar, with its first card in view. This mounts the real Board (Vite
// in-process, the real components and styles.css) with a Watching column far enough right and down the page to be
// off-screen, taps the strip on a phone and measures where the heading and its first card land. It also reads styles.css
// for the scroll margin the jump relies on. Skipped, not failed, where no browser or Vite is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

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
// The Watching column (shown as the "Merged" lane) comes after the five fixed ones, so on a phone the strip link has to
// scroll the board sideways to it: the case the owner hit.
const board: BoardFixture = {
  ...base,
  columns: [
    ...base.columns,
    { id: "colwatch", name: "Watching", systemState: "watching", wipLimit: null, tickets: Array.from({ length: 12 }, (_, i) => watchTicket(`w${i}`, 900 + i)) },
  ],
};
const api = { ...API, "/api/projects/p1/board": board };

async function open(width: number, height: number): Promise<Page> {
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
    return { headingTop: r.top, headingBottom: r.bottom, headingLeft: r.left, cardTop: c?.top ?? null, cardLeft: c?.left ?? null, viewport: window.innerHeight, vw: document.documentElement.clientWidth };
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

describe.skipIf(skip)("a strip link lands a lane at the top (BOS-3164, real board)", () => {
  it("styles.css gives the lane heading the scroll margin the jump relies on", () => {
    expect(css).toMatch(/\.lane, \.lane-head h2 \{ scroll-margin-top: 12px; \}/);
  });

  it("playwright chromium is what the geometry below is measured in", () => {
    // Nothing to drive without it; the suite skips rather than fails where no browser is installed.
    expect(playwright === null ? skip : typeof playwright.chromium.launch).toBe(skip ? true : "function");
  });

  // The ticket's criteria: 390 px (a phone) and 1550 px (a desktop). At each, a before shot, the tap, then the after shot
  // with the heading measured inside the top quarter of the screen and its first card in view.
  const cases: Array<[string, number, number]> = [["390", 390, 844], ["1550", 1550, 1000]];
  for (const [label, w, h] of cases) {
    it(`${label}px: tapping "watching" puts the lane heading in the top quarter with its first card showing`, async () => {
      const page = await open(w, h);
      const dir = process.env.BOSSMAN_SCRATCH;
      try {
        const before = await measure(page);
        await shot(page, dir, `before-${label}`);

        await page.evaluate(() => (document.querySelector('[data-testid="standing-watching"]') as HTMLElement).click());
        // The tap scrolls with behavior:"smooth", so the heading glides to the top over several frames. Wait for it to
        // SETTLE (its top unchanged across consecutive frames, inside the top quarter and in view sideways) before
        // measuring; measuring mid-animation read a negative top (-35 px) under a loaded machine and failed the suite.
        await page.waitForFunction(() => new Promise<boolean>((resolve) => {
          let last = NaN;
          let stable = 0;
          const check = () => {
            const r = document.getElementById("lane-live-check")!.getBoundingClientRect();
            const settled = r.top === last;
            last = r.top;
            stable = settled ? stable + 1 : 0;
            const inPlace = r.top >= 0 && r.top < window.innerHeight / 4 && r.left >= 0 && r.left < document.documentElement.clientWidth;
            if (inPlace && stable >= 3) resolve(true);
            else requestAnimationFrame(check);
          };
          requestAnimationFrame(check);
        }), { timeout: 15_000 });
        await shot(page, dir, `after-${label}`);

        const after = await measure(page);
        // The heading sits in the top quarter of the screen, not on its last line.
        expect(after.headingTop, "heading at the top").toBeGreaterThanOrEqual(0);
        expect(after.headingTop, "heading in the top quarter").toBeLessThan(h / 4);
        // It also came into view sideways (the board scrolls to the lane's column).
        expect(after.headingLeft, "heading inside the window").toBeGreaterThanOrEqual(0);
        expect(after.headingLeft, "heading inside the window").toBeLessThan(after.vw);
        // Its first card is in view below the heading, inside the window.
        expect(after.cardTop, "a card is in the lane").not.toBeNull();
        expect(after.cardTop!, "first card below the heading").toBeGreaterThan(after.headingBottom);
        expect(after.cardTop!, "first card inside the screen").toBeLessThan(after.viewport);
        expect(after.cardLeft!, "first card inside the window").toBeGreaterThanOrEqual(0);
        expect(after.cardLeft!, "first card inside the window").toBeLessThan(after.vw);
        // The tap moved the view when the lane was off-screen.
        if (before.headingTop > h / 4) expect(after.headingTop).toBeLessThan(before.headingTop);
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  it("a lane that is already at the top is left where it is", async () => {
    const page = await open(390, 844);
    try {
      await page.evaluate(() => (document.querySelector('[data-testid="standing-inProgress"]') as HTMLElement).click());
      await page.waitForTimeout(600);
      const at = await page.evaluate(() => ({ top: (document.activeElement as HTMLElement).getBoundingClientRect().top }));
      // The heading is already inside the top of the screen, so the page stays put.
      expect(at.top).toBeGreaterThanOrEqual(0);
      expect(at.top).toBeLessThan(64);
    } finally {
      await page.close();
    }
  }, 60_000);
});
