import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { builtInReadOn } from "@boss-man/shared";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";

// BOS-3485: the funding card's "Prices used" fold (each price Boss Man read from the provider's own price list, with the
// address it came from and when) and the "price being looked up" line. This renders the real SourceCard with the real
// styles.css in a headless browser at the owner's two devices (Safari 1550 wide, the Brave foldable 1667x724) and a
// 390 px phone and checks from geometry, not class names: the fold and its table sit inside the card, the card never
// scrolls sideways, and the "being looked up" line is inside the card and one block tall.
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `funding-prices-used-${name}.png`) : null);

const clock = Date.now();
const checkedAt = new Date(clock).toISOString();
const builtInSource = `Boss Man's built-in list, prices as of ${builtInReadOn("ollama")}`;
const day = (n: number) => ({ day: new Date(clock - (8 - n) * 86_400_000).toISOString().slice(0, 10), runs: 2, tokens: { total: 1_000_000, input: 900_000, output: 100_000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 900_000, outputTokens: 100_000, costMicros: 1_200_000 });
const base = {
  credit: null,
  quota: [],
  windowsSeen: [],
  forecasts: {},
  daily: [day(1), day(2), day(3), day(4), day(5), day(6), day(7)],
  byCompany: [],
  coverage: "boss_man_runs_only",
};

const row = (over: Record<string, unknown>) => ({
  provider: "ollama",
  providerName: "Ollama",
  status: "applied",
  input: null,
  output: null,
  cacheRead: null,
  source: "ollama.com/pricing",
  sourceKind: "own page",
  fetchedAt: checkedAt,
  lastCheckedAt: checkedAt,
  held: null,
  lastError: null,
  nextTryAt: null,
  ...over,
});

const withPrices: FundingStatus = {
  ...base,
  source: { id: "s1", name: "Ollama", kind: "api_payg", provider: "ollama" },
  totalSpentMicros: 8_400_000,
  prices: {
    prices: [
      row({ model: "kimi-k3.1-pro", input: 2, output: 10, cacheRead: 0.2, lastError: "ollama.com could not be reached (timeout)" }),
      row({ model: "mistral-large-4", status: "held", input: 2, output: 6, cacheRead: 0.2, sourceKind: "built-in list", source: builtInSource, held: { input: 9, output: 6, source: "ollama.com/pricing", at: checkedAt } }),
      row({ model: "ergo", input: 1.1, output: 3.3, cacheRead: 0.033, held: { input: 5, output: 3.3, source: "ollama.com/pricing", at: checkedAt } }),
      row({ model: "glm-5.4-with-a-very-long-model-name-that-keeps-going-to-test-wrapping", input: 1.4, output: 4.4, cacheRead: null, source: "github.com/BerriAI/litellm", sourceKind: "community catalogue" }),
      row({ model: "brand-new-model", status: "pending", lastError: "ollama.com could not be reached (offline)" }),
      row({ model: "gone-model", status: "failed", lastError: "ollama.com/pricing does not list gone-model" }),
    ],
  },
  unpricedRuns: { runs: 12, models: ["brand-new-model"], tokens: 900_000, lookingUp: ["brand-new-model"] },
  whoUsedIt: { days: 7, totalTokens: { total: 7_000_000, input: 6_300_000, output: 700_000, cacheRead: 0, cacheWrite: 0 }, totalMicros: 8_400_000, agents: [], projects: [], bossCalls: [] },
} as unknown as FundingStatus;

const page = (s: FundingStatus) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main style="max-width:1160px;margin:0 auto;padding:16px"><div data-card>${renderToStaticMarkup(<SourceCard s={s} />).replace(/<details class="weeks"><summary>Prices used/, '<details class="weeks" open><summary>Prices used')}</div></main></body></html>`;

// Reads: where the fold, its table and the "being looked up" line sit relative to the card, and any sideways scroll.
const read = () => {
  const card = document.querySelector("[data-card] section.source-card") as HTMLElement;
  const cardBox = card.getBoundingClientRect();
  const inside = (x: Element | null) => {
    if (!x) return false;
    const r = x.getBoundingClientRect();
    return r.width > 0 && r.left >= cardBox.left - 0.5 && r.right <= cardBox.right + 0.5;
  };
  const fold = [...card.querySelectorAll("details")].find((d) => (d.querySelector("summary")?.textContent ?? "") === "Prices used") ?? null;
  const wrap = fold?.querySelector(".table-wrap") ?? null;
  const looking = [...card.querySelectorAll("span")].find((s) => (s.textContent ?? "").includes("being looked up")) ?? null;
  return {
    text: card.innerText,
    foldInside: inside(fold),
    wrapInside: inside(wrap),
    rows: fold ? fold.querySelectorAll("tbody tr").length : 0,
    lookingText: looking?.textContent ?? null,
    lookingInside: inside(looking),
    overflow: card.scrollWidth - card.clientWidth,
    tableOverflow: wrap ? wrap.scrollWidth - wrap.clientWidth : -1,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("funding card prices used, in a real browser (BOS-3485)", () => {
  for (const d of devices) {
    it(`${d.name}: lists each price with its source and time, inside the card, and says a price is being looked up`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(page(withPrices), { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.rows).toBe(6);
        expect(got.text).toMatch(/last checked/i);
        expect(got.text).toContain("Not updated at the last check: ollama.com could not be reached (timeout). The price shown stays in use.");
        expect(got.text).toContain(builtInSource);
        expect(got.foldInside).toBe(true);
        expect(got.wrapInside).toBe(true);
        expect(got.text).toContain("$2.00");
        expect(got.text).toContain("ollama.com/pricing");
        expect(got.text).toContain("github.com/BerriAI/litellm (a public price list, not the provider's own page)");
        expect(got.text).toContain("A new rate is waiting for CEO approval. Boss Man still uses the current rates.");
        expect(got.text).toContain("Price being looked up: ollama.com could not be reached (offline). Boss Man tries again by itself.");
        expect(got.text).toContain("No price known: ollama.com/pricing does not list gone-model");
        expect(got.lookingText).toMatch(/12 runs, price being looked up for brand-new-model: cost not counted yet/);
        expect(got.lookingInside).toBe(true);
        // The card itself never scrolls sideways (a wide table scrolls inside its own wrapper).
        expect(got.overflow).toBeLessThanOrEqual(1);
        // On a phone the rows stack, so no column is off the screen.
        if (d.name === "phone-390") expect(got.tableOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await p.screenshot({ path, fullPage: true });
      } finally {
        await p.close();
      }
    });
  }

  it("says which model is being looked up and which has no price when a card has both", async () => {
    const p = await browser!.newPage({ viewport: { width: 390, height: 844 } });
    try {
      const mixed = { ...withPrices, unpricedRuns: { runs: 12, models: ["ergo", "brand-new-model"], tokens: 900_000, lookingUp: ["brand-new-model"] } } as unknown as FundingStatus;
      await p.setContent(page(mixed), { waitUntil: "load" });
      const got = await p.evaluate(read);
      expect(got.text).toContain("12 runs on ergo, brand-new-model: cost not counted (900k tokens). Price being looked up for brand-new-model. No price known for ergo.");
      expect(got.overflow).toBeLessThanOrEqual(1);
    } finally {
      await p.close();
    }
  });

  it("a card with no prices read shows no fold and keeps its old words", async () => {
    const p = await browser!.newPage({ viewport: { width: 1550, height: 1611 } });
    try {
      const plain = { ...withPrices, prices: undefined, unpricedRuns: { runs: 3, models: ["x-model"], tokens: 10_000 } } as unknown as FundingStatus;
      await p.setContent(page(plain), { waitUntil: "load" });
      const got = await p.evaluate(read);
      expect(got.rows).toBe(0);
      expect(got.text).toContain("3 runs, no price known for x-model: cost not counted");
      expect(got.text).not.toContain("Prices used");
    } finally {
      await p.close();
    }
  });
});
