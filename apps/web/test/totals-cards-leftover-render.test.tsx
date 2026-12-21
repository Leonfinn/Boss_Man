import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import { SpendTable, type SpendData, type SpendRow } from "../src/pages/SpendReport";
import type { FundingStatus } from "../src/api";
import { contentEdgeProblems } from "./content-edge";

// BOS-3472: the "Not itemised" / "Overlap" / "Most of this is not itemised" lines the totals cards add under their own rows,
// in a real browser with the real styles.css, at the owner's two devices and a phone: each sits inside its card's padding,
// its figure stays on one line, and nothing scrolls the page sideways. Each line kind is looped (the set is finite), with a
// 60-character unbroken agent name as the long free-text fixture. Skipped, not failed, where no browser is installed.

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `totals-leftover-${name}.png`) : null);

const LONG = "x".repeat(60);
const tk = (input: number, output: number, total = input + output) => ({ total, input, output, cacheRead: 0, cacheWrite: 0 });
/** Who used it with the agents' spend at `agentsMicros` of a $10.00 total: under it a leftover, over it an overlap. */
const funding = (agentsMicros: number) =>
  ({
    credit: null,
    quota: [],
    windowsSeen: [],
    forecasts: {},
    daily: [{ day: "2026-12-01", runs: 3, tokens: tk(1_000_000, 50_000), inputTokens: 1_000_000, outputTokens: 50_000, costMicros: 10_000_000 }],
    byCompany: [{ companyId: "c", name: "Fernleaf", runs: 3, tokens: tk(1_000_000, 50_000), costMicros: agentsMicros }],
    coverage: "boss_man_runs_only",
    source: { id: "s1", name: "Example API", kind: "api_key", provider: "anthropic" },
    totalSpentMicros: 10_000_000,
    unpricedRuns: { runs: 0, models: [], tokens: 0 },
    whoUsedIt: {
      days: 7,
      totalTokens: tk(1_000_000, 50_000),
      totalMicros: 10_000_000,
      agents: [{ id: "a", name: LONG, tokens: tk(1_000_000, 50_000), costMicros: agentsMicros, share: agentsMicros / 10_000_000, engagement: false }],
      projects: [{ id: "p", name: "Website", company: "Fernleaf", tokens: tk(1_000_000, 50_000), costMicros: agentsMicros, share: agentsMicros / 10_000_000, engagement: false }],
      bossCalls: [],
    },
  }) as unknown as FundingStatus;

const row = (agentId: string, agent: string, micros: number): SpendRow => ({ date: "2026-12-01", agentId, agent, featureId: null, feature: "No feature", projectId: null, project: "No project", micros, planMicros: 0, payMicros: micros, runs: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }) as unknown as SpendRow;
const spend = (rowsMicros: number): SpendData => ({ timeZone: "UTC", days: ["2026-12-01"], rows: [row("a", LONG, rowsMicros - 1_000_000), row("b", "Bo", 1_000_000)], totalMicros: 10_000_000 });

const html = (agentsMicros: number) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
  <>
    <section className="card" data-testid="funding-card">
      <SourceCard s={funding(agentsMicros)} />
    </section>
    <section className="card" data-testid="spend-card">
      <SpendTable data={spend(agentsMicros)} by="agent" />
    </section>
  </>,
)}</main></body></html>`;

const read = () => {
  document.querySelectorAll("details").forEach((d) => d.setAttribute("open", ""));
  const box = (sel: string) => (document.querySelector(sel) as HTMLElement | null)?.getBoundingClientRect() ?? null;
  // How many lines the figure's text takes (its line boxes), not its cell's height, which stretches with the label.
  const lines = (sel: string) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el) return null;
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set(Array.from(range.getClientRects()).filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
  };
  return {
    text: (document.querySelector("main") as HTMLElement).innerText,
    funding: box('[data-testid="funding-card"]'),
    whoLine: box('[data-testid="who-used-agents-remainder"], [data-testid="who-used-agents-overlap"]'),
    whoValue: lines('[data-testid="who-used-agents-remainder-value"], [data-testid="who-used-agents-overlap-value"]'),
    spendValue: lines('[data-testid="spend-table-remainder-value"], [data-testid="spend-table-overlap-value"]'),
    scrollOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];
// Every line kind the cards can add: a small leftover, a leftover over 25% (with "Most of this is not itemised"), an overlap.
const kinds = [
  { name: "leftover", agentsMicros: 9_000_000, words: ["Not itemised"], not: ["Most of this is not itemised", "Overlap"] },
  { name: "mostly", agentsMicros: 6_000_000, words: ["Not itemised", "Most of this is not itemised"], not: ["Overlap"] },
  { name: "overlap", agentsMicros: 12_000_000, words: ["Overlap", "come to more than the total"], not: ["Not itemised"] },
];

describe.skipIf(!browser)("totals cards' leftover lines in a real browser (BOS-3472)", () => {
  for (const d of devices) {
    for (const k of kinds) {
      it(`${d.name}, ${k.name}: the line shows, sits inside the card's padding, keeps its figure on one line`, async () => {
        const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await page.setContent(html(k.agentsMicros), { waitUntil: "load" });
          const got = await page.evaluate(read);
          for (const w of k.words) expect(got.text).toContain(w);
          for (const w of k.not) expect(got.text).not.toContain(w);
          expect(got.whoLine).not.toBeNull();
          expect(got.whoLine!.right).toBeLessThanOrEqual(got.funding!.right + 0.5);
          // The figure ("$1.00 · 10%") is one line, never wrapped under the label.
          expect(got.whoValue).toBe(1);
          expect(got.spendValue).toBe(1);
          expect(await page.evaluate(contentEdgeProblems, { boxSelector: '[data-testid="funding-card"]' })).toEqual([]);
          expect(got.scrollOverflow).toBeLessThanOrEqual(1);
          const path = await shotPath(`after-${d.name}-${k.name}`);
          if (path) await page.screenshot({ path, fullPage: true });
        } finally {
          await page.close();
        }
      });
    }
  }
});
