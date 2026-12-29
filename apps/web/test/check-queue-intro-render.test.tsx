import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-1503: Settings → Server and runner → Checks lost its "Who runs the checks" choice (legacy or the server queue); one
// plain line now says what the queue does. This mounts the real Limits page in Chromium at the owner's sizes and checks
// the section has no radio buttons, the line sits under the heading and above "Checks at once", and nothing in it runs
// past the window. The page loads the real styles.css (Vite); the line's colour is read against its .muted rule to prove
// it. With BOSSMAN_SCRATCH set it saves a screenshot per size. Skipped, not failed, where no browser or Vite is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const out = process.env.BOSSMAN_SCRATCH;
const api = {
  ...API,
  "/api/settings/check-queue": { slots: 2, effectiveSlots: 2, runnerSlotsReported: null, maxSlots: 4, defaultSlots: 1, runnersTooOld: [], train: false, runnersTooOldForTrain: [], workers: [] },
  "/api/settings/check-workers/stats": [],
  "/api/run-limits": { instance: 4, company: 2, background: 1, defaults: { instance: 4, company: 2, background: 1 } },
  "/api/wip-limits": { agent: 2, company: null, defaultAgent: 2 },
  "/api/work-in-hand-limits": { agent: 4, company: 40, kept: 3, defaults: { agent: 4, company: 40, kept: 3 } },
  "/api/host-facts": { hostName: null, reportedAt: null, ownerFacts: [], facts: {} },
};

const PROFILES = [
  { name: "phone-390", width: 390, height: 800, touch: true, ratio: 2 },
  { name: "brave-1667", width: 1667, height: 724, touch: true, ratio: 1 },
  { name: "safari-1550", width: 1550, height: 1000, touch: false, ratio: 1 },
];

describe.skipIf(!can)("Settings → Checks without the legacy choice (BOS-1503, real page)", () => {
  it("styles.css still styles a muted line with --muted", () => {
    expect(css).toMatch(/\.muted \{ color: var\(--muted\)/);
  });

  for (const p of PROFILES) {
    it(`${p.name}: no mode choice, the line sits between the heading and the slots, and fits the window`, async () => {
      const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: p.ratio, hasTouch: p.touch, isMobile: p.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#settings/c1/limits`, { waitUntil: "networkidle" });
        await page.waitForSelector("[data-testid=check-queue-intro]", { timeout: 15_000 }).catch(async (e: Error) => {
          throw new Error(`${e.message}; body: ${(await page.innerText("body")).slice(0, 400)}`);
        });
        const facts = await page.evaluate(() => {
          const heading = document.getElementById("check-queue-h")!;
          const section = heading.closest("section") ?? heading.parentElement!;
          const intro = document.querySelector<HTMLElement>("[data-testid=check-queue-intro]")!;
          const slots = document.querySelector<HTMLElement>("label[for=check-slots]")!;
          const box = (el: Element) => el.getBoundingClientRect();
          const muted = getComputedStyle(document.documentElement).getPropertyValue("--muted").trim();
          const probe = document.createElement("span");
          probe.style.color = muted;
          document.body.appendChild(probe);
          const mutedRgb = getComputedStyle(probe).color;
          probe.remove();
          return {
            radios: section.querySelectorAll("input[type=radio]").length,
            legacyText: /legacy|Each agent runs its own/i.test(section.textContent ?? ""),
            headingBottom: box(heading).bottom,
            intro: { top: box(intro).top, bottom: box(intro).bottom, left: box(intro).left, right: box(intro).right, height: box(intro).height },
            slotsTop: box(slots).top,
            introColor: getComputedStyle(intro).color,
            mutedRgb,
            pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(facts.radios).toBe(0);
        expect(facts.legacyText).toBe(false);
        // Under the heading, above "Checks at once", and on screen with some height (not collapsed).
        expect(facts.intro.top).toBeGreaterThanOrEqual(facts.headingBottom);
        expect(facts.intro.bottom).toBeLessThanOrEqual(facts.slotsTop);
        expect(facts.intro.height).toBeGreaterThan(0);
        expect(facts.intro.left).toBeGreaterThanOrEqual(0);
        expect(facts.intro.right).toBeLessThanOrEqual(p.width);
        // The line wraps: the page is no wider than the window because of it.
        expect(facts.pageOverflow).toBeLessThanOrEqual(0);
        // styles.css's .muted rule is in force on the line.
        expect(facts.introColor).toBe(facts.mutedRgb);
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.locator("#check-queue-h").locator("xpath=ancestor::section[1]").screenshot({ path: path.join(out, `check-queue-intro-${p.name}.png`) });
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
