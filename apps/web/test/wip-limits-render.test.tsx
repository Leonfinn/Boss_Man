import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-4466: Settings → Limits and checks → "Work in hand and in progress". The section gained two number fields (work in hand per
// agent, and for the whole company) with a paragraph on the kept places, and lost the "merges waiting" field. This opens the real
// page, built with the real src/styles.css by Vite, in headless Chromium at the owner's two devices (Safari 1550 wide, a phone
// width) and measures where things land: every field and every paragraph of the section stays inside the section and inside the
// viewport, nothing makes the page scroll sideways, and the fields keep their 100 px width. Skipped, not failed, where no browser
// or Vite is installed (CI's web-browser job fails on a skip).

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const api = {
  ...API,
  "/api/settings/check-queue": { mode: "server", slots: 2, maxSlots: 4, defaultSlots: 2, runnersTooOld: [] },
  "/api/run-limits": { instance: 4, company: 2, background: 1, defaults: { instance: 4, company: 2, background: 1 } },
  "/api/wip-limits": { agent: 2, company: null, defaultAgent: 2 },
  "/api/work-in-hand-limits": { agent: 4, company: 40, kept: 3, defaults: { agent: 4, company: 40, kept: 3 } },
};

const PROFILES = [
  { name: "phone-380", width: 380, height: 800, touch: true, ratio: 2 },
  { name: "desktop-1550", width: 1550, height: 1000, touch: false, ratio: 1 },
];

describe.skipIf(!can)("Settings → Limits: work in hand fields (BOS-4466)", () => {
  for (const p of PROFILES) {
    it(`lays out at ${p.name}`, async () => {
      const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: p.ratio, hasTouch: p.touch, isMobile: p.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#settings/c1/limits`, { waitUntil: "networkidle" });
        await page.waitForSelector("#hand-agent", { timeout: 15_000 }).catch(async (e: Error) => {
          throw new Error(`${e.message}; body: ${(await page.innerText("body")).slice(0, 400)}`);
        });
        const geometry = await page.evaluate(() => {
          const section = document.querySelector("#wip-limits-h")!.closest("section")!;
          const box = section.getBoundingClientRect();
          const inputs = ["#hand-agent", "#hand-company", "#wip-agent", "#wip-company"].map((id) => {
            const r = document.querySelector(id)!.getBoundingClientRect();
            return { id, left: r.left, right: r.right, width: r.width, height: r.height };
          });
          const paragraphs = [...section.querySelectorAll("p.muted")].map((el) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, height: r.height, text: (el.textContent ?? "").slice(0, 30) };
          });
          return {
            section: { left: box.left, right: box.right },
            inputs,
            paragraphs,
            pageScrollWidth: document.documentElement.scrollWidth,
            viewport: document.documentElement.clientWidth,
            mergesField: document.querySelector("#hold-merges") !== null,
            kept: document.querySelector('[data-testid="kept-places"]')?.textContent ?? "",
          };
        });
        expect(geometry.mergesField).toBe(false);
        expect(geometry.kept).toContain("The last 3 places are kept");
        // Nothing runs off the section, and the page does not scroll sideways.
        expect(geometry.pageScrollWidth).toBeLessThanOrEqual(geometry.viewport);
        for (const i of geometry.inputs) {
          expect(i.width, i.id).toBe(100);
          expect(i.height, i.id).toBeGreaterThan(10);
          expect(i.left, i.id).toBeGreaterThanOrEqual(geometry.section.left - 0.5);
          expect(i.right, i.id).toBeLessThanOrEqual(geometry.section.right + 0.5);
        }
        for (const el of geometry.paragraphs) {
          expect(el.height, el.text).toBeGreaterThan(10);
          expect(el.left, el.text).toBeGreaterThanOrEqual(geometry.section.left - 0.5);
          expect(el.right, el.text).toBeLessThanOrEqual(geometry.section.right + 0.5);
        }
        // The two work-in-hand fields come first, above the in-progress ones, one under the other.
        const [handAgent, handCompany] = geometry.inputs;
        expect(handAgent!.id).toBe("#hand-agent");
        expect(handAgent!.left).toBe(handCompany!.left);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
