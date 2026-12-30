import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { StoppedAddonsLine } from "../src/pages/settings/ThisHost";
import type { HostFactsView } from "../src/host-facts-display";
import { contentEdgeProblems } from "./content-edge";

// A rendering check of the stopped-add-ons line on Settings → This host (BOS-4485): the real component and the real
// styles.css in a headless browser at the owner's devices and a 390/380 px phone, for every stopped-add-on wording
// (each add-on alone and all together). It checks the words are on screen and that nothing runs off the card's
// content edge, not that a class exists. Skipped, not failed, where no browser is installed.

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
const view = (stopped: string[]): HostFactsView => ({
  hostName: "host-a",
  reportedAt: "2026-12-21T09:00:00Z",
  ownerFacts: [],
  facts: Object.fromEntries(stopped.map((a) => [`addon.${a}`, { value: "taken_down", source: "host" as const, at: "2026-12-21T09:00:00Z" }])),
});

const html = (d: HostFactsView) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } .app { flex-wrap: nowrap; } .app > nav { flex: 0 0 232px; } main { padding: 32px 40px 56px; }
</style></head><body><div class="app"><nav class="side" aria-label="Main"></nav><main>
<section class="card" aria-labelledby="this-host-h" style="display: flex; flex-direction: column; gap: 14px">
<h2 id="this-host-h" style="font-size: 17px; font-weight: 600">This host</h2>
${renderToStaticMarkup(<StoppedAddonsLine d={d} />)}
</section>
</main></div></body></html>`;

const cases: { name: string; stopped: string[]; must: string[] }[] = [
  { name: "penpot", stopped: ["penpot"], must: ["design-tool (Penpot) add-on is stopped", "To start Penpot again"] },
  { name: "ntfy", stopped: ["ntfy"], must: ["phone-notification add-on is stopped", "start its containers"] },
  { name: "tailscale", stopped: ["tailscale"], must: ["private-network add-on is stopped"] },
  { name: "all-three", stopped: ["penpot", "ntfy", "tailscale"], must: ["phone-notification, design-tool (Penpot), private-network add-ons are stopped"] },
];

const read = () => {
  const card = document.querySelector("section.card") as HTMLElement;
  const head = card.querySelector("h2") as HTMLElement;
  const line = card.querySelector('[data-testid="stopped-addons"]') as HTMLElement | null;
  const cb = card.getBoundingClientRect();
  const hb = head.getBoundingClientRect();
  const lb = line?.getBoundingClientRect();
  return {
    text: line?.innerText ?? "",
    visible: !!line && !!lb && lb.width > 0 && lb.height > 0,
    inside: !!lb && lb.left >= cb.left - 0.5 && lb.right <= cb.right + 0.5,
    belowHeading: !!lb && lb.top >= hb.bottom - 0.5,
    overflow: card.scrollWidth - card.clientWidth,
    lineOverflow: line ? line.scrollWidth - line.clientWidth : 0,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("stopped add-ons line on This host in a real browser (BOS-4485)", () => {
  for (const dev of devices) {
    for (const c of cases) {
      it(`${dev.name} / ${c.name}: the stopped line is on screen and stays inside the card`, async () => {
        const page = await browser!.newPage({ viewport: dev.viewport, deviceScaleFactor: dev.deviceScaleFactor, hasTouch: dev.hasTouch, isMobile: dev.isMobile });
        try {
          await page.setContent(html(view(c.stopped)), { waitUntil: "load" });
          const got = await page.evaluate(read);
          expect(got.visible).toBe(true);
          for (const s of c.must) expect(got.text).toContain(s);
          expect(got.inside).toBe(true);
          expect(got.belowHeading).toBe(true);
          expect(got.overflow).toBeLessThanOrEqual(1);
          expect(got.lineOverflow).toBeLessThanOrEqual(1);
          expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".card" })).toEqual([]);
          if (scratch && dev.name === "phone-390" && c.name === "penpot") await page.screenshot({ path: `${scratch}/this-host-stopped-${dev.name}.png`, fullPage: true });
        } finally {
          await page.close();
        }
      });
    }
  }
});
