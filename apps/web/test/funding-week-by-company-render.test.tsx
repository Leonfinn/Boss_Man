// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { FundingStatus } from "../src/api";
import { SourceCard } from "../src/pages/Funding";

// BOS-4674: "By company" on a subscription's card shows each company's part of the plan's own weekly reading, and the parts
// plus "Outside Boss Man or not itemised" add up to the figure in the heading. The first half reads the words; the second
// lays the real card out with the real styles.css in Chromium at the owner's screens and a phone. Skipped, not failed,
// where no browser is installed (the merge gate supplies one).
const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
const HOUR = 3_600_000;
const iso = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const tokens = (output: number) => ({ input: 11_000, output, cacheRead: 3_800_000, cacheWrite: 205_000, total: 11_000 + output + 3_800_000 + 205_000 });

type Week = NonNullable<FundingStatus["weeklyShares"]>[number];
const week = (over: Partial<Week> = {}): Week => ({
  window: "seven_day",
  state: "read",
  readAt: iso(-0.1),
  resetsAt: iso(48),
  total: 620,
  parts: [
    { companyId: "c1", name: "Fernleaf Studio", share: 433 },
    { companyId: "c2", name: "A company with a very long name that has to wrap on a phone", share: 120 },
    { companyId: null, name: "Deleted company", share: 7 },
    { companyId: "c3", name: "Tiny Co", share: 0 },
  ],
  outside: 60,
  learning: false,
  ...over,
});
const status = (weeklyShares: Week[] | undefined, source: Partial<FundingStatus["source"]> = {}, byCompany = true): FundingStatus =>
  ({
    source: { id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, fallbackRank: 1, ...source },
    credit: null,
    quota: [{ window: "seven_day", utilization: 0.62, resetsAt: iso(48), status: null, overageInUse: false, observedAt: iso(-0.1) }],
    windowsSeen: ["seven_day"],
    forecasts: {},
    daily: [],
    byCompany: byCompany ? [{ companyId: "c1", name: "Fernleaf Studio", runs: 39, tokens: tokens(17_300), costMicros: 0 }] : [],
    weeklyShares,
    weeks: [],
    totalSpentMicros: 0,
    coverage: "boss_man_runs_only",
  }) as FundingStatus;

afterEach(cleanup);
const block = (s: FundingStatus) => render(<SourceCard s={s} />).container.querySelector<HTMLElement>("div[data-testid^='funding-week-by-company-']");
const rows = (el: HTMLElement) => [...el.querySelectorAll("li")].map((li) => [...li.children].map((x) => x.textContent!.trim()).join(" | "));

describe("each company's part of the week on a subscription's card (BOS-4674)", () => {
  it("lists every company, the deleted one and the last line, which add up to the reading in the heading", () => {
    const el = block(status([week()]))!;
    expect(el.textContent).toContain("62% used");
    expect(rows(el)).toEqual([
      "Fernleaf Studio | 43.3%",
      "A company with a very long name that has to wrap on a phone | 12%",
      "Deleted company | 0.7%",
      "Tiny Co | under 0.1%",
      "Outside Boss Man or not itemised | 6%",
    ]);
    const shown = rows(el).map((r) => Number(/([\d.]+)%$/.exec(r)![1])).filter((n) => n !== 0.1);
    expect(shown.reduce((a, b) => a + Math.round(b * 10), 0)).toBe(620);
  });
  it("counts every company it lists in the fold's heading, not only those with runs in the last 7 days", () => {
    render(<SourceCard s={status([week()])} />);
    expect([...document.querySelectorAll("summary")].find((x) => x.textContent!.includes("By company"))!.textContent).toContain("3 companies");
  });
  it("keeps the last 7 days' tokens under their own heading, since they cover other days than the plan's week", () => {
    render(<SourceCard s={status([week()])} />);
    expect([...document.querySelectorAll("p")].some((p) => p.textContent === "Last 7 days")).toBe(true);
  });
  it("says when the figures are estimated, when the week has reset and while the plan's normal rise isn't known", () => {
    expect(block(status([week({ state: "estimated" })]))!.textContent).toMatch(/No new reading from Claude since .+\. These figures are estimated from the runs since then\./);
    cleanup();
    expect(block(status([week({ state: "reset", total: 0, parts: [], outside: 0 })]))!.textContent).toContain("The week has reset since the last reading, so every company starts again.");
    cleanup();
    expect(block(status([week({ learning: true })]))!.textContent).toContain("Too few readings so far to tell small use outside Boss Man apart");
  });
  it("shows on a plan with no runs in the last 7 days, and not at all without a reading, from an older server or on a stopped Google account", () => {
    expect(block(status([week()], {}, false))).not.toBeNull();
    cleanup();
    expect(block(status([]))).toBeNull();
    cleanup();
    expect(block(status(undefined))).toBeNull();
    cleanup();
    expect(block(status([week({ window: "gemini.weekly" })], { provider: "google", signinState: "signed_out" } as Partial<FundingStatus["source"]>))).toBeNull();
  });
});

type Page = { setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>; evaluate: <T>(fn: () => T) => Promise<T>; screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>; close: () => Promise<void> };
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>; close: () => Promise<void> };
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

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2, hasTouch: false },
  { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "foldable-724", viewport: { width: 724, height: 1667 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("its layout in a real browser (BOS-4674)", () => {
  for (const d of devices) {
    it(`${d.name}: names line up at the card's edge, each figure ends at the right, nothing runs off`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        const card = render(<SourceCard s={status([week(), week({ window: "seven_day_overage_included", total: 95, parts: [{ companyId: "c1", name: "Fernleaf Studio", share: 95 }], outside: 0 })])} />).container.innerHTML;
        await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="grid-cards">${card}</div></main></body></html>`, { waitUntil: "load" });
        const got = await page.evaluate(() => {
          const card = document.querySelector(".source-card") as HTMLElement;
          for (const x of card.querySelectorAll("details")) x.open = true;
          return {
            overflow: card.scrollWidth - card.clientWidth,
            pageOverflow: document.documentElement.scrollWidth - innerWidth,
            blocks: [...card.querySelectorAll("div[data-testid^='funding-week-by-company-']")].map((b) => {
              const head = b.querySelector("p")!.getBoundingClientRect();
              return {
                left: head.left,
                right: head.right,
                bottom: b.getBoundingClientRect().bottom,
                top: head.top,
                rows: [...b.querySelectorAll("li")].map((li) => {
                  const [n, f] = [...li.children].map((x) => x.getBoundingClientRect());
                  return { nameLeft: n!.left, nameRight: n!.right, figureLeft: f!.left, figureRight: f!.right, top: li.getBoundingClientRect().top, bottom: li.getBoundingClientRect().bottom };
                }),
              };
            }),
          };
        });
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        expect(got.blocks).toHaveLength(2);
        expect(got.blocks[1]!.top).toBeGreaterThanOrEqual(got.blocks[0]!.bottom);
        for (const b of got.blocks) {
          b.rows.forEach((r, i) => {
            expect(Math.abs(r.nameLeft - b.left)).toBeLessThanOrEqual(1);
            expect(Math.abs(r.figureRight - b.right)).toBeLessThanOrEqual(1);
            expect(r.figureLeft).toBeGreaterThanOrEqual(r.nameRight);
            if (i) expect(r.top).toBeGreaterThanOrEqual(b.rows[i - 1]!.bottom);
          });
        }
        if (process.env.BOSSMAN_SCRATCH) await page.screenshot({ path: join(process.env.BOSSMAN_SCRATCH, `week-by-company-${d.name}.png`), fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
