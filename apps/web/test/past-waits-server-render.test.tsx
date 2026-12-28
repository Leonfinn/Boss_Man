import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-4330: Settings → Server and runner → Updates, "Earlier waits for work to finish before an update", lists server update
// holds beside the runner ones. Each must be headed "Server update", say who started it, and end in plain words. This mounts
// the real page (Vite, the real styles.css) in Chromium at the owner's sizes and a phone, opens the fold and measures that the
// long "started by" line wraps inside the panel. Fails on the old code: the row read "Update" with no starter.
// Skipped, not failed, where no browser or Vite is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const REASON = "server update to 996d01a4, started by the owner (alex) with Deploy on the update card for 996d01a4";
const api = {
  ...API,
  "/api/self-deploy": { enabled: true, pending: false, status: null, available: { tip: "aaaaaaa1", deployed: "aaaaaaa1", checkedAt: ago(1), commits: [] }, deployer: { reportedAt: ago(0), late: false } },
  "/api/self-deploy/wait": { on: false },
  "/api/self-deploy/history": [],
  "/api/release-watch": { active: false },
  "/api/runner-report": { live: [], update: null },
  "/api/maintenance": { on: false, last: null },
  "/api/maintenance/history": {
    holds: [
      { id: "s1", startedAt: ago(200), kind: "server", reason: REASON, endedAt: ago(120), endOk: true, endTitle: "The update went live and its trial ended", swapTries: [], events: [{ at: ago(200), text: "Waiting for a quiet machine" }, { at: ago(140), text: "Sent to the host without waiting for a quiet machine" }] },
      { id: "r1", startedAt: ago(600), kind: "update", reason: "runner update", endedAt: ago(580), endOk: true, endTitle: "Runners updated", swapTries: [], events: [] },
    ],
  },
  "/api/run-limits": { instance: 4, company: 2, background: 1, defaults: { instance: 4, company: 2, background: 1 } },
  "/api/host-facts": { hostName: null, reportedAt: null, ownerFacts: [], facts: {} },
};

const PROFILES = [
  { name: "phone-390", width: 390, height: 844, touch: true },
  { name: "brave-1667", width: 1667, height: 724, touch: true },
  { name: "safari-1550", width: 1550, height: 1611, touch: false },
];

describe.skipIf(!can)("Earlier waits: a server update's hold (BOS-4330, real page)", () => {
  it("styles.css still styles a muted line with --muted", () => {
    expect(css).toMatch(/\.muted \{ color: var\(--muted\)/);
  });

  for (const p of PROFILES) {
    it(`${p.name}: the row names the server update and who started it, inside the panel`, async () => {
      const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, hasTouch: p.touch, isMobile: p.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#settings/c1/updates`);
        await page.locator("[data-testid=past-waits] > summary").click({ timeout: 30_000 });
        await page.waitForSelector("[data-testid=past-wait-reason]", { state: "visible", timeout: 15_000 });
        const facts = await page.evaluate(() => {
          const box = document.querySelector<HTMLElement>("[data-testid=past-waits]")!;
          const [srv, run] = [...box.querySelectorAll("li")] as HTMLElement[];
          const why = srv!.querySelector<HTMLElement>("[data-testid=past-wait-reason]")!;
          const b = box.getBoundingClientRect();
          const r = why.getBoundingClientRect();
          return {
            intro: box.querySelector("p")!.textContent,
            server: srv!.textContent,
            why: why.textContent,
            runnerHasReason: !!run!.querySelector("[data-testid=past-wait-reason]"),
            height: r.height,
            inside: r.left >= b.left - 0.5 && r.right <= b.right + 0.5,
            clipped: why.scrollWidth > why.clientWidth,
            pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(facts.intro).toContain("updates itself or a company's runner");
        expect(facts.server).toContain("Server update: The update went live and its trial ended, 2 notes");
        expect(facts.why).toBe("Server update to 996d01a4, started by the owner (alex) with Deploy on the update card for 996d01a4");
        expect(facts.runnerHasReason).toBe(false);
        expect(facts.height).toBeGreaterThan(0);
        expect(facts.inside).toBe(true);
        expect(facts.clipped).toBe(false);
        expect(facts.pageOverflow).toBeLessThanOrEqual(0);
      } finally {
        await page.close();
      }
    }, 90_000);
  }
});
