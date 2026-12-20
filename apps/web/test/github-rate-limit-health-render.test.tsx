import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { contentEdgeProblems } from "./content-edge";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-4319: Settings → Updates → Server health shows when Boss Man is waiting on a GitHub rate-limit refusal
// and until when. This mounts the real page with styles.css in headless Chromium at the owner's device widths
// (1667 px Brave, 1550 px Safari) plus 390 px phone, verifies geometry and content-edge padding with both a normal
// wait and a long multi-repo wait (no horizontal overflow), and checks the line is hidden when no wait is active.
// Skipped, not failed, where no browser is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const GB = 1024 ** 3;
const BASE_HEALTH = {
  disk: { freeBytes: 42 * GB, totalBytes: 100 * GB, freePercent: 42 },
  database: { bytes: 512 * 1024 ** 2, dayAgoBytes: 500 * 1024 ** 2, weekAgoBytes: 450 * 1024 ** 2, growthPercent7d: 14 },
  limits: { statementTimeouts: 0, poolFull: 0 },
  slowQueries: [],
  warnings: [],
};

const PROFILES = [
  { name: "phone-390", width: 390, height: 844, touch: true, ratio: 2 },
  { name: "safari-1550", width: 1550, height: 1000, touch: false, ratio: 2 },
  { name: "brave-1667", width: 1667, height: 724, touch: true, ratio: 1 },
];

describe.skipIf(!can)("Settings → Updates → Server health: GitHub rate-limit wait (BOS-4319, real page)", () => {
  it("styles.css still styles the card layout cleanly", () => {
    expect(css).toMatch(/\.muted \{ color: var\(--muted\)/);
  });

  it("hides the GitHub wait line when no wait is active", async () => {
    const page = await browser!.newPage({ viewport: { width: 1550, height: 1000 }, deviceScaleFactor: 1 });
    try {
      await stubApi(page, { ...API, "/api/data-health": { ...BASE_HEALTH, githubRateLimits: [] } });
      await page.goto(`${server!.resolvedUrls.local[0]}#settings/c1/updates`, { waitUntil: "networkidle" });
      await page.waitForSelector("[data-testid=health-disk]", { timeout: 15_000 });
      expect(await page.locator("[data-testid=health-github-rate-limit]").count()).toBe(0);
    } finally {
      await page.close();
    }
  }, 60_000);

  for (const p of PROFILES) {
    it(`${p.name}: shows waiting on GitHub and until when inside the Server health card with clean padding and no overflow`, async () => {
      const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: p.ratio, hasTouch: p.touch, isMobile: p.touch });
      try {
        await stubApi(page, {
          ...API,
          "/api/data-health": {
            ...BASE_HEALTH,
            githubRateLimits: [
              { repo: "example/app", until: "2026-12-17T10:15:00.000Z", tokenName: "GIT_CI_TOKEN", status: 429 },
              { repo: `example/${"x".repeat(60)}`, until: "2026-12-17T10:25:00.000Z", tokenName: "GIT_TOKEN", status: 403 },
            ],
          },
        });
        await page.goto(`${server!.resolvedUrls.local[0]}#settings/c1/updates`, { waitUntil: "networkidle" });
        await page.waitForSelector("[data-testid=health-github-rate-limit]", { timeout: 15_000 });
        const facts = await page.evaluate(() => {
          const box = (el: Element) => el.getBoundingClientRect();
          const section = document.getElementById("server-health-h")!.closest("section")!;
          const line = document.querySelector<HTMLElement>("[data-testid=health-github-rate-limit]")!;
          const disk = document.querySelector<HTMLElement>("[data-testid=health-disk]")!;
          return {
            text: line.textContent ?? "",
            section: { left: box(section).left, right: box(section).right },
            line: { left: box(line).left, right: box(line).right, top: box(line).top, bottom: box(line).bottom, height: box(line).height },
            diskTop: box(disk).top,
            pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(facts.text).toContain("Waiting on GitHub");
        expect(facts.text).toContain("example/app");
        expect(facts.text).toContain("2026-12-17 10:15 UTC");
        expect(facts.text).toContain("2026-12-17 10:25 UTC");
        expect(facts.line.height).toBeGreaterThan(0);
        expect(facts.line.bottom).toBeLessThanOrEqual(facts.diskTop + 1);
        expect(facts.line.left).toBeGreaterThanOrEqual(facts.section.left);
        expect(facts.line.right).toBeLessThanOrEqual(facts.section.right + 1);
        expect(facts.line.right).toBeLessThanOrEqual(p.width);
        expect(facts.pageOverflow).toBeLessThanOrEqual(0);
        const edgeProblems = await page.evaluate(contentEdgeProblems, { boxSelector: "#server-health-h ~ ul" });
        expect(edgeProblems).toEqual([]);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
