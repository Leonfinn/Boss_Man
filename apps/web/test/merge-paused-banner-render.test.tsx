import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-4330: the merge queue banner now says who started a server update and how its wait ends, so its sentence is about twice
// as long as before. This mounts the real Decisions page (Vite, the real styles.css) in Chromium at the owner's sizes and a
// phone, for each way a wait ends, and measures that the whole sentence wraps inside the banner and the page never scrolls
// sideways. Skipped, not failed, where no browser or Vite is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const CARD = "the owner (alex) with Deploy on the update card for 996d01a4";
const HAND = 'the owner (alex) with "Quiet the machine first" on the to-do to apply 996d01a4 by hand';
const CASES = [
  { endsBy: "go-ahead", startedBy: CARD, ending: /it goes ahead by .+ at the latest, and new checks start once it is done\.$/ },
  { endsBy: "if-memory", startedBy: CARD, ending: /only if the machine reports enough free memory; if not, it is not sent and new checks start again\.$/ },
  { endsBy: "by-hand", startedBy: HAND, ending: /it waits to be applied by hand, and if it hasn't been by .+, new checks start again\.$/ },
];
const apiFor = (c: (typeof CASES)[number]) => ({
  ...API,
  "/api/companies/c1/merge-queue": {
    waitingCount: 3,
    stuckCount: 0,
    line: { state: "paused", reason: "a server update", since: new Date(Date.now() - 20 * 60_000).toISOString(), until: new Date(Date.now() + 40 * 60_000).toISOString(), startedBy: c.startedBy, endsBy: c.endsBy, inUse: 1, slots: 2 },
  },
});

const PROFILES = [
  { name: "phone-390", width: 390, height: 844, touch: true },
  { name: "brave-1667", width: 1667, height: 724, touch: true },
  { name: "safari-1550", width: 1550, height: 1611, touch: false },
];

describe.skipIf(!can)("The merge queue banner during a server update (BOS-4330, real page)", () => {
  it("styles.css still styles the banner", () => {
    expect(css).toMatch(/\.merges-banner-text/);
  });

  for (const p of PROFILES) {
    it(`${p.name}: every ending wraps inside the banner`, async () => {
      for (const c of CASES) {
        const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, hasTouch: p.touch, isMobile: p.touch });
        try {
          await stubApi(page, apiFor(c));
          await page.goto(`${server!.resolvedUrls.local[0]}#decisions`);
          await page.waitForSelector("[data-merge-paused] strong", { state: "visible", timeout: 30_000 });
          const facts = await page.evaluate(() => {
            const box = document.querySelector<HTMLElement>("[data-merge-paused]")!;
            const line = box.querySelector<HTMLElement>("strong")!;
            const b = box.getBoundingClientRect();
            const rects = [...box.querySelectorAll<HTMLElement>("strong, .merges-banner-text span, .merges-banner-go")].map((e) => e.getBoundingClientRect());
            return {
              text: line.textContent ?? "",
              inside: rects.every((r) => r.left >= b.left - 0.5 && r.right <= b.right + 0.5 && r.top >= b.top - 0.5 && r.bottom <= b.bottom + 0.5),
              height: line.getBoundingClientRect().height,
              clipped: box.scrollWidth > box.clientWidth || box.scrollHeight > box.clientHeight + 1,
              pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            };
          });
          expect(facts.text).toContain(`, started by ${c.startedBy}; `);
          expect(facts.text).toMatch(c.ending);
          expect(facts.height).toBeGreaterThan(0);
          expect(facts.inside).toBe(true);
          expect(facts.clipped).toBe(false);
          expect(facts.pageOverflow).toBeLessThanOrEqual(0);
        } finally {
          await page.close();
        }
      }
    }, 120_000);
  }
});
