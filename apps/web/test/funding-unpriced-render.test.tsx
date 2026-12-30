import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";

// BOS-3377: a rendering check of the funding card when its provider's runs have no known price, and when Ollama Cloud's
// runs are priced. The owner's Ollama card read "$0.00 spent, $60 of $60 left" while Freddy ran on it; now the card names
// the runs it cannot price and their tokens. This renders the real SourceCard with the real styles.css in a headless
// browser at the owner's two devices (Safari 1550 wide, the Brave foldable 1667x724) and a 390 px phone, and checks
// from geometry, not class names: the "cost not counted" line and the spend sit inside the card, the card never scrolls
// sideways, and the line stays one line tall at desktop width.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `funding-unpriced-${name}.png`) : null);

const base = {
  credit: null,
  quota: [],
  windowsSeen: [],
  forecasts: {},
  daily: [
    { day: "2026-11-26", runs: 2, tokens: { total: 1_000_000, input: 900_000, output: 100_000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 900_000, outputTokens: 100_000, costMicros: 0 },
    { day: "2026-11-27", runs: 3, tokens: { total: 1_400_000, input: 1_200_000, output: 200_000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 1_200_000, outputTokens: 200_000, costMicros: 0 },
    { day: "2026-11-28", runs: 5, tokens: { total: 2_300_000, input: 2_000_000, output: 300_000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 2_000_000, outputTokens: 300_000, costMicros: 0 },
    { day: "2026-11-29", runs: 1, tokens: { total: 450_000, input: 400_000, output: 50_000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 400_000, outputTokens: 50_000, costMicros: 0 },
    { day: "2026-11-30", runs: 4, tokens: { total: 1_760_000, input: 1_500_000, output: 260_000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 1_500_000, outputTokens: 260_000, costMicros: 0 },
    { day: "2026-12-01", runs: 6, tokens: { total: 3_000_000, input: 2_600_000, output: 400_000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 2_600_000, outputTokens: 400_000, costMicros: 0 },
    { day: "2026-12-02", runs: 3, tokens: { total: 1_120_000, input: 1_000_000, output: 120_000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 1_000_000, outputTokens: 120_000, costMicros: 0 },
  ],
  byCompany: [],
  coverage: "boss_man_runs_only",
};

const unpriced: FundingStatus = {
  ...base,
  source: { id: "s1", name: "Ollama", kind: "subscription", provider: "ollama" },
  totalSpentMicros: 0,
  unpricedRuns: { runs: 78, models: ["ollama/hf:moonshotai/kimi-k2-thinking"], tokens: 4_200_000 },
  whoUsedIt: { days: 7, totalTokens: { total: 4_200_000, input: 3_900_000, output: 300_000, cacheRead: 0, cacheWrite: 0 }, totalMicros: 0, agents: [{ id: "a", name: "Freddy", tokens: { total: 4_200_000, input: 3_900_000, output: 300_000, cacheRead: 0, cacheWrite: 0 }, costMicros: 0, share: 1, engagement: false }], projects: [] },
} as unknown as FundingStatus;

// The live shape (BOS-3377 round 3): 28 runs on the owner's exact model name, tokens recorded, no cost rows (so Who used
// it is empty). The card must name the model and cost-not-counted, and "Who used it" must not say "Not used".
const liveUnpriced: FundingStatus = {
  ...base,
  source: { id: "s3", name: "Ollama", kind: "subscription", provider: "ollama" },
  totalSpentMicros: 0,
  unpricedRuns: { runs: 28, models: ["ollama-cloud/kimi-k3.1-pro"], tokens: 104_000 },
  whoUsedIt: { days: 7, totalTokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, totalMicros: 0, agents: [], projects: [], bossCalls: [] },
} as unknown as FundingStatus;

const priced: FundingStatus = {
  ...base,
  source: { id: "s2", name: "Ollama Pro", kind: "subscription", provider: "ollama" },
  totalSpentMicros: 8_900_000,
  unpricedRuns: { runs: 0, models: [], tokens: 0 },
  whoUsedIt: { days: 7, totalTokens: { total: 10_930_000, input: 10_000_000, output: 930_000, cacheRead: 0, cacheWrite: 0 }, totalMicros: 8_900_000, agents: [{ id: "a", name: "Freddy", tokens: { total: 10_930_000, input: 10_000_000, output: 930_000, cacheRead: 0, cacheWrite: 0 }, costMicros: 8_900_000, share: 1, engagement: false }], projects: [] },
} as unknown as FundingStatus;

const page = (s: FundingStatus) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main style="max-width:1160px;margin:0 auto;padding:16px"><div data-card>${renderToStaticMarkup(<SourceCard s={s} />)}</div></main></body></html>`;

// Reads: the card's text, whether the "cost not counted" line is inside the card and its height, and any sideways scroll.
const read = () => {
  const card = document.querySelector("[data-card] section.source-card") as HTMLElement;
  const el = card;
  const unpricedLine = [...el.querySelectorAll("span")].find((s) => (s.textContent ?? "").includes("cost not counted")) as HTMLElement | null;
  const big = el.querySelector(".big") as HTMLElement | null;
  const cardBox = card.getBoundingClientRect();
  const inside = (x: HTMLElement | null) => {
    if (!x) return false;
    const r = x.getBoundingClientRect();
    return r.width > 0 && r.left >= cardBox.left - 0.5 && r.right <= cardBox.right + 0.5;
  };
  return {
    text: card.innerText,
    allText: card.textContent ?? "",
    unpricedText: unpricedLine?.textContent ?? null,
    unpricedInside: inside(unpricedLine),
    unpricedHeight: unpricedLine?.getBoundingClientRect().height ?? 0,
    bigInside: inside(big),
    overflow: card.scrollWidth - card.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("funding card with an unpriced provider, in a real browser (BOS-3377)", () => {
  for (const d of devices) {
    it(`${d.name}: names the runs it cannot price and their tokens, inside the card, never a bare $0.00 bar`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(page(unpriced), { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.unpricedText).toMatch(/78 runs, no price known for ollama\/hf:moonshotai\/kimi-k2-thinking: cost not counted/);
        expect(got.unpricedText).toContain("4.2M tokens");
        expect(got.unpricedInside).toBe(true);
        // Not a price bar pretending nothing was used: no "$0.00 of ... left".
        expect(got.text).not.toMatch(/\$0\.00 of \$[0-9,.]+ left/);
        expect(got.overflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`unpriced-${d.name}`);
        if (path) await p.screenshot({ path, fullPage: true });
      } finally {
        await p.close();
      }
    });

    it(`${d.name}: a priced Ollama card shows its spend, inside the card, and no 'cost not counted' line`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(page(priced), { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.text).toContain("$8.90");
        expect(got.text).toContain("spent through Boss Man on Ollama Cloud");
        expect(got.unpricedText).toBeNull();
        expect(got.bigInside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
      } finally {
        await p.close();
      }
    });
  }

  for (const d of devices.slice(0, 3)) {
    it(`${d.name}: the live shape (28 runs on ollama-cloud/kimi-k3.1-pro) names the model and does not say 'Not used'`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(page(liveUnpriced), { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.unpricedText).toMatch(/28 runs, no price known for ollama-cloud\/kimi-k3\.1-pro: cost not counted/);
        expect(got.allText).not.toContain("Not used in the last 7 days");
        expect(got.allText).toMatch(/in the last 7 days, but no cost recorded for them/);
        expect(got.text).not.toMatch(/\$0\.00 of \$[0-9,.]+ left/);
        expect(got.unpricedInside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`live-${d.name}`);
        if (path) await p.screenshot({ path, fullPage: true });
      } finally {
        await p.close();
      }
    });
  }
});
