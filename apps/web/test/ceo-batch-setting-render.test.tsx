import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-3703: Settings → Server and runner → Agents at once gained one number, how many minutes colleagues' notes for the CEO
// are gathered into one CEO run (0 = a run for each, as before). This mounts the real page in Chromium at the owner's sizes
// and checks the field sits after "Background agents at once" and before the Save button, its explanation sits under it and
// runs no wider than the window, a saved change is sent to the server, and a number past 30 disables Save. The page loads
// the real styles.css (Vite). With BOSSMAN_SCRATCH set it saves a screenshot per size. Skipped, not failed, where no browser
// or Vite is installed.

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
  "/api/run-limits": { instance: 4, company: 2, background: 1, defaults: { instance: 4, company: 2, background: 1 }, ceoBatch: { minutes: 5, default: 5, max: 30 } },
  "/api/ceo-batch": { minutes: 5, default: 5, max: 30 },
  "/api/wip-limits": { agent: 2, company: null, defaultAgent: 2 },
  "/api/work-in-hand-limits": { agent: 4, company: 40, kept: 3, defaults: { agent: 4, company: 40, kept: 3 } },
  "/api/host-facts": { hostName: null, reportedAt: null, ownerFacts: [], facts: {} },
};

const PROFILES = [
  { name: "phone-390", width: 390, height: 800, touch: true, ratio: 2 },
  { name: "brave-1667", width: 1667, height: 724, touch: true, ratio: 1 },
  { name: "safari-1550", width: 1550, height: 1000, touch: false, ratio: 1 },
];

describe.skipIf(!can)("Settings → Agents at once: the CEO's batch window (BOS-3703, real page)", () => {
  it("styles.css still styles a muted line with --muted", () => {
    expect(css).toMatch(/\.muted \{ color: var\(--muted\)/);
  });

  for (const p of PROFILES) {
    it(`${p.name}: the field sits between the background limit and Save, its help fits the window, and Save sends the change`, async () => {
      const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: p.ratio, hasTouch: p.touch, isMobile: p.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#settings/c1/limits`, { waitUntil: "networkidle" });
        await page.waitForSelector("#limit-ceo-batch", { timeout: 15_000 }).catch(async (e: Error) => {
          throw new Error(`${e.message}; body: ${(await page.innerText("body")).slice(0, 400)}`);
        });
        const facts = await page.evaluate(() => {
          const box = (el: Element) => el.getBoundingClientRect();
          const label = document.querySelector<HTMLElement>("label[for=limit-ceo-batch]")!;
          const input = document.getElementById("limit-ceo-batch")!;
          const help = document.querySelector<HTMLElement>("[data-testid=ceo-batch-help]")!;
          const background = document.getElementById("limit-background")!;
          const save = Array.from(document.querySelectorAll("button")).find((b) => /^Save/.test(b.textContent ?? ""))!;
          return {
            label: label.textContent,
            background: { bottom: box(background).bottom },
            input: { top: box(input).top, bottom: box(input).bottom, width: box(input).width, height: box(input).height },
            help: { top: box(help).top, bottom: box(help).bottom, left: box(help).left, right: box(help).right },
            saveTop: save ? box(save).top : null,
            pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(facts.label).toBe("Gather colleagues' notes for the CEO for (0 to 30 minutes)");
        // Order down the page: background limit, this field, its help, then Save.
        expect(facts.input.top).toBeGreaterThanOrEqual(facts.background.bottom);
        expect(facts.help.top).toBeGreaterThanOrEqual(facts.input.bottom);
        expect(facts.saveTop).not.toBeNull();
        expect(facts.help.bottom).toBeLessThanOrEqual(facts.saveTop!);
        // The field has a usable size and the help wraps inside the window.
        expect(facts.input.width).toBeGreaterThanOrEqual(60);
        expect(facts.input.height).toBeGreaterThanOrEqual(20);
        expect(facts.help.left).toBeGreaterThanOrEqual(0);
        expect(facts.help.right).toBeLessThanOrEqual(p.width);
        expect(facts.pageOverflow).toBeLessThanOrEqual(0);

        // A number past the top is refused, a valid one is sent to the server.
        await page.fill("#limit-ceo-batch", "31");
        expect(await page.locator("button", { hasText: /^Save/ }).first().isDisabled()).toBe(true);
        await page.fill("#limit-ceo-batch", "12");
        const sent = page.waitForRequest((r: { url: () => string; method: () => string }) => r.url().endsWith("/api/ceo-batch") && r.method() === "PUT", { timeout: 15_000 });
        await page.locator("button", { hasText: /^Save/ }).first().click();
        const req = await sent;
        expect(JSON.parse(req.postData() ?? "{}")).toEqual({ minutes: 12 });
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.locator("#run-limits-h").locator("xpath=ancestor::section[1]").screenshot({ path: path.join(out, `ceo-batch-setting-${p.name}.png`) });
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
