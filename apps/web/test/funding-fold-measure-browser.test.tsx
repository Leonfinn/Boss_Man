import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";

// BOS-4144 (design BOS-4131): the Gemini and Claude Funding cards fold their long blocks. This renders the real cards
// with the real styles.css in a headless browser at the owner's Safari laptop width (1550 px) and a 390 px phone, and
// measures them: with every fold closed the card is shorter than with every fold open, and on touch each fold line is a
// 44 px tap row. With BOSSMAN_SCRATCH set it saves before/after screenshots per card and device. Skipped, not failed,
// where no browser is installed (CI's web-browser job fails on a skip).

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
const shotPath = async (name: string) => (scratch ? path.join(scratch, `funding-fold-${name}.png`) : null);

const t = (total: number) => ({ total, input: total, output: 0, cacheRead: 0, cacheWrite: 0 });
const resetsAt = new Date(Date.now() + 36 * 3_600_000).toISOString();
const day = new Date().toISOString().slice(0, 10);

/** A Google (Gemini) card, signed in, with every long block present, so all the folds exist. */
const gemini: FundingStatus = {
  source: { id: "src-google", name: "Google AI Pro", kind: "subscription", provider: "google", monthlyGrantMicros: null, signinState: "signed_in", signinCheckedAt: new Date().toISOString() },
  credit: null,
  quota: [{ window: "seven_day", utilization: 0.4, resetsAt, status: null, overageInUse: false, observedAt: new Date().toISOString() }],
  windowsSeen: ["seven_day"],
  forecasts: { seven_day: { utilization: 0.4, resetsAt, perHour: 0.1, runsOutPerHour: 0.1, runsOutAt: null, beforeReset: false } },
  daily: [
    { day, runs: 30, tokens: t(120_000), inputTokens: 120_000, outputTokens: 0, costMicros: 0 },
    { day: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), runs: 12, tokens: t(40_000), inputTokens: 40_000, outputTokens: 0, costMicros: 0 },
  ],
  timeZone: "UTC",
  notRecorded: { runs: 2, tokens: t(2_000) },
  byCompany: [{ companyId: "c1", name: "Boss Man Co", runs: 30, tokens: t(120_000), costMicros: 0 }],
  whoUsedIt: { days: 7, totalTokens: t(120_000), totalMicros: 0, agents: [{ id: "a1", name: "Zippy - Developer", tokens: t(120_000), costMicros: 0, share: 1, engagement: false }], projects: [] },
  weeks: [],
  totalSpentMicros: 0,
  coverage: "boss_man_runs_only",
};

/** A Claude Max card with the hold settings form and its long blocks. */
const claude: FundingStatus = {
  ...gemini,
  source: { id: "src-claude", name: "Claude Max 1", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, quotaHoldAt: 0.95, quotaOverage: "pause", fallbackRank: 1 },
  quota: [{ window: "seven_day", utilization: 0.55, resetsAt, status: null, overageInUse: false, observedAt: new Date().toISOString() }],
  windowsSeen: ["seven_day", "five_hour"],
  forecasts: { seven_day: { utilization: 0.55, resetsAt, perHour: 0.1, runsOutPerHour: 0.1, runsOutAt: null, beforeReset: false }, five_hour: { utilization: 0.2, resetsAt, perHour: 0.1, runsOutPerHour: 0.1, runsOutAt: null, beforeReset: false } },
};

const html = (s: FundingStatus, id: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="grid-cards"><div id="${id}">${renderToStaticMarkup(<SourceCard s={s} />)}</div></div></main></body></html>`;

/** With every fold closed, measure the card; then open all, measure again, and record the fold row heights. */
const read = (id: string) => {
  const wrap = document.querySelector(`#${id}`) as HTMLElement;
  const card = wrap.querySelector(".source-card") as HTMLElement;
  const folds = [...card.querySelectorAll("details.funding-roll-up")] as HTMLDetailsElement[];
  const height = () => Math.round(card.getBoundingClientRect().height);
  for (const f of folds) f.open = false;
  const closed = height();
  for (const f of folds) f.open = true;
  const open = height();
  const rowHeights = folds.map((f) => Math.round((f.querySelector("summary") as HTMLElement).getBoundingClientRect().height));
  return { folds: folds.length, closed, open, rowHeights, overflow: card.scrollWidth - card.clientWidth };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2, touch: false },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, touch: true },
];

describe.skipIf(!browser)("Funding cards fold shorter, 44 px on touch (BOS-4144)", () => {
  for (const card of [{ name: "gemini", s: gemini }, { name: "claude", s: claude }]) {
    for (const d of devices) {
      it(`${card.name} at ${d.name}: folded shorter than unfolded, fold rows at least 44 px on touch`, async () => {
        const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.touch, isMobile: d.touch });
        try {
          // "After" shot: every fold closed (the default), the shorter card.
          await page.setContent(html(card.s, "card"), { waitUntil: "load" });
          await page.evaluate((id) => {
            for (const f of document.querySelectorAll(`#${id} details.funding-roll-up`)) (f as HTMLDetailsElement).open = false;
          }, "card");
          const after = await shotPath(`${card.name}-${d.name}-after`);
          if (after) await page.screenshot({ path: after, fullPage: true });
          // "Before" shot: every fold open, the long card as it was.
          await page.evaluate((id) => {
            for (const f of document.querySelectorAll(`#${id} details.funding-roll-up`)) (f as HTMLDetailsElement).open = true;
          }, "card");
          const before = await shotPath(`${card.name}-${d.name}-before`);
          if (before) await page.screenshot({ path: before, fullPage: true });

          // Measure both states from one load, so the comparison is of the same content.
          await page.setContent(html(card.s, "card"), { waitUntil: "load" });
          const got = await page.evaluate(read, "card");
          expect(got.folds, "the card has folds").toBeGreaterThan(0);
          expect(got.closed, "folded card is shorter than unfolded").toBeLessThan(got.open);
          expect(got.overflow, "nothing runs off the card").toBeLessThanOrEqual(1);
          if (d.touch) {
            for (const h of got.rowHeights) expect(h, `fold row ${h}px on touch`).toBeGreaterThanOrEqual(44);
          }
        } finally {
          await page.close();
        }
      }, 60_000);
    }
  }
});
