// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FundingCards } from "../src/pages/Funding";

// A rendering check of the OpenRouter card's "Who used it" fold and its total (BOS-3334). The card used to show
// "$0.00 spent through Boss Man" because the wiki's embeddings and the second opinion never recorded a cost. This
// renders the real card with the real styles.css, from the status the server now returns (with Boss Man's own
// calls listed under their labels), and reads it in a headless browser at the owner's devices and a phone width:
// the total is non-zero, the two labelled lines are there, and nothing runs off the page. Skipped, not failed, where
// no browser is installed (the merge gate supplies one).
const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

/** A four-kind token object (BOS-3425); kinds left out are 0. */
const tokens = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite });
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
  whoUsedIt: {
    days: 7,
    totalTokens: tokens(5_900, 0),
    totalMicros: 1_800_000,
    agents: [{ id: "a1", name: "Zippy - Developer", tokens: tokens(1_000, 0), costMicros: 1_000_000, share: 0.55, engagement: false }],
    projects: [{ id: "p1", name: "Development", company: "Boss Man Co", tokens: tokens(1_000, 0), costMicros: 1_000_000, share: 0.55, engagement: false }],
    bossCalls: [
      { caller: "second_opinion", label: "Permission second opinion", tokens: tokens(900, 0), costMicros: 1_200_000, share: 0.67 },
      { caller: "wiki_embeddings", label: "Wiki search embeddings", tokens: tokens(4_000, 0), costMicros: 600_000, share: 0.33 },
    ],
  },
};

let html = "";
beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const body = url.includes("/status") ? status : [{ ...status.source }];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  const { render, cleanup } = await import("@testing-library/react");
  const { container, findByText: find } = render(<FundingCards />);
  await find("Who used it"); // BOS-4144: a fold now, so wait for its label alone.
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
const shotPath = async (name: string) => (scratch ? resolve(scratch, `funding-boss-calls-${name}.png`) : null);

const doc = () => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main class="main"><div class="grid-cards">${html}</div></main></body></html>`;

const read = () => {
  const card = document.querySelector(".source-card") as HTMLElement | null;
  if (!card) return null;
  const main = (card.closest("main") as HTMLElement).getBoundingClientRect();
  const box = card.getBoundingClientRect();
  // BOS-4144: the boss calls and the footnotes are folds now, so open every fold and read the whole card.
  for (const d of card.querySelectorAll("details")) (d as HTMLDetailsElement).open = true;
  return {
    text: card.innerText,
    whoText: card.innerText,
    overflow: card.scrollWidth - card.clientWidth,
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

describe.skipIf(!browser)("OpenRouter card: Boss Man's own calls and the total (BOS-3334)", () => {
  for (const d of devices) {
    it(`${d.name}: shows a non-zero total and the labelled calls, staying inside the page`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(doc(), { waitUntil: "load" });
        // The fold starts closed; open it so its lines are measured.
        await page.evaluate(() => {
          const who = document.querySelector(".source-card details.weeks") as HTMLDetailsElement | null;
          if (who) who.open = true;
        });
        const got = (await page.evaluate(read))!;
        expect(got.text).toContain("$1.80");
        expect(got.whoText).toContain("Boss Man itself (not an agent run)");
        expect(got.whoText).toContain("Wiki search embeddings");
        expect(got.whoText).toContain("Permission second opinion");
        expect(got.whoText).toContain("$1.20");
        expect(got.whoText).toContain("$0.60");
        expect(got.overflow).toBeLessThanOrEqual(1);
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
