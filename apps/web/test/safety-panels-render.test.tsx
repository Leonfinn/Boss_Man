// BOS-5076: the fence and network guard panels in Settings stay inside a phone's width, with tappable buttons, in every state.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SafetyCards } from "../src/pages/settings/Runner";
import { API, launch, startVite, stubApi } from "./real-page";

const css = readFileSync(fileURLToPath(new URL("../src/styles.css", import.meta.url)), "utf8");
const browser = await launch();
const server = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

describe.skipIf(!server)("BOS-5076 Permissions on a phone, agents stopped", () => {
  it("gives the confirm button room to read, inside the screen", async () => {
    const tab = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      await stubApi(tab, {
        ...API,
        "/api/policy-rules": { company: [], global: [], defaults: [] },
        "/api/secrets": [],
        "/api/companies/c1/runner": { registered: true, sandbox: { level: "unavailable", missing: [], probe: null }, safety: { fence: { proven: false, runWithout: false, keptStopped: true }, guard: { proven: true, runWithout: false, keptStopped: false } } },
      });
      await tab.goto(`${server!.resolvedUrls.local[0]}#settings/c1/permissions`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      const button = tab.locator('[data-testid="fence-choose-off"]');
      await button.waitFor({ timeout: 30_000 });
      const box = await button.boundingBox();
      expect(box.width).toBeGreaterThanOrEqual(200);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    } finally {
      await tab.close();
    }
  }, 120_000);
});

const unchosen = { proven: false, runWithout: false, keptStopped: false };
const states = {
  "no choice": { fence: unchosen, guard: { ...unchosen, reason: "connected to the gateway." }, chatgpt: true },
  "asking again": { fence: { ...unchosen, askReason: "stopped_working" as const }, guard: { ...unchosen, askReason: "different_machine" as const, reason: "connected to the gateway." }, chatgpt: true },
  "kept stopped": { fence: { ...unchosen, keptStopped: true }, guard: { ...unchosen, keptStopped: true, reason: null }, chatgpt: true },
  "run without": { fence: { ...unchosen, runWithout: true }, guard: { ...unchosen, runWithout: true, reason: null } },
};

const page = (safety: (typeof states)[keyof typeof states]) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<SafetyCards company={{ id: "c1", name: "A-company-with-a-very-long-unbroken-name-indeed-Ltd" }} safety={safety} connected onChanged={() => {}} />)}</main></body></html>`;

type Measured = { overflow: number; panels: Array<{ spill: number; gap: number; buttons: Array<{ inside: boolean; height: number }> }> };

describe.skipIf(!browser)("BOS-5076 safety panels", () => {
  for (const [name, safety] of Object.entries(states)) {
    for (const width of [390, 1280]) {
      it(`${name} at ${width}: nothing wider than the screen, buttons inside their panel`, async () => {
        const tab = await browser!.newPage({ viewport: { width, height: 900 }, hasTouch: width < 500, isMobile: width < 500 });
        try {
          await tab.setContent(page(safety), { waitUntil: "load" });
          const got: Measured = await tab.evaluate(() => ({
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            panels: Array.from(document.querySelectorAll('[data-testid^="safety-card-"]'), (panel) => {
              const box = panel.getBoundingClientRect();
              const blocks = Array.from(panel.children, (c) => c.getBoundingClientRect());
              return {
                spill: panel.scrollWidth - panel.clientWidth,
                gap: Math.min(...blocks.slice(1).map((r, i) => r.top - blocks[i]!.bottom)),
                buttons: Array.from(panel.querySelectorAll("button"), (b) => {
                  const r = b.getBoundingClientRect();
                  return { inside: r.left >= box.left && r.right <= box.right && r.bottom <= box.bottom, height: r.height };
                }),
              };
            }),
          }));
          expect(got.overflow).toBeLessThanOrEqual(0);
          expect(got.panels.map((p) => p.buttons.length)).toEqual(name === "no choice" || name === "asking again" ? [2, 2] : [1, 1]);
          for (const p of got.panels) {
            expect(p.spill).toBeLessThanOrEqual(0);
            expect(p.gap, "paragraphs don't run together").toBeGreaterThanOrEqual(8);
            for (const b of p.buttons) {
              expect(b.inside).toBe(true);
              if (width < 500) expect(b.height).toBeGreaterThanOrEqual(44);
            }
          }
        } finally {
          await tab.close();
        }
      });
    }
  }
});
