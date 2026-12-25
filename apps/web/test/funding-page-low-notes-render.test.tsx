// @vitest-environment node
// BOS-4508 / BOS-4618 review: renders the real Settings → Funding page (Vite in-process, real app and stylesheet) with an
// Ollama source in the week of a store-counted runner, where all three low-run notes appear (last-call-only, fallback
// beyond the title call, and title-call-only). Checks on the real page, in Chrome and Safari's engine (WebKit), at
// laptop (1550) and phone (390) width, that all three notes are in the card, stay inside its edges and are visible
// together when scrolled to, with nothing off-screen or scrolling sideways. Saves the page screenshots to BOSSMAN_SCRATCH.
// Skipped, not failed, where the browser or Vite is not installed.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? path.join(scratch, `bos-4618-funding-page-${name}.png`) : null);

const tokens = (total: number, input: number, output: number, cacheRead: number, cacheWrite: number) => ({ total, input, output, cacheRead, cacheWrite });
const day = (d: string, runs: number, total: number) => ({
  day: d,
  runs,
  tokens: tokens(total, Math.round(total * 0.03), Math.round(total * 0.025), Math.round(total * 0.925), Math.round(total * 0.02)),
  inputTokens: Math.round(total * 0.03),
  outputTokens: Math.round(total * 0.025),
  costMicros: 0,
});
const source = { id: "s-ollama", name: "Ollama Cloud", kind: "subscription", provider: "ollama", monthlyGrantMicros: null };
const status = {
  source,
  credit: null,
  quota: [],
  windowsSeen: [],
  forecasts: {},
  providerQuota: null,
  daily: [day("2026-12-06", 22, 120000), day("2026-12-07", 40, 210000), day("2026-12-08", 12, 60000), day("2026-12-09", 30, 150000), day("2026-12-10", 26, 130000), day("2026-12-11", 36, 185000)],
  timeZone: "UTC",
  notRecorded: { runs: 2, tokens: tokens(3000, 1000, 500, 1500, 0) },
  byCompany: [{ companyId: "c1", name: "Boss Man Co", runs: 160, tokens: tokens(850000, 26000, 18000, 790000, 16000), costMicros: 0 }],
  whoUsedIt: {
    days: 7,
    totalTokens: tokens(855000, 26800, 18200, 793900, 16100),
    totalMicros: 0,
    agents: [
      { id: "a1", name: "Zippy - Developer", tokens: tokens(600000, 19000, 13000, 555000, 13000), costMicros: 0, share: 0.7, engagement: false },
      { id: "a2", name: "Rex - Code Reviewer", tokens: tokens(200000, 6000, 4000, 187000, 3000), costMicros: 0, share: 0.23, engagement: false },
    ],
    agentsOthers: { tokens: tokens(55000, 1800, 1200, 51000, 1000), costMicros: 0, share: 0.07, count: 3 },
    projects: [{ id: "p1", name: "Development", company: "Boss Man Co", tokens: tokens(800000, 25000, 17000, 742000, 16000), costMicros: 0, share: 0.93, engagement: false }],
  },
  weeks: [],
  totalSpentMicros: 8900000,
  coverage: "boss_man_runs_only",
  unpricedRuns: { runs: 0, models: [], tokens: 0 },
  incompleteSince: "2026-12-07T08:00:00.000Z",
  incompleteUntil: "2026-12-08T08:00:00.000Z",
  fallbackLowSince: "2026-12-09T08:00:00.000Z",
  fallbackLowUntil: "2026-12-10T08:00:00.000Z",
  titleCallLowSince: "2026-12-10T08:00:00.000Z",
  titleCallLowUntil: "2026-12-11T08:00:00.000Z",
};
const api = {
  ...API,
  "/api/companies/c1/projects": [],
  "/api/funding-sources": [source],
  "/api/funding-sources/s-ollama/status": status,
  "/api/budgets": [],
  "/api/health": { role: "leader", version: "1.2.0", commit: "aaaaaaaaaaaa", colour: null, startedAt: "2026-12-23T00:00:00Z" },
  "/api/bluegreen": { enabled: false },
  "/api/self-deploy": { enabled: false },
  "/api/kill-switch": { paused: false },
  "/api/runner-report": { live: [], update: null },
  "/api/release-watch": { active: false },
};

const chrome = await launch();
const webkit = await launch({ engine: "webkit" });
const vite = chrome ? await startVite() : null;
afterAll(async () => {
  await chrome?.close();
  await webkit?.close();
  await vite?.close();
});

const devices = [
  { name: "desktop-1550", viewport: { width: 1550, height: 1000 }, deviceScaleFactor: 2, touch: false },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, touch: true },
];

const gather = () => {
  const card = document.querySelector("section.source-card") as HTMLElement | null;
  const cardBox = card?.getBoundingClientRect();
  const lines = [...document.querySelectorAll("span")].filter((el) => (el.textContent ?? "").includes("Some OpenCode 1.x runs"));
  const boxes = lines.map((el) => el.getBoundingClientRect());
  const top = boxes.length ? Math.min(...boxes.map((b) => b.top)) : 0;
  const bottom = boxes.length ? Math.max(...boxes.map((b) => b.bottom)) : 0;
  window.scrollTo(0, Math.max(0, window.scrollY + (top + bottom) / 2 - window.innerHeight / 2));
  const after = lines.map((el) => {
    const r = el.getBoundingClientRect();
    return {
      text: el.textContent ?? "",
      visible: r.top >= 0 && r.bottom <= window.innerHeight && r.width > 0 && r.height > 0,
      inside: !!cardBox && r.left >= cardBox.left - 0.5 && r.right <= cardBox.right + 0.5,
    };
  });
  return {
    lines: after,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

for (const { name: engine, browser: b } of [{ name: "chrome", browser: chrome }, { name: "webkit", browser: webkit }]) {
  describe.skipIf(!b || !vite)(`Funding page shows all three low-run notes in ${engine} (BOS-4508, BOS-4618)`, () => {
    it("is styled by the real stylesheet, so the page screenshots reflect what a person sees", () => {
      expect(styles).toMatch(/\.source-card\s*\{/);
    });
    for (const d of devices) {
      it(`${d.name}: all three notes are on the Funding page, inside the card and visible together`, async () => {
        const page = await b!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.touch, isMobile: d.touch });
        try {
          await stubApi(page, api);
          await page.goto(`${vite!.resolvedUrls.local[0]}#/settings/c1/funding`, { waitUntil: "domcontentloaded", timeout: 60_000 });
          try {
            await page.waitForFunction(() => (document.body.innerText.match(/Some OpenCode 1\.x runs/g) ?? []).length === 3, null, { timeout: 45_000 });
          } catch (e) {
            const text = await page.evaluate(() => document.body.innerText.slice(0, 1500)).catch(() => "");
            throw new Error(`${(e as Error).message}\nPage text: ${text}`);
          }
          const got = await page.evaluate(gather);
          expect(got.lines).toHaveLength(3);
          expect(got.lines[0]!.text).toContain("recorded only the last model call");
          expect(got.lines[0]!.text).toContain("the small call OpenCode makes to name a new session");
          expect(got.lines[1]!.text).toContain("read low by more than the one title call");
          expect(got.lines[1]!.text).toContain("fell back to the last model call");
          expect(got.lines[2]!.text).toContain("were counted from OpenCode's own session store");
          expect(got.lines[2]!.text).toContain("normally read low only by that one small title call per session");
          for (const line of got.lines) {
            expect(line.visible, "the note is visible in the viewport").toBe(true);
            expect(line.inside, "the note stays inside the card").toBe(true);
          }
          expect(got.overflow, "the page doesn't scroll sideways").toBeLessThanOrEqual(1);
          await page.waitForTimeout(200);
          const file = await shotPath(`${engine}-${d.name}`);
          if (file) await page.screenshot({ path: file });
        } finally {
          await page.close();
        }
      }, 60_000);
    }
  });
}
