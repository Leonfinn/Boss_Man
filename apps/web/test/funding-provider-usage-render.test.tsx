// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FundingCards } from "../src/pages/Funding";

// A rendering check of the provider's own usage line on the Funding card (BOS-3337): "OpenRouter says: $x used"
// under Boss Man's own total, saying what it measures (key vs account, all time) so it isn't read as the same
// period. Renders the real card with the real styles.css and reads it in a headless browser at the owner's
// devices and a phone width: the line is there and nothing runs off the card. Skipped, not failed, where no
// browser is installed (the merge gate supplies one).
const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

const status = {
  source: { id: "f1", name: "OpenRouter", kind: "api_payg", provider: "openrouter", monthlyGrantMicros: null, cycleAnchor: null },
  credit: null,
  quota: [],
  windowsSeen: [],
  forecasts: {},
  daily: [],
  weeks: [],
  byCompany: [],
  totalSpentMicros: 1_800_000,
  coverage: "boss_man_runs_only",
  providerUsage: { scope: "key", usedMicros: 2_750_000, limitMicros: 50_000_000, ageSeconds: 130 },
};

let html = "";
beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const body = url.includes("/status") ? status : [{ ...status.source }];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  const { render, cleanup } = await import("@testing-library/react");
  const { container, findByTestId } = render(<FundingCards />);
  await findByTestId("provider-usage-line");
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
const shotPath = async (name: string) => (scratch ? resolve(scratch, `funding-provider-usage-${name}.png`) : null);

const doc = () => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main class="main"><div class="grid-cards">${html}</div></main></body></html>`;

const read = () => {
  const card = document.querySelector(".source-card") as HTMLElement | null;
  if (!card) return null;
  const main = (card.closest("main") as HTMLElement).getBoundingClientRect();
  const box = card.getBoundingClientRect();
  const line = card.querySelector('[data-testid="provider-usage-line"]') as HTMLElement | null;
  return {
    text: card.innerText,
    lineText: line?.innerText ?? "",
    overflow: card.scrollWidth - card.clientWidth,
    lineOverflow: line ? line.scrollWidth - line.clientWidth : 0,
    left: box.left,
    right: box.right,
    mainLeft: main.left,
    mainRight: main.right,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Funding card: the provider's own usage line (BOS-3337)", () => {
  for (const d of devices) {
    it(`${d.name}: shows the provider's figure beside Boss Man's, staying inside the card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(doc(), { waitUntil: "load" });
        const got = (await page.evaluate(read))!;
        expect(got.text).toContain("$1.80");
        expect(got.lineText).toContain("OpenRouter says: $2.75 used");
        expect(got.lineText).toContain("this API key, all time");
        expect(got.lineText).toContain("$50.00 limit");
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.lineOverflow).toBeLessThanOrEqual(1);
        expect(got.left).toBeGreaterThanOrEqual(got.mainLeft - 0.5);
        expect(got.right).toBeLessThanOrEqual(got.mainRight + 0.5);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
