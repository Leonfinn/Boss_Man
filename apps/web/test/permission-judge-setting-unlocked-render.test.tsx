import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { PermissionJudgeSetting } from "../src/pages/settings/Team";
import type { Company } from "../src/api";

// "Advice on permission cards" with the Act level switched on (BOS-339), the way the owner sees it once
// the safety gate is recorded and the level unlocked. The component reads the shared ACT_LEVEL_AVAILABLE
// constant, so this file forces it on; the locked and stored-act states are in permission-judge-setting-
// render.test.tsx. Renders the real component with the real styles.css in a headless browser at the
// owner's two devices and a phone, and checks the Act option and its help line appear inside the card
// with no sideways overflow.
vi.mock("@boss-man/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@boss-man/shared")>()),
  ACT_LEVEL_AVAILABLE: true,
}));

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
const shotPath = async (name: string) => (scratch ? join(scratch, `permission-judge-setting-${name}.png`) : null);

const company = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Boss Man Co",
  mission: null,
  paused: false,
  permissionJudge: "advise",
  agents: [],
} as unknown as Company;

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<PermissionJudgeSetting company={company} onChanged={() => {}} />)}</main></body></html>`;

const read = () => {
  const card = document.querySelector("section.card") as HTMLElement | null;
  const help = card?.querySelector("p.muted") as HTMLElement | null;
  const box = card?.getBoundingClientRect() ?? null;
  const r = help?.getBoundingClientRect() ?? null;
  return {
    text: card?.innerText ?? "",
    options: [...(card?.querySelectorAll("select option") ?? [])].map((o) => (o as HTMLOptionElement).value),
    inside: !r || !box || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5),
    overflow: card ? card.scrollWidth - card.clientWidth : 0,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("advice on permission cards, act unlocked (BOS-339)", () => {
  for (const d of devices) {
    it(`${d.name}: the Act option and its help line show inside the card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.options).toEqual(["advise", "watch", "off", "act"]);
        expect(got.text).toContain("Act: settle routine work cards itself");
        expect(got.text).toContain("it stops after 20 cards an hour");
        expect(got.inside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`${d.name}-unlocked`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
