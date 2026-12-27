import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { WorkStands } from "../src/components/WorkStands";

// BOS-3527: the real WorkStands component (rendered to markup, not hand-copied HTML) laid out with the real styles.css in
// a headless browser: the live pill pulses, the idle button does not, the reason list stays on screen, and with nobody
// running the strip is one plain row on a phone. Skipped, not failed, where no browser is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>;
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

const counts = { inProgress: 6, nextUp: 0, beingChecked: 0, watching: 0 };
const idle = [
  { id: "a", ref: "BOS-3522", title: "A long ticket title that goes on and on to check that wrapping stays inside the screen", reason: "held by the quota hold" },
  { id: "b", ref: "BOS-3485", title: "Planning", reason: "waiting on a plan approval" },
];
const page = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${body}</main></body></html>`;
const livePage = page(renderToStaticMarkup(<WorkStands counts={counts} working={1} idle={idle} startOpen />));
const nobodyPage = page(renderToStaticMarkup(<WorkStands counts={counts} working={0} idle={idle} />));

const read = () => {
  const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const btn = q("standing-inProgress")!;
  const live = q("standing-working");
  const list = q("standing-idle-list");
  const strip = q("work-stands")!;
  return {
    btnAnimation: getComputedStyle(btn.querySelector("b") as HTMLElement).animationName,
    liveAnimation: live ? getComputedStyle(live.querySelector(".standing-icon") as HTMLElement).animationName : null,
    hasLive: !!live,
    listInside: list ? list.getBoundingClientRect().right <= document.documentElement.clientWidth + 0.5 && list.getBoundingClientRect().left >= 0 : null,
    stripHeight: strip.getBoundingClientRect().height,
    btnHeight: btn.getBoundingClientRect().height,
  };
};

describe.skipIf(!browser)("In progress strip in a real browser (BOS-3527)", () => {
  for (const [name, width] of [["safari-1550", 1550], ["brave-1667", 1667], ["phone-380", 380]] as const) {
    it(`${name}: the live pill pulses, the idle button does not, the list stays on screen`, async () => {
      const p = await browser!.newPage({ viewport: { width, height: 800 } });
      try {
        await p.setContent(livePage, { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.liveAnimation).toBe("pulse");
        expect(got.btnAnimation).toBe("none");
        expect(got.listInside).toBe(true);
      } finally {
        await p.close();
      }
    });
    it(`${name}: with nobody running there is no live pill and the strip is one row`, async () => {
      const p = await browser!.newPage({ viewport: { width, height: 800 } });
      try {
        await p.setContent(nobodyPage, { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.hasLive).toBe(false);
        expect(got.btnAnimation).toBe("none");
        // One row: the strip is no taller than its one button plus its own padding (a second wrapped row would double it).
        expect(got.stripHeight).toBeLessThan(got.btnHeight * 1.8);
      } finally {
        await p.close();
      }
    });
  }
});
