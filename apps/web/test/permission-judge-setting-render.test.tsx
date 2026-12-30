import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { PermissionJudgeSetting } from "../src/pages/settings/Team";
import type { Company } from "../src/api";

// A rendering check of "Advice on permission cards" (BOS-339). Act adds one option to the existing
// select and a line of help under it. This renders the real PermissionJudgeSetting with the real
// styles.css and reads it in a headless browser at the owner's two devices (Safari 1550 wide, the
// Brave foldable 1667×724) and a phone width, in the two states act ships in with the lock off (the
// default): the plain setting (no Act option) and a stored "act" read as Advise (the Act option plus
// the note). The unlocked state, with the Act help line, is in permission-judge-setting-unlocked-
// render.test.tsx. It checks the words the owner reads are on screen, that any help line sits inside
// its card, and that the section doesn't scroll sideways or spill past its card.
//
// Skipped, not failed, where no browser is installed.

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
  agents: [],
} as unknown as Company;

const pageFor = (c: Company) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<PermissionJudgeSetting company={c} onChanged={() => {}} />)}</main></body></html>`;

/** What the owner sees in the section, read from the rendered page. */
const read = () => {
  const card = document.querySelector("section.card") as HTMLElement | null;
  const help = card?.querySelector("p.muted") as HTMLElement | null;
  const box = card?.getBoundingClientRect() ?? null;
  const r = help?.getBoundingClientRect() ?? null;
  return {
    text: card?.innerText ?? "",
    options: [...(card?.querySelectorAll("select option") ?? [])].map((o) => (o as HTMLOptionElement).value),
    helpCount: card?.querySelectorAll("p.muted").length ?? 0,
    // The help line sits inside its card.
    inside: !r || !box || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5),
    // Nothing runs off the section or the page sideways.
    overflow: card ? card.scrollWidth - card.clientWidth : 0,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("advice on permission cards in a real browser (BOS-339)", () => {
  for (const d of devices) {
    it(`${d.name}: the locked section has no Act option and fits its card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(pageFor({ ...company, permissionJudge: "advise" }), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.options).toEqual(["advise", "watch", "off"]);
        expect(got.text).not.toContain("Act: settle routine work cards");
        expect(got.inside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`${d.name}-locked`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });

    it(`${d.name}: a stored Act reads as Advise, with its note inside the card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        // Act ships locked off (ACT_LEVEL_AVAILABLE is false), so a stored "act" shows the option and the
        // note saying it is treated as Advise. This is the state the owner sees if a stored act is found.
        await page.setContent(pageFor({ ...company, permissionJudge: "act" as Company["permissionJudge"] }), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.options).toContain("act");
        expect(got.text).toContain("Act is not switched on yet, so this setting is treated as Advise.");
        expect(got.helpCount).toBeGreaterThanOrEqual(1);
        expect(got.inside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`${d.name}-stored-act`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
