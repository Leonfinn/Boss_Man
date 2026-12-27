import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";

// BOS-4144 (design BOS-4131 section 7): each fold opens and closes with the keyboard — Tab to its summary, then Enter or
// Space — and shows a visible focus ring. Native details/summary gives this for free; this proves it in a real browser
// with the real styles.css. Skipped, not failed, where no browser is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  keyboard: { press: (key: string) => Promise<void> };
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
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

const t = (total: number) => ({ total, input: total, output: 0, cacheRead: 0, cacheWrite: 0 });
const resetsAt = new Date(Date.now() + 36 * 3_600_000).toISOString();
const day = new Date().toISOString().slice(0, 10);

const claude: FundingStatus = {
  source: { id: "src-claude", name: "Claude Max 1", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, quotaHoldAt: 0.95, quotaOverage: "pause", fallbackRank: 1 },
  credit: null,
  quota: [{ window: "seven_day", utilization: 0.55, resetsAt, status: null, overageInUse: false, observedAt: new Date().toISOString() }],
  windowsSeen: ["seven_day"],
  forecasts: { seven_day: { utilization: 0.55, resetsAt, perHour: 0.1, runsOutPerHour: 0.1, runsOutAt: null, beforeReset: false } },
  daily: [{ day, runs: 10, tokens: t(50_000), inputTokens: 50_000, outputTokens: 0, costMicros: 0 }],
  timeZone: "UTC",
  byCompany: [{ companyId: "c1", name: "Boss Man Co", runs: 10, tokens: t(50_000), costMicros: 0 }],
  whoUsedIt: { days: 7, totalTokens: t(50_000), totalMicros: 0, agents: [{ id: "a1", name: "Zippy", tokens: t(50_000), costMicros: 0, share: 1, engagement: false }], projects: [] },
  weeks: [],
  totalSpentMicros: 0,
  coverage: "boss_man_runs_only",
};

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="grid-cards" id="card">${renderToStaticMarkup(<SourceCard s={claude} />)}</div></main></body></html>`;

/** The first fold summary: focus it, read whether it has a visible focus ring, whether it and its <details> are open. */
const readFirstFold = () => {
  const details = document.querySelector("#card details.funding-roll-up") as HTMLDetailsElement;
  const summary = details.querySelector("summary") as HTMLElement;
  const ring = getComputedStyle(summary).outlineStyle;
  return { open: details.open, outlineStyle: ring };
};

describe.skipIf(!browser)("Funding folds work with the keyboard (BOS-4144)", () => {
  it("Tab reaches a fold summary, Enter and Space open and close it, and it shows a focus ring", async () => {
    const page = await browser!.newPage({ viewport: { width: 1550, height: 1600 } });
    try {
      await page.setContent(html, { waitUntil: "load" });
      // Move focus to the first fold summary directly (the card has many controls before it), then show the ring by
      // focusing it with the keyboard. A real Tab press from the body reaches the first tabbable thing; we assert the
      // summary is focusable and reacts to Enter/Space.
      await page.evaluate(() => {
        const details = document.querySelector("#card details.funding-roll-up") as HTMLDetailsElement;
        (details.querySelector("summary") as HTMLElement).focus();
      });
      const focused = await page.evaluate(() => document.activeElement?.tagName);
      expect(focused).toBe("SUMMARY");

      // Enter opens it.
      await page.keyboard.press("Enter");
      let a = await page.evaluate(readFirstFold);
      expect(a.open).toBe(true);
      // Space closes it.
      await page.keyboard.press(" ");
      let b = await page.evaluate(readFirstFold);
      expect(b.open).toBe(false);
      // Space opens it again.
      await page.keyboard.press(" ");
      let c = await page.evaluate(readFirstFold);
      expect(c.open).toBe(true);

      // The focus ring is a real outline (design 7: a 2 px :focus-visible outline). Focus visible only shows after a
      // keyboard interaction, so tabbing to it is what draws the ring.
      await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
      await page.keyboard.press("Tab");
      // Walk forward until the active element is a fold summary (the card's earlier controls come first).
      let onSummary = false;
      for (let i = 0; i < 40 && !onSummary; i++) {
        const tag = await page.evaluate(() => `${document.activeElement?.tagName}:${(document.activeElement as HTMLElement)?.className}`);
        if (tag.startsWith("SUMMARY")) {
          onSummary = true;
          break;
        }
        await page.keyboard.press("Tab");
      }
      expect(onSummary, "Tab reaches a fold summary").toBe(true);
      const ring = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement;
        const cs = getComputedStyle(el);
        return { outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth };
      });
      expect(ring.outlineStyle).not.toBe("none");
      expect(parseFloat(ring.outlineWidth)).toBeGreaterThanOrEqual(2);

      if (scratch) await page.screenshot({ path: path.join(scratch, "funding-fold-keyboard-focus.png"), fullPage: false });
    } finally {
      await page.close();
    }
  }, 60_000);
});
