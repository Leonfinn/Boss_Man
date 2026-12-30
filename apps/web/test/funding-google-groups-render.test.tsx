import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";

// BOS-4098: Google subscription card shows Gemini models, Claude and GPT models, and any unknown future group
// with their own bars, reset times (or "Not used yet" for 1970 / unstarted windows), pace lines, default-on
// hold checkboxes, and an all-models / per-group 7-day tokens line. Renders the real SourceCard with the real
// styles.css in headless Chromium at the owner's two devices (Safari 1550×1611, Brave foldable 1667×724) and
// a 390 px phone, checking text and geometry (visibility, no overlap, nothing running off the card).
// Skipped, not failed, where no browser is installed (the merge gate supplies one).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const tokens = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  total: input + output + cacheRead + cacheWrite,
});

const futureFiveHour = new Date(Date.now() + 4 * 3_600_000).toISOString();
const futureWeekly = new Date(Date.now() + 5 * 86_400_000).toISOString();
const observed = new Date().toISOString();
const today = observed.slice(0, 10);

const geminiTok = tokens(12_000, 6_000, 180_000, 12_000);
const claudeTok = tokens(8_000, 4_000, 90_000, 8_000);
const totalTok = tokens(
  geminiTok.input + claudeTok.input,
  geminiTok.output + claudeTok.output,
  geminiTok.cacheRead + claudeTok.cacheRead,
  geminiTok.cacheWrite + claudeTok.cacheWrite,
);

const status: FundingStatus = {
  source: {
    id: "g1",
    name: "Google AI Pro",
    kind: "subscription",
    provider: "google",
    monthlyGrantMicros: null,
    signinState: "signed_in",
    signinCheckedAt: observed,
    quotaHoldAt: 0.95,
    quotaOverage: "pause",
    quotaDisabledWindows: [],
  },
  credit: null,
  quota: [
    { window: "gemini.five_hour", utilization: 0.08, resetsAt: futureFiveHour, status: null, overageInUse: false, observedAt: observed },
    { window: "gemini.weekly", utilization: 0.36, resetsAt: futureWeekly, status: null, overageInUse: false, observedAt: observed },
    { window: "partner.five_hour", utilization: 0, resetsAt: null, status: null, overageInUse: false, observedAt: observed },
    { window: "partner.weekly", utilization: 0, resetsAt: "1970-01-01T00:00:00Z", status: null, overageInUse: false, observedAt: observed },
    { window: "mistral_models.weekly", utilization: 0.2, resetsAt: futureWeekly, status: null, overageInUse: false, observedAt: observed },
  ],
  windowsSeen: ["gemini.five_hour", "gemini.weekly", "partner.five_hour", "partner.weekly", "mistral_models.weekly"],
  forecasts: {
    "gemini.weekly": {
      utilization: 0.36,
      resetsAt: futureWeekly,
      perHour: 0.004,
      runsOutPerHour: 0.004,
      runsOutAt: new Date(Date.now() + 160 * 3_600_000).toISOString(),
      beforeReset: false,
    },
    "partner.five_hour": {
      utilization: 0,
      resetsAt: null,
      perHour: 0,
      runsOutPerHour: null,
      runsOutAt: null,
      beforeReset: false,
    },
  },
  daily: [{ day: today, runs: 7, tokens: totalTok, inputTokens: totalTok.input, outputTokens: totalTok.output, costMicros: 0 }],
  byGroup: [
    { group: "gemini", label: "Gemini models", runs: 4, tokens: geminiTok },
    { group: "partner", label: "Claude and GPT models", runs: 3, tokens: claudeTok },
  ],
  timeZone: "Europe/London",
  totalSpentMicros: 0,
  coverage: "boss_man_runs_only",
};

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="grid-cards">${renderToStaticMarkup(<SourceCard s={status} />)}</div></main></body></html>`;

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
  close: () => Promise<void>;
};

async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `funding-google-groups-${name}.png`) : null);

const read = () => {
  const card = document.querySelector(".source-card") as HTMLElement;
  const box = card.getBoundingClientRect();
  const inside = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
  };
  // First measure the at-a-glance card with folds in their default closed state (BOS-4144).
  const closedText = card.innerText;
  const closedOverflow = card.scrollWidth - card.clientWidth;
  // Only the allowance bars: the ones whose row names a model group's limit.
  const bars = [...card.querySelectorAll(".bar")].filter((b) => /models: (5-hour window|this week)/.test(b.previousElementSibling?.textContent ?? ""));
  const barBoxes = bars.map((b) => b.getBoundingClientRect());
  const barOverlap = barBoxes.some((r, i) => i > 0 && r.top < barBoxes[i - 1]!.bottom - 0.5);
  const barsInside = bars.every(inside);
  const tokenLinesInside = [...card.querySelectorAll(".card-tokens > span")].every(inside);
  const notUsedCount = [...card.querySelectorAll("span")].filter((s) => s.textContent?.trim() === "Not used yet").length;

  // Then open folds (including "Hold settings") to measure the per-group hold switches inside the card.
  for (const d of card.querySelectorAll("details")) (d as HTMLDetailsElement).open = true;
  const openBox = card.getBoundingClientRect();
  const insideOpen = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= openBox.left - 0.5 && r.right <= openBox.right + 0.5;
  };
  const holdRows = [...card.querySelectorAll("label.window-hold")];
  const holdBoxes = holdRows.map((l) => l.getBoundingClientRect());
  const holdOverlap = holdBoxes.some((r, i) => i > 0 && r.top < holdBoxes[i - 1]!.bottom - 0.5);
  return {
    pageWidth: innerWidth,
    pageOverflow: document.documentElement.scrollWidth - innerWidth,
    text: closedText,
    openText: card.innerText,
    overflow: Math.max(closedOverflow, card.scrollWidth - card.clientWidth),
    barCount: bars.length,
    barsInside,
    barOverlap,
    holdCount: holdRows.length,
    holdInside: holdRows.every(insideOpen),
    holdOverlap,
    holdChecked: holdRows.map((l) => (l.querySelector('input[type="checkbox"]') as HTMLInputElement).checked),
    tokenLinesInside,
    notUsedCount,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Google funding card with Gemini, Claude & GPT, and future groups in a real browser (BOS-4098)", () => {
  for (const d of devices) {
    it(`${d.name}: shows every group's bars, Not used yet, default-on hold switches and per-group tokens inside the card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);

        // Laid out at the device's own width, not the 980 px a phone uses for a page with no viewport tag.
        expect(got.pageWidth).toBe(d.viewport.width);
        expect(got.pageOverflow).toBeLessThanOrEqual(0);
        expect(got.text).toContain("Gemini models: 5-hour window");
        expect(got.text).toContain("Gemini models: this week");
        expect(got.text).toContain("Claude and GPT models: 5-hour window");
        expect(got.text).toContain("Claude and GPT models: this week");
        expect(got.text).toContain("Mistral models: this week");
        expect(got.text).toContain("won't run out before then");
        expect(got.text).toContain("tokens in the last 7 days across all models");
        expect(got.text).toContain("By model group: Gemini models: 210k tokens (4 runs) · Claude and GPT models: 110k tokens (3 runs)");
        expect(got.notUsedCount).toBe(2);
        expect(got.openText).not.toMatch(/1970/);
        expect(got.openText).not.toMatch(/not rising at the moment/i);

        expect(got.barCount).toBe(5);
        expect(got.barsInside).toBe(true);
        expect(got.barOverlap).toBe(false);
        expect(got.holdCount).toBe(5);
        expect(got.holdInside).toBe(true);
        expect(got.holdOverlap).toBe(false);
        expect(got.holdChecked.every(Boolean)).toBe(true);
        expect(got.tokenLinesInside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);

        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
