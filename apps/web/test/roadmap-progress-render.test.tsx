// @vitest-environment node
// BOS-4379: the Roadmap feature cards show ticket progress by stage, including approved work held behind
// merge-check fixes, and still say "Not started" only when no ticket has a branch or a run. Rendered on the
// real page in Chromium and WebKit at laptop and phone width, checking the text, the milestone list and
// that nothing runs off the screen. Skipped, not failed, where a browser or Vite is not installed.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Browser } from "./real-page";

const chromium = await launch();
const server = chromium ? await startVite() : null;
const out = process.env.BOSSMAN_SCRATCH;

async function launchWebkit(): Promise<Browser | null> {
  let webkit: Browser;
  try {
    webkit = (createRequire(import.meta.url)("playwright") as { webkit: Browser }).webkit;
  } catch {
    return null;
  }
  try {
    return await (webkit as unknown as { launch: () => Promise<Browser> }).launch();
  } catch {
    return null;
  }
}
const webkit = server ? await launchWebkit() : null;

afterAll(async () => {
  await chromium?.close();
  await webkit?.close();
  await server?.close();
});

const empty = { done: 0, approved: 0, checking: 0, inReview: 0, blocked: 0, building: 0, merged: 0, notStarted: 0 };
const progress = { ...empty, total: 2, approved: 1, building: 1, held: "held behind the merge-check fixes" };
const feature = (id: string, title: string, column: string, extra: object = {}) => ({
  id, title, status: "planned", rank: null, horizon: null, column, priority: 2, releasedAt: null, objective: { id: "o1", title: "Coherence and Efficiency", priority: 1 },
  publicSummary: null, showPublicly: false, tickets: { total: 2, done: 0 }, progress, milestones: [], ...extra,
});
const api: Record<string, unknown> = {
  ...API,
  "/api/roadmap": [{ id: "c1", name: "App Co", objectives: [] }],
  "/api/roadmap/features": [
    {
      id: "c1",
      name: "App Co",
      features: [
        feature("f1", "Coherence4", "now", { rank: 1, milestones: [{ id: "m1", title: "Week 1", targetDate: "2026-12-31", pinned: null, progress }] }),
        feature("f2", "Ideas", "later", { rank: 2, progress: { ...empty, total: 2, notStarted: 2 } }),
      ],
    },
  ],
};
const LINE = "1 approved, waiting to merge · held behind the merge-check fixes · 1 being built · 0 of 2 done";

const PROFILES = [
  { name: "laptop-1550", width: 1550, height: 1611 },
  { name: "phone-390", width: 390, height: 844 },
];

async function check(browser: Browser, engine: string, p: (typeof PROFILES)[number]) {
  const page = await browser.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: 2, hasTouch: p.width < 600, isMobile: p.width < 600 });
  try {
    await stubApi(page, api);
    await page.goto(`${server!.resolvedUrls.local[0]}#roadmap/features`, { waitUntil: "networkidle", timeout: 60_000 });
    const card = page.locator("li.rm-card", { hasText: "Coherence4" });
    await card.waitFor({ timeout: 30_000 });
    expect(await card.locator(".rm-card-progress").innerText()).toBe(LINE);
    const ideas = page.locator("li.rm-card", { hasText: "Ideas" });
    expect(await ideas.locator(".rm-card-progress").innerText()).toBe("Not started");
    // Unfold the feature's milestone list: the same wording shows there.
    await card.getByRole("button", { name: "Show milestones for Coherence4" }).click();
    const milestoneLine = card.locator(".rm-progress");
    await milestoneLine.waitFor({ timeout: 15_000 });
    expect(await milestoneLine.innerText()).toBe(LINE);
    // The progress text stays inside its card, and the page doesn't scroll sideways.
    const box = await milestoneLine.boundingBox();
    const cardBox = await card.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1);
    expect(box!.x + box!.width).toBeLessThanOrEqual(p.width + 1);
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(sideways).toBeLessThanOrEqual(1);
    if (out) {
      mkdirSync(path.join(out, "shots"), { recursive: true });
      await page.screenshot({ path: path.join(out, "shots", `roadmap-progress-${engine}-${p.name}.png`), fullPage: true });
    }
  } finally {
    await page.close();
  }
}

describe.skipIf(!chromium || !server)("Roadmap progress by stage (BOS-4379)", () => {
  for (const p of PROFILES) it(`Chromium ${p.name}: counts stages, names the hold and keeps Not started for untouched work`, async () => check(chromium!, "chromium", p), 90_000);
});

describe.skipIf(!webkit || !server)("Roadmap progress by stage in WebKit (BOS-4379)", () => {
  for (const p of PROFILES) it(`WebKit ${p.name}: counts stages, names the hold and keeps Not started for untouched work`, async () => check(webkit!, "webkit", p), 90_000);
});
