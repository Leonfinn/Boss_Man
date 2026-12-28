// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ThisHost, reportedProblems } from "../src/pages/settings/ThisHost";
import type { HostFactsView } from "../src/host-facts-display";
import { contentEdgeProblems } from "./content-edge";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-4655: Settings → This host on an image install (hostName: null, only container.* facts reported by the updater).
// Unanswered owner-only facts must not raise a standing "2 missing" warning, the intro must reflect updater container
// readings rather than a host deployer, and the rendered panel must stay inside its card on desktop and phone.

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

const at = new Date(Date.now() - 60_000).toISOString();
const imageInstallView: HostFactsView = {
  hostName: null,
  reportedAt: at,
  ownerFacts: ["network.publicAddress", "repo.deployKeyAdded"],
  deployerScript: { state: "none" },
  reportAge: null,
  impact: { runnersTotal: 1, runnersConnected: 1, runsGoing: 0 },
  handling: {},
  facts: {
    "container.boss-man-db-1.memoryBytes": { value: "314572800", source: "host", at },
    "container.boss-man-runner-acme.logLimitBytes": { value: "52428800", source: "host", at },
    "container.boss-man-runner-acme.memoryBytes": { value: "2147483648", source: "host", at },
    "container.boss-man-runner-acme.memoryLimitBytes": { value: "6442450944", source: "host", at },
    "container.server-blue.logLimitBytes": { value: "10485760", source: "host", at },
    "container.server-blue.memoryBytes": { value: "943718400", source: "host", at },
    "container.server-blue.memoryLimitBytes": { value: "2147483648", source: "host", at },
  },
};

let html = "";
beforeAll(async () => {
  localStorage.setItem("bossman.hostFacts.open", "1");
  stubFetchByUrl({ "/api/host-facts": imageInstallView });
  const { container, findByTestId } = (await import("@testing-library/react")).render(<ThisHost />);
  await findByTestId("host-facts");
  html = container.innerHTML;
});

afterAll(async () => {
  const { cleanup } = await import("@testing-library/react");
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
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
const shotPrefix = process.env.BOSSMAN_SHOT_PREFIX ?? "after";

const doc = () => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } .app { flex-wrap: wrap; } main { padding: 20px 16px 40px; }
@media (min-width: 641px) { .app { flex-wrap: nowrap; } .app > nav { flex: 0 0 232px; } main { padding: 32px 40px 56px; } }
</style></head><body><div class="app"><nav class="side" aria-label="Main"></nav><main>${html}</main></div></body></html>`;

const devices = [
  { name: "1667", width: 1667, height: 724, deviceScaleFactor: 3, hasTouch: true },
  { name: "390", width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true },
];

describe("Settings → This host on an image install with container.* facts only (BOS-4655)", () => {
  it("does not count unanswered owner-only facts as missing when hostName is null", () => {
    expect(reportedProblems(imageInstallView)).toEqual({ missing: [], failing: [], addonsDown: [] });
    // Source installs with a hostName still count unanswered owner facts as missing.
    expect(reportedProblems({ ...imageInstallView, hostName: "host-a" }).missing).toEqual(["network.publicAddress", "repo.deployKeyAdded"]);
  });

  it("renders updater container wording with no amber missing tag or deploy-key warning", () => {
    expect(html).toContain("Container memory and limit readings last reported by the updater");
    expect(html).toContain("no host deployer");
    expect(html).toContain("reported by the updater");
    expect(html).not.toContain('data-testid="host-facts-problems"');
    expect(html).not.toContain('data-testid="host-facts-problem-detail"');
    expect(html).not.toContain("2 missing");
  });

  describe.skipIf(!browser)("real-browser layout and screenshots", () => {
    for (const d of devices) {
      it(`${d.name}: panel stays inside its card with no missing warning`, async () => {
        const page = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch });
        try {
          await page.setContent(doc(), { waitUntil: "load" });
          const m = await page.evaluate(() => {
            const card = document.querySelector("section.card") as HTMLElement;
            const intro = card.querySelector("p.muted") as HTMLElement;
            return {
              introText: intro?.innerText ?? "",
              hasProblemsTag: !!card.querySelector('[data-testid="host-facts-problems"]'),
              hasProblemDetail: !!card.querySelector('[data-testid="host-facts-problem-detail"]'),
              pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              cardOverflow: card.scrollWidth - card.clientWidth,
            };
          });
          if (scratch) await page.screenshot({ path: resolve(scratch, `this-host-image-${shotPrefix}-${d.name}.png`), fullPage: true });
          expect(m.hasProblemsTag).toBe(false);
          expect(m.hasProblemDetail).toBe(false);
          expect(m.introText).toContain("updater");
          expect(m.pageOverflow).toBeLessThanOrEqual(0);
          expect(m.cardOverflow).toBeLessThanOrEqual(1);
          expect(await page.evaluate(contentEdgeProblems, { boxSelector: "section.card" })).toEqual([]);
        } finally {
          await page.close();
        }
      });
    }
  });
});
