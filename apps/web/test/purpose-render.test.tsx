import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { PurposeSetting } from "../src/pages/settings/Purpose";
import type { Company } from "../src/api";

// BOS-3256: a real-browser check of Settings → Company → Purpose and toggles, as a company that has already
// picked a purpose (the state a new company lands in). Renders the real component with the real styles.css
// and reads it in a headless browser at the owner's two devices and a 390 px phone. It checks the purpose
// cards sit side by side when there is room and stack on a phone, the toggle list fits, and nothing runs off
// the card. Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `purpose-settings-${name}.png`) : null);

const company: Company = {
  id: "c1",
  name: "Fernleaf Studio",
  mission: null,
  paused: false,
  purpose: "documents",
  purposeToggles: { setupCodeSteps: false, hireRolesFirst: ["Writer", "Researcher"], documentsCloseWithoutRepo: true, usabilityGateNoCode: true, codeRules: false, codeLessonSkills: false, homelabSkills: false, infraReviewOffered: false, decisionRecords: false, mergeTrain: false },
  agents: [],
} as Company;

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="card" style="padding:16px"><h1>Settings</h1>${renderToStaticMarkup(<PurposeSetting company={company} onChanged={() => {}} />)}</div></main></body></html>`;

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };
const read = () => {
  const main = document.querySelector("main") as HTMLElement;
  const labels = [...document.querySelectorAll(".card fieldset label")].map((l) => {
    const r = (l as HTMLElement).getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } as Box;
  });
  const toggles = [...document.querySelectorAll('input[type="checkbox"]')].map((i) => {
    const r = (i as HTMLElement).getBoundingClientRect();
    return { width: r.width, height: r.height } as Box;
  });
  return { labels, toggles, overflow: main.scrollWidth - main.clientWidth, mainWidth: main.clientWidth };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

// BOS-3941: the owner's case: Purpose not set, merge train on. The boxes show what the company really does, each with its
// source line, and nothing runs off the page at the three devices.
const unsetCompany: Company = { id: "c2", name: "Fernleaf Studio", mission: null, paused: false, mergeTrainOn: true, agents: [] } as Company;
const unsetHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="card" style="padding:16px"><h1>Settings</h1>${renderToStaticMarkup(<PurposeSetting company={unsetCompany} onChanged={() => {}} />)}</div></main></body></html>`;

describe.skipIf(!browser)("Purpose not set, merge train on, in a real browser (BOS-3941)", () => {
  for (const d of devices) {
    it(`${d.name}: the merge train box is ticked, each box has its source line, and nothing runs off the page`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(unsetHtml, { waitUntil: "load" });
        const got = await page.evaluate(() => {
          const main = document.querySelector("main") as HTMLElement;
          const rows = [...document.querySelectorAll('label:has(input[type="checkbox"])')].map((l) => {
            const r = (l as HTMLElement).getBoundingClientRect();
            return { text: l.textContent ?? "", checked: (l.querySelector("input") as HTMLInputElement).checked, right: r.right, height: r.height };
          });
          return { rows, mainWidth: main.clientWidth, overflow: main.scrollWidth - main.clientWidth };
        });
        const train = got.rows.find((r) => r.text.includes("Merge approved work in order"))!;
        expect(train.checked).toBe(true);
        expect(train.text).toContain("Limits and checks");
        expect(got.rows).toHaveLength(9);
        for (const r of got.rows) {
          expect(r.height).toBeGreaterThan(0);
          expect(r.right).toBeLessThanOrEqual(got.mainWidth + 1);
        }
        expect(got.overflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`notset-${d.name}`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});

describe.skipIf(!browser)("Settings → Company → Purpose and toggles in a real browser (BOS-3256)", () => {
  for (const d of devices) {
    it(`${d.name}: the four purpose cards fit, stack on a phone, and nothing runs off the page`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.labels).toHaveLength(4);
        for (const b of got.labels) {
          expect(b.width).toBeGreaterThan(0);
          expect(b.height).toBeGreaterThan(0);
          // Nothing runs off the page.
          expect(b.right).toBeLessThanOrEqual(got.mainWidth + 1);
        }
        // The four cards stack on a phone and sit side by side where there is room, so the phone wraps into
        // more rows than the desktop does.
        const rows = new Set(got.labels.map((b) => Math.round(b.top))).size;
        if (d.viewport.width < 500) expect(rows).toBeGreaterThan(1);
        else expect(rows).toBeLessThan(4);
        // Each toggle checkbox is a real target the owner can hit, not a hairline.
        for (const t of got.toggles) expect(t.height).toBeGreaterThanOrEqual(12);
        expect(got.overflow).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
