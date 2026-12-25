// @vitest-environment jsdom
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DeviceReport } from "@boss-man/shared";
import { ThisHost } from "../src/pages/Settings";
import { contentEdgeProblems } from "./content-edge";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-4563: Settings → This host reported facts on a phone. The real ThisHost component and the real
// styles.css are rendered with seeded facts (a long fact name, short values like "running", long values
// like a compose list) and measured in a headless browser at the recorded device profiles and 390px.
// On a phone each value sits under its name at the panel's width, short values stay on one line, and
// nothing crosses the panel's content edge. Skipped, not failed, where no browser is installed.

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

const at = new Date(Date.now() - 60_000).toISOString();
const view = {
  hostName: "host-a",
  reportedAt: at,
  ownerFacts: [],
  deployerScript: { state: "current" },
  facts: {
    "addon.ntfy": { value: "running", source: "host", at },
    "addon.penpot": { value: "running", source: "host", at },
    "addon.tailscale": { value: "running", source: "host", at },
    "check.container_status.stopped.names": { value: "bm-worker-1 (exited, exit 137, 2 hours ago); bm-cache-1 (exited, exit 255, 5 minutes ago)", source: "host", at },
    "check.container_status.notRunning": { value: "2", source: "host", at },
    "compose.files": { value: "deploy/deployer.yml,deploy/bluegreen.yml,deploy/tailscale.yml,deploy/web.yml", source: "host", at },
    "compose.liveColour": { value: "blue", source: "host", at },
    "network.addresses": { value: "192.168.1.25,172.19.0.1,172.18.0.1,172.17.0.1,172.30.0.24,172.20.0.1", source: "host", at },
    "repo.probe": { value: "failed", source: "host", at },
  },
};

let html = "";
beforeAll(async () => {
  localStorage.setItem("bossman.hostFacts.open", "1");
  stubFetchByUrl({ "/api/host-facts": view });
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
  setViewportSize: (v: { width: number; height: number }) => Promise<void>;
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
const doc = () => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } .app { flex-wrap: wrap; } main { padding: 20px 16px 40px; }
@media (min-width: 641px) { .app { flex-wrap: nowrap; } .app > nav { flex: 0 0 232px; } main { padding: 32px 40px 56px; } }
</style></head><body><div class="app"><nav class="side" aria-label="Main"></nav><main>${html}</main></div></body></html>`;

type Measured = {
  pageOverflow: number;
  panelOverflow: number;
  rows: { key: string; dtLeft: number; dtRight: number; dtTop: number; ddLeft: number; ddRight: number; ddTop: number; lines: number; value: string }[];
};

const read = (): Measured => {
  const panelEl = document.querySelector("section.card") as HTMLElement;
  const panel = panelEl.getBoundingClientRect();
  const innerRight = panel.right - parseFloat(getComputedStyle(panelEl).borderRightWidth);
  let contentRight = -Infinity;
  for (const el of panelEl.querySelectorAll("*")) {
    const b = el.getBoundingClientRect();
    if (b.width > 0) contentRight = Math.max(contentRight, b.right);
  }
  const list = document.querySelector('[data-testid="host-facts"]') as HTMLElement;
  const rows = [...list.querySelectorAll("dt")].map((dt) => {
    const dd = dt.nextElementSibling as HTMLElement;
    const value = dd.querySelector(".host-fact-value") as HTMLElement;
    const lh = parseFloat(getComputedStyle(dd).lineHeight);
    return {
      key: dt.textContent ?? "",
      dtLeft: dt.getBoundingClientRect().left,
      dtRight: dt.getBoundingClientRect().right,
      dtTop: dt.getBoundingClientRect().top,
      ddLeft: dd.getBoundingClientRect().left,
      ddRight: dd.getBoundingClientRect().right,
      ddTop: dd.getBoundingClientRect().top,
      lines: Math.round(value.getBoundingClientRect().height / lh),
      value: value.textContent ?? "",
    };
  });
  return {
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    panelOverflow: contentRight - innerRight,
    rows,
  };
};

const profiles = (() => {
  const dir = resolve(process.cwd(), "test/device-profiles");
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => ({ file: f, parsed: DeviceReport.parse(JSON.parse(readFileSync(resolve(dir, f), "utf8"))) }))
      .map((p) => {
        const r = p.parsed.readings.find((x) => x.afterScroll) ?? p.parsed.readings[0]!;
        return { name: p.file.replace(/\.json$/, ""), width: r.width, height: r.height, deviceScaleFactor: r.pixelRatio, hasTouch: r.coarsePointer };
      });
  } catch {
    return [];
  }
})();

const devices = [...profiles, { name: "phone-390", width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true }];

describe.skipIf(!browser)("This host phone facts layout in a real browser (BOS-4563)", () => {
  it("built the real panel with the reported facts open", () => {
    expect(html).toContain('data-testid="host-facts"');
    expect(html).toContain("addon.ntfy");
    expect(html).toContain("running");
  });

  for (const d of devices) {
    it(`${d.name}: phone stacks values under names; laptop keeps two columns and nothing overflows`, async () => {
      const page = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch });
      try {
        await page.setContent(doc(), { waitUntil: "load" });
        const m = await page.evaluate(read);
        expect(m.pageOverflow, "the page does not scroll sideways").toBeLessThanOrEqual(0);
        expect(m.panelOverflow, "nothing overflows the panel").toBeLessThanOrEqual(0);
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: "section.card" })).toEqual([]);
        if (d.width <= 640) {
          const listWidth = Math.max(...m.rows.map((r) => r.ddRight)) - Math.min(...m.rows.map((r) => r.ddLeft));
          for (const r of m.rows) {
            expect(Math.abs(r.ddLeft - r.dtLeft), `${r.key} value starts at its label's left`).toBeLessThanOrEqual(1);
            expect(r.ddTop, `${r.key} value sits under its label`).toBeGreaterThanOrEqual(r.dtTop);
            expect(r.ddRight - r.ddLeft, `${r.key} value keeps the row's width`).toBeGreaterThanOrEqual(listWidth - 1);
          }
          for (const key of ["addon.ntfy", "addon.penpot", "addon.tailscale", "compose.liveColour"]) {
            expect(m.rows.find((r) => r.key === key)!.lines, `${key} stays on one line`).toBe(1);
          }
          for (const key of ["check.container_status.stopped.names", "compose.files", "network.addresses"]) {
            expect(m.rows.find((r) => r.key === key)!.lines, `${key} wraps onto more than one line`).toBeGreaterThan(1);
          }
        } else {
          const labelRight = Math.max(...m.rows.map((r) => r.dtRight));
          for (const r of m.rows) {
            expect(r.ddLeft, `${r.key} value starts after the label column`).toBeGreaterThanOrEqual(labelRight);
            expect(Math.abs(r.dtTop - r.ddTop), `${r.key} label aligned with its value`).toBeLessThanOrEqual(1);
          }
        }
        if (scratch) await page.screenshot({ path: resolve(scratch, `host-facts-phone-${d.name}.png`), fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
