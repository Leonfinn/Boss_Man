import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";

// BOS-3593: every token figure on a Funding card (the header, the per-day figures, each "by company" row and each
// "Who used it" row) shows cached read, cached write, input and output as separate numbers, input too when it is a tiny
// share of the total (the header used to leave out anything under 0.1%). This renders the real SourceCard to markup with
// the real styles.css and reads it in headless Chromium at the owner's Brave foldable height (724 px) and a 390 px phone:
// each row's split is on screen without a hover or a click beyond opening "Who used it", the four kinds are named in every
// one, and nothing runs off the card. Skipped, not failed, where no browser is installed (the merge gate supplies one).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const tokens = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({ input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite });

// Input is 0.0003% of the big rows: the case the old 0.1% cut-off hid.
const big = tokens(11_000, 17_300_000, 3_800_000_000, 205_700_000);
const small = tokens(2_100, 640_000, 590_000_000, 8_900_000);
const status: FundingStatus = {
  source: { id: "f1", name: "Claude Max 2", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, fallbackRank: 2 },
  credit: null,
  quota: [{ window: "seven_day", utilization: 0.9, resetsAt: "2026-12-08T00:00:00.000Z", status: null, overageInUse: false, observedAt: "2026-12-03T12:00:00.000Z" }],
  windowsSeen: ["seven_day"],
  forecasts: {},
  daily: [
    { day: "2026-12-03", runs: 3900, tokens: big, inputTokens: big.input, outputTokens: big.output, costMicros: 0 },
    { day: "2026-12-04", runs: 500, tokens: small, inputTokens: small.input, outputTokens: small.output, costMicros: 0 },
  ],
  timeZone: "Europe/London",
  byCompany: [
    { companyId: "c1", name: "Boss Man Co", runs: 3900, tokens: big, costMicros: 0 },
    { companyId: "c2", name: "Holiday Co", runs: 500, tokens: small, costMicros: 0 },
  ],
  whoUsedIt: {
    days: 7,
    totalTokens: tokens(big.input + small.input, big.output + small.output, big.cacheRead + small.cacheRead, big.cacheWrite + small.cacheWrite),
    totalMicros: 0,
    agents: [
      { id: "a1", name: "Zippy - Developer", tokens: big, costMicros: 0, share: 0.86, engagement: false },
      { id: "a2", name: "Writer", tokens: small, costMicros: 0, share: 0.14, engagement: false },
    ],
    projects: [{ id: "p1", name: "Development", company: "Boss Man Co", tokens: big, costMicros: 0, share: 0.86, engagement: false }],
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `funding-token-split-${name}.png`) : null);

/** What the owner reads: the split lines, whether each sits inside the card, and whether the card overflows sideways. */
const read = () => {
  const card = document.querySelector(".source-card") as HTMLElement;
  for (const d of card.querySelectorAll("details")) d.open = true; // "Who used it" is a fold the owner opens by one click
  const box = card.getBoundingClientRect();
  const splits = [...card.querySelectorAll(".tk-split, .token-breakdown")] as HTMLElement[];
  return {
    overflow: card.scrollWidth - card.clientWidth,
    lines: splits.map((el) => {
      const r = el.getBoundingClientRect();
      return { text: el.innerText, visible: r.width > 0 && r.height > 0, inside: r.left >= box.left - 0.5 && r.right <= box.right + 0.5 };
    }),
    // The by-company rows: the figure line then the split, in that order, one per company.
    companyRows: [...card.querySelectorAll(".by-company li")].map((li) => (li as HTMLElement).innerText),
  };
};

const devices = [
  { name: "width-724", viewport: { width: 724, height: 900 }, deviceScaleFactor: 2, hasTouch: false },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Funding card token split on every figure in a real browser (BOS-3593)", () => {
  for (const d of devices) {
    it(`${d.name}: header, per-day, by-company and Who-used-it rows each show all four kinds, input included`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        // Header (1), per-day (2), by company (2), agents (2), projects (1), all with a split: 8 lines, each naming all four kinds.
        expect(got.lines).toHaveLength(8);
        for (const l of got.lines) {
          expect(l.visible, l.text).toBe(true);
          expect(l.inside, l.text).toBe(true);
          for (const kind of ["cached read", "cached write", "output", "input"]) expect(l.text, `${kind} in "${l.text}"`).toContain(kind);
        }
        // The tiny input is shown as a number, not dropped: 11,000 input on a 4.0B figure.
        expect(got.lines.some((l) => l.text.includes("11k input"))).toBe(true);
        expect(got.lines.some((l) => l.text.includes("2.1k input"))).toBe(true);
        // Each company row carries its own split under its figure.
        expect(got.companyRows[0]).toContain("Boss Man Co");
        expect(got.companyRows[0]).toContain("11k input");
        expect(got.companyRows[1]).toContain("2.1k input");
        // Nothing runs off the card.
        expect(got.overflow).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
