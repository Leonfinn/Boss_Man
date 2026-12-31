// @vitest-environment node
// BOS-4379: the Roadmap feature cards show ticket progress by stage, including approved work held behind
// merge-check fixes, and still say "Not started" only when no ticket has a branch or a run. Rendered on the
// real page with the real styles.css in Chromium and WebKit at laptop and phone width, looping every wording
// value and checking the text, the milestone list, the content edge and that nothing runs off the screen.
// Skipped, not failed, where a browser or Vite is not installed.
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Browser } from "./real-page";
import { contentEdgeProblems } from "./content-edge";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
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

type Progress = {
  total: number;
  done: number;
  approved: number;
  checking: number;
  inReview: number;
  blocked: number;
  building: number;
  merged: number;
  notStarted: number;
  held?: string | null;
};
const empty: Omit<Progress, "total"> = { done: 0, approved: 0, checking: 0, inReview: 0, blocked: 0, building: 0, merged: 0, notStarted: 0 };
const prog = (extra: Partial<Progress>): Progress => {
  const p = { ...empty, ...extra };
  return { ...p, total: extra.total ?? p.done + p.approved + p.checking + p.inReview + p.blocked + p.building + p.merged + p.notStarted };
};

const holdPhrases = [
  "held behind the merge-check fixes",
  "held behind BOS-12345",
  "held behind other work",
  "held for your sign-off",
  "held by a card",
  "held while GitHub CI is paused",
  "held by a reviewer",
  "held for its GitHub CI",
  "held for its quick check",
  "held for the release window",
];
const longTitle = "x".repeat(60);
const longSentence = "A feature title long enough to wrap onto several lines in a narrow phone card";
const coherenceProgress = prog({ approved: 1, building: 1, held: "held behind the merge-check fixes" });
const allStages = prog({ approved: 2, checking: 1, inReview: 1, blocked: 1, building: 1, merged: 1, notStarted: 1, done: 1, held: "held while GitHub CI is paused" });

type FeatureCase = { title: string; progress: Progress; line: string; milestone?: { title: string; progress: Progress } };
const cases: FeatureCase[] = [
  { title: "Coherence4", progress: coherenceProgress, line: "1 approved, waiting to merge · held behind the merge-check fixes · 1 being built · 0 of 2 done", milestone: { title: "Week 1", progress: coherenceProgress } },
  {
    title: "Efficiency3",
    progress: allStages,
    line: "2 approved, waiting to merge · held while GitHub CI is paused · 1 being checked · 1 in review · 1 blocked · 1 being built · 1 merged, being checked live · 1 not started · 1 of 9 done",
  },
  {
    title: longTitle,
    progress: prog({ approved: 1, building: 1, held: "held behind BOS-12345" }),
    line: "1 approved, waiting to merge · held behind BOS-12345 · 1 being built · 0 of 2 done",
    milestone: { title: "Week 1", progress: prog({ approved: 1, building: 1, held: "held behind BOS-12345" }) },
  },
  {
    title: longSentence,
    progress: prog({ inReview: 1, building: 1 }),
    line: "1 in review · 1 being built · 0 of 2 done",
  },
  ...holdPhrases.slice(2).map((held, i) => ({
    title: `Held phrase ${i + 1}`,
    progress: prog({ approved: 1, building: 1, held }),
    line: `1 approved, waiting to merge · ${held} · 1 being built · 0 of 2 done`,
  })),
];
const notStartedProgress = prog({ notStarted: 2 });
const feature = (id: string, title: string, column: string, progress: Progress, milestones: unknown[] = []) => ({
  id,
  title,
  status: "planned",
  rank: null,
  horizon: null,
  column,
  priority: 2,
  releasedAt: null,
  objective: { id: "o1", title: "Coherence and Efficiency", priority: 1 },
  publicSummary: null,
  showPublicly: false,
  tickets: { total: progress.total, done: progress.done },
  progress,
  milestones,
});
const api: Record<string, unknown> = {
  ...API,
  "/api/roadmap": [{ id: "c1", name: "App Co", objectives: [] }],
  "/api/roadmap/features": [
    {
      id: "c1",
      name: "App Co",
      features: [
        ...cases.map((c, i) =>
          feature(`f${i}`, c.title, "now", c.progress, c.milestone ? [{ id: `m${i}`, title: c.milestone.title, targetDate: "2026-12-31", pinned: null, progress: c.milestone.progress }] : []),
        ),
        feature("f-not-started", "Ideas", "later", notStartedProgress),
      ],
    },
  ],
};

const PROFILES = [
  { name: "laptop-1550", width: 1550, height: 1611 },
  { name: "foldable-1667x724", width: 1667, height: 724, hasTouch: true },
  { name: "phone-390", width: 390, height: 844 },
];

async function check(browser: Browser, engine: string, p: (typeof PROFILES)[number]) {
  const page = await browser.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: 2, hasTouch: p.hasTouch ?? p.width < 600, isMobile: p.width < 600 });
  try {
    await stubApi(page, api);
    await page.goto(`${server!.resolvedUrls.local[0]}#roadmap/features`, { waitUntil: "networkidle", timeout: 60_000 });
    const card = page.locator("li.rm-card", { hasText: "Coherence4" });
    await card.waitFor({ timeout: 30_000 });
    expect(css).toContain(".rm-milestones .rm-progress");

    for (const c of cases) {
      const one = page.locator("li.rm-card", { hasText: c.title });
      expect(await one.locator(".rm-card-progress").innerText()).toBe(c.line);
      const box = await one.locator(".rm-card-progress").boundingBox();
      const cardBox = await one.boundingBox();
      expect(box).not.toBeNull();
      expect(cardBox).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(cardBox!.x - 0.5);
      expect(box!.x + box!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1);
      expect(box!.x + box!.width).toBeLessThanOrEqual(p.width + 1);
      expect(box!.y + box!.height).toBeLessThanOrEqual(cardBox!.y + cardBox!.height + 1);
    }
    const ideas = page.locator("li.rm-card", { hasText: "Ideas" });
    expect(await ideas.locator(".rm-card-progress").innerText()).toBe("Not started");

    // Unfold Coherence4's milestone list: the same wording shows there.
    await card.getByRole("button", { name: "Show milestones for Coherence4" }).click();
    const milestoneLine = card.locator(".rm-progress");
    await milestoneLine.waitFor({ timeout: 15_000 });
    expect(await milestoneLine.innerText()).toBe(cases[0]!.line);
    const milestoneBox = await milestoneLine.boundingBox();
    const coherenceBox = await card.boundingBox();
    expect(milestoneBox).not.toBeNull();
    expect(milestoneBox!.x + milestoneBox!.width).toBeLessThanOrEqual(coherenceBox!.x + coherenceBox!.width + 1);
    expect(milestoneBox!.x + milestoneBox!.width).toBeLessThanOrEqual(p.width + 1);

    // Every card's text stays inside its padding, and the page doesn't scroll sideways.
    expect(await page.evaluate(contentEdgeProblems, { boxSelector: "li.rm-card" })).toEqual([]);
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
  for (const p of PROFILES) it(`Chromium ${p.name}: counts stages, names holds and keeps every wording inside its card`, async () => check(chromium!, "chromium", p), 90_000);
});

describe.skipIf(!webkit || !server)("Roadmap progress by stage in WebKit (BOS-4379)", () => {
  for (const p of PROFILES) it(`WebKit ${p.name}: counts stages, names holds and keeps every wording inside its card`, async () => check(webkit!, "webkit", p), 90_000);
});
