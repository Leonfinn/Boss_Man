// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FundingCards } from "../src/pages/Funding";
import { stubFetchByUrl } from "./stub-fetch";

// A rendering check of the daily readback line on the Funding card (BOS-3545). A source whose provider publishes no
// usage figure says so in plain words ("No outside figure to check against: ..."), so it is never silently unchecked;
// a source that is checked says against what, and the newest result names both figures. Renders the real cards with
// the real styles.css and reads them in a headless browser at the owner's devices and a phone width: both lines are
// there and nothing runs off a card. Skipped, not failed, where no browser is installed (the merge gate supplies one).
const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

const base = { credit: null, quota: [], windowsSeen: [], forecasts: {}, daily: [], weeks: [], byCompany: [], totalSpentMicros: 900_000, coverage: "boss_man_runs_only", providerUsage: null };
const bedrock = {
  ...base,
  source: { id: "f1", name: "Bedrock", kind: "api_payg", provider: "bedrock", monthlyGrantMicros: null, cycleAnchor: null },
  readback: { against: null, none: "No outside figure to check against: Amazon Bedrock reports use in the AWS console, not to the key the runs use.", last: null },
};
const ollama = {
  ...base,
  source: { id: "f2", name: "Ollama Cloud", kind: "api_payg", provider: "ollama", monthlyGrantMicros: null, cycleAnchor: null },
  readback: {
    against: "Ollama's own daily usage (tokens and dollars)",
    none: null,
    last: {
      day: "2026-12-01",
      verdict: "gap",
      // The server's real words, whole: apps/server/test/funding-readback.test.ts holds the server to this same text.
      words: `Boss Man booked $0.90 and 1.0 million tokens to "Ollama Cloud" for 2026-12-01 (UTC); Ollama's own figure for the same period is $27.00 and 30.0 million tokens. The token counts are more than 15% apart (Ollama's is 30 times Boss Man's). Ollama's figure also counts any use of the same account outside Boss Man. The dollars are for information only: Boss Man books the list price, and Ollama charges some models half price off-peak.`,
    },
  },
};

let html = "";
beforeAll(async () => {
  vi.stubGlobal(
    "fetch",
    stubFetchByUrl({
      "/api/funding-sources": [bedrock.source, ollama.source],
      "/api/funding-sources/f1/status": bedrock,
      "/api/funding-sources/f2/status": ollama,
    }),
  );
  const { render, cleanup } = await import("@testing-library/react");
  const { container, findAllByTestId } = render(<FundingCards />);
  await findAllByTestId("readback-line");
  html = container.innerHTML;
  cleanup();
  vi.unstubAllGlobals();
});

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
const shotPath = (name: string) => (scratch ? resolve(scratch, `funding-readback-${name}.png`) : null);

const doc = () => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main class="main"><div class="grid-cards">${html}</div></main></body></html>`;

const read = () =>
  [...document.querySelectorAll(".source-card")].map((el) => {
    const card = el as HTMLElement;
    const main = (card.closest("main") as HTMLElement).getBoundingClientRect();
    const box = card.getBoundingClientRect();
    const line = card.querySelector('[data-testid="readback-line"]') as HTMLElement | null;
    const lineBox = line?.getBoundingClientRect();
    return {
      name: card.querySelector("h2")?.textContent ?? "",
      lineText: line?.innerText ?? "",
      lineHeight: lineBox?.height ?? 0,
      lineLeft: lineBox?.left ?? 0,
      lineRight: lineBox?.right ?? 0,
      overflow: card.scrollWidth - card.clientWidth,
      left: box.left,
      right: box.right,
      mainLeft: main.left,
      mainRight: main.right,
    };
  });

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Funding card: the daily readback line (BOS-3545)", () => {
  for (const d of devices) {
    it(`${d.name}: says "no outside figure" for a source with none, names both figures for a checked one, inside each card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(doc(), { waitUntil: "load" });
        const cards = await page.evaluate(read);
        expect(cards).toHaveLength(2);
        const none = cards.find((c) => c.name.startsWith("Bedrock"))!;
        const checked = cards.find((c) => c.name.startsWith("Ollama Cloud"))!;
        expect(none.lineText).toContain("No outside figure to check against");
        expect(checked.lineText).toContain("Checked daily against Ollama's own daily usage");
        expect(checked.lineText).toContain("$0.90");
        expect(checked.lineText).toContain("$27.00");
        for (const c of cards) {
          expect(c.lineHeight).toBeGreaterThan(0);
          expect(c.overflow).toBeLessThanOrEqual(1);
          expect(c.lineLeft).toBeGreaterThanOrEqual(c.left - 0.5);
          expect(c.lineRight).toBeLessThanOrEqual(c.right + 0.5);
          expect(c.left).toBeGreaterThanOrEqual(c.mainLeft - 0.5);
          expect(c.right).toBeLessThanOrEqual(c.mainRight + 0.5);
        }
        const path = shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
