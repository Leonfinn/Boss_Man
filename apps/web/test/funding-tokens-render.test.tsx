import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";

// A rendering check of a Funding card's token figures (BOS-3425). The card used to show only input + output, so a Claude
// account read ~3k tokens a run when cache reads are more than 99% of them. It now shows the whole four-kind total in
// full with a split, and the per-day chart and by-company row agree. This renders the real SourceCard to markup with the
// real styles.css and reads it in a headless browser at the owner's devices (Safari 1550 wide, the Brave foldable
// 1667x724) and a 390 px phone: the full total and the split are on screen, the by-company row carries the same total,
// and nothing runs off the card. Skipped, not failed, where no browser is installed (the merge gate supplies one).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const tokens = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({ input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite });

const status: FundingStatus = {
  source: { id: "f1", name: "Claude Max 2", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, fallbackRank: 2 },
  credit: null,
  quota: [{ window: "seven_day", utilization: 0.9, resetsAt: "2026-12-08T00:00:00.000Z", status: null, overageInUse: false, observedAt: "2026-12-03T12:00:00.000Z" }],
  windowsSeen: ["seven_day"],
  forecasts: {},
  daily: [{ day: "2026-12-03", runs: 4533, tokens: tokens(1_000_000, 4_000_000, 1_800_000_000, 60_000_000), inputTokens: 1_000_000, outputTokens: 4_000_000, costMicros: 0 }],
  timeZone: "Europe/London",
  byCompany: [{ companyId: "c1", name: "Boss Man Co", runs: 4533, tokens: tokens(1_000_000, 4_000_000, 1_800_000_000, 60_000_000), costMicros: 0 }],
  whoUsedIt: {
    days: 7,
    totalTokens: tokens(1_000_000, 4_000_000, 1_800_000_000, 60_000_000),
    totalMicros: 0,
    agents: [{ id: "a1", name: "Zippy - Developer", tokens: tokens(1_000_000, 4_000_000, 1_800_000_000, 60_000_000), costMicros: 0, share: 1, engagement: false }],
    projects: [{ id: "p1", name: "Development", company: "Boss Man Co", tokens: tokens(1_000_000, 4_000_000, 1_800_000_000, 60_000_000), costMicros: 0, share: 1, engagement: false }],
  },
  weeks: [],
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `funding-tokens-${name}.png`) : null);

/** What the owner sees: the card's texts, and whether anything runs off it. */
const read = () => {
  const card = document.querySelector(".source-card") as HTMLElement | null;
  if (!card) return null;
  // BOS-4144: the by-company row is behind a closed fold now, so open every fold before reading the card's text.
  for (const el of card.querySelectorAll("details")) (el as HTMLDetailsElement).open = true;
  const box = card.getBoundingClientRect();
  const headline = card.querySelector(".card-tokens") as HTMLElement | null;
  const h = headline?.getBoundingClientRect();
  return {
    text: card.innerText,
    overflow: card.scrollWidth - card.clientWidth,
    // The headline and its split stay inside the card's box, never wider than it.
    headlineInside: !h || (h.left >= box.left - 0.5 && h.right <= box.right + 0.5),
    headlineWidth: h ? h.width : 0,
    cardWidth: box.width,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Funding card token figures in a real browser (BOS-3425)", () => {
  for (const d of devices) {
    it(`${d.name}: shows the four-kind total and split, and the by-company row agrees`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = (await page.evaluate(read))!;
        // The whole total (1,865,000,000) is on the card, not the 5M of input + output.
        expect(got.text).toContain("1,865,000,000 (1.9B) tokens in the last 7 days");
        // The split names the cache reads and writes, so the figure can be checked against the plan's usage and price.
        expect(got.text).toContain("cached read");
        expect(got.text).toContain("cached write");
        // The by-company row carries the same total.
        expect(got.text).toContain("1.9B tokens · 4533 runs");
        // Nothing runs off the card, and the headline stays inside it.
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.headlineInside).toBe(true);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
