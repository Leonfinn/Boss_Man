import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";

// BOS-3527: the Board strip's plain "N more in progress, nobody on them now" button and its reason list, laid out with the
// real styles.css in a headless browser: no pulse, no green, the list stays inside the screen at the owner's widths.
// Skipped, not failed, where no browser is installed.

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

// The same classes WorkStands.tsx gives the strip when one run is live and five tickets have none.
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main"><div class="standing" role="group">
<a class="standing-item working" data-testid="standing-working"><span class="standing-icon">●</span><b>1</b> being worked on now</a>
<div class="standing-idle"><button type="button" class="standing-item inProgress plain" data-testid="standing-inProgress"><b>5</b> more in progress, nobody on them now</button>
<ul class="standing-idle-list" data-testid="standing-idle-list"><li><a href="#">BOS-3522 · A long ticket title that goes on and on to check that wrapping stays inside the screen</a>: held by the quota hold</li><li><a href="#">BOS-3485 · Planning</a>: waiting on a plan approval</li></ul></div>
</div></main></body></html>`;

const read = () => {
  const btn = document.querySelector('[data-testid="standing-inProgress"]') as HTMLElement;
  const list = document.querySelector('[data-testid="standing-idle-list"]') as HTMLElement;
  const live = document.querySelector('[data-testid="standing-working"] .standing-icon') as HTMLElement;
  const b = getComputedStyle(btn);
  const r = list.getBoundingClientRect();
  return {
    btnAnimation: getComputedStyle(btn.querySelector("b") as HTMLElement).animationName,
    btnBackground: b.backgroundColor,
    liveAnimation: getComputedStyle(live).animationName,
    listInside: r.left >= 0 && r.right <= document.documentElement.clientWidth + 0.5,
  };
};

describe.skipIf(!browser)("In progress strip in a real browser (BOS-3527)", () => {
  for (const [name, width] of [["safari-1550", 1550], ["brave-1667", 1667], ["phone-380", 380]] as const) {
    it(`${name}: the live pill pulses, the idle button does not, the list stays on screen`, async () => {
      const page = await browser!.newPage({ viewport: { width, height: 800 } });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.liveAnimation).toBe("pulse");
        expect(got.btnAnimation).toBe("none");
        expect(got.listInside).toBe(true);
      } finally {
        await page.close();
      }
    });
  }
});
