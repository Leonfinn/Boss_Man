// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FundingCards } from "../src/pages/Funding";
import { stubFetchByUrl } from "./stub-fetch";

// A rendering check of a Synthetic card that has no key to read its quota with (BOS-4715). Renders the real cards with
// the real styles.css and reads them in a headless browser at the owner's devices and a phone width: the warning that
// the hold is off comes first, the reason and the way to pick a key follow under it, and nothing runs off the card.
// Skipped, not failed, where no browser is installed (the merge gate supplies one).
const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

const base = { credit: null, quota: [], windowsSeen: [], forecasts: {}, daily: [], weeks: [], byCompany: [], totalSpentMicros: 0, coverage: "boss_man_runs_only", providerUsage: null };
const unread = { used: null, limit: null, renewsAt: null, measure: "weekly", ageSeconds: null, history: [], warned: [] };
const noKey = {
  ...base,
  source: { id: "f1", name: "Synthetic", kind: "subscription", provider: "synthetic", monthlyGrantMicros: null, cycleAnchor: null },
  // The server's longest real reason: apps/server/test/synthetic-company-keys.test.ts holds the server to these words' shape.
  providerQuota: { ...unread, noKey: "the companies using this source or set to pay from it have different Synthetic API keys, so Boss Man can't tell which account to read. The key you pick counts for all of them. If they have separate Synthetic accounts, give each company its own funding source and pick its key there" },
  readback: { against: null, none: "No outside figure to check against: no key is picked to read this plan with.", last: null },
};
const outage = { ...base, source: { ...noKey.source, id: "f2", name: "Second plan" }, providerQuota: unread };

let html = "";
beforeAll(async () => {
  vi.stubGlobal(
    "fetch",
    stubFetchByUrl({
      "/api/funding-sources": [noKey.source, outage.source],
      "/api/funding-sources/f1/status": noKey,
      "/api/funding-sources/f2/status": outage,
    }),
  );
  const { render, cleanup } = await import("@testing-library/react");
  const { container, findByTestId, findByText } = render(<FundingCards />);
  await findByTestId("quota-no-key");
  await findByText(/couldn't be reached/);
  html = container.innerHTML;
  cleanup();
  vi.unstubAllGlobals();
});

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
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

const doc = () => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main class="main"><div class="grid-cards">${html}</div></main></body></html>`;

const read = () => {
  const block = document.querySelector('[data-testid="quota-no-key"]') as HTMLElement;
  const card = block.closest(".source-card") as HTMLElement;
  const cardBox = card.getBoundingClientRect();
  return {
    left: cardBox.left,
    right: cardBox.right,
    overflow: card.scrollWidth - card.clientWidth,
    page: document.documentElement.scrollWidth - window.innerWidth,
    cardText: card.innerText,
    lines: ([...block.children] as HTMLElement[]).map((el) => {
      const b = el.getBoundingClientRect();
      return { text: el.innerText, top: b.top, bottom: b.bottom, left: b.left, right: b.right, warning: el.classList.contains("card-warning") };
    }),
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Funding card: a Synthetic source with no key to read (BOS-4715)", () => {
  for (const d of devices) {
    it(`${d.name}: the hold warning, the reason and the way to pick a key stack inside the card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(doc(), { waitUntil: "load" });
        const card = await page.evaluate(read);
        expect(card.lines).toHaveLength(3);
        const [warning, reason, how] = card.lines as [(typeof card.lines)[0], (typeof card.lines)[0], (typeof card.lines)[0]];
        expect(warning.warning).toBe(true);
        expect(warning.text).toContain("The 95% hold and the usage warnings are off until you pick a key.");
        expect(reason.text).toBe(
          "Quota unknown: the companies using this source or set to pay from it have different Synthetic API keys, so Boss Man can't tell which account to read. The key you pick counts for all of them. If they have separate Synthetic accounts, give each company its own funding source and pick its key there.",
        );
        expect(how.text).toBe('To pick one: Settings → Funding → Funding sources, press Edit beside Synthetic, choose a key under "Synthetic account key" and press Save.');
        expect(card.cardText).not.toContain("couldn't be reached");
        expect(reason.top).toBeGreaterThanOrEqual(warning.bottom);
        expect(how.top).toBeGreaterThanOrEqual(reason.bottom);
        for (const line of card.lines) {
          expect(line.bottom - line.top).toBeGreaterThan(0);
          expect(line.left).toBeGreaterThanOrEqual(card.left - 0.5);
          expect(line.right).toBeLessThanOrEqual(card.right + 0.5);
        }
        expect(card.overflow).toBeLessThanOrEqual(1);
        expect(card.page).toBeLessThanOrEqual(1);
      } finally {
        await page.close();
      }
    });
  }
});
