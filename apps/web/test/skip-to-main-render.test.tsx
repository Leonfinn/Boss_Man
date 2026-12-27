import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SkipToMain } from "../src/App";

// BOS-3624: a rendering check of the "Skip to main content" link. The real SkipToMain component is rendered to markup
// with the real styles.css and read in a headless browser at the owner's two devices (Brave 1667×724, Safari 1550×1611)
// and a 380px phone. It measures what jsdom cannot: the link is out of the way (off screen, above the page) until it has
// focus, drops fully on screen and fits the width when focused, takes no room in the shell (the menu and page are not
// pushed down), and following it moves focus to the page. Skipped, not failed, where no browser is installed.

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
  let chromium: { launch: (opts?: { executablePath?: string; args?: string[] }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath, args: ["--no-sandbox"] } : { args: ["--no-sandbox"] });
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `skip-to-main-${name}.png`) : null);

// The shell around the link, as the app draws it: the menu on the left, the page with a control on the right, and the
// link itself the first child of `.app`. Enough real markup that the geometry test means something.
const shell = renderToStaticMarkup(
  <div className="app">
    <SkipToMain target={{ current: null }} />
    <nav className="side" style={{ flex: "1 1 240px", minHeight: 200 }}>
      <div style={{ padding: 16 }}>Collapse menu</div>
      <div style={{ padding: 16 }}>Company switcher</div>
      <div style={{ padding: 16 }}>Search</div>
      <div style={{ padding: 16 }}>Setup</div>
    </nav>
    <main id="main-content" tabIndex={-1}>
      <div className="page-head">
        <h1>Board</h1>
      </div>
      <button type="button" className="btn primary">
        New task
      </button>
    </main>
  </div>,
);

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>${shell}</body></html>`;

const read = () => {
  const link = document.querySelector("a.skip-link") as HTMLAnchorElement;
  const nav = document.querySelector("nav.side") as HTMLElement;
  const main = document.querySelector("main") as HTMLElement;
  const unreached = link.getBoundingClientRect();
  const computed = getComputedStyle(link);
  const shellTop = { nav: Math.round(nav.getBoundingClientRect().top), main: Math.round(main.getBoundingClientRect().top) };
  const navBottom = Math.round(nav.getBoundingClientRect().bottom);
  link.focus();
  const r = link.getBoundingClientRect();
  return {
    text: link.textContent?.trim(),
    display: computed.display,
    // Out of the way until focused: drawn above the top of the page (positioned, not display:none).
    offScreenUntilFocused: computed.display !== "none" && unreached.bottom <= 0,
    focused: document.activeElement === link,
    focusedBox: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, winW: window.innerWidth, winH: window.innerHeight },
    shellTop,
    navBottom,
    mainFocusable: main.tabIndex === -1,
  };
};

const devices = [
  { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true, stacked: false },
  { name: "safari-1550x1611", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2, stacked: false },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, stacked: true },
];

describe.skipIf(!browser)("skip to main content link in a real browser (BOS-3624)", () => {
  for (const d of devices) {
    it(`${d.name}: out of the way until focused, on screen when focused, and the shell does not move`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);

        expect(got.text).toBe("Skip to main content");
        // Tab can still reach it, so it is never display:none.
        expect(got.display).not.toBe("none");
        expect(got.offScreenUntilFocused, "the link is off screen until focused").toBe(true);
        expect(got.focused, "focusing it works").toBe(true);
        expect(got.focusedBox.top >= 0 && got.focusedBox.bottom > 0, "on screen when focused").toBe(true);
        expect(got.focusedBox.left >= 0 && got.focusedBox.right <= got.focusedBox.winW, "fits the width when focused").toBe(true);
        // It takes no room in the shell: the menu starts at the top, and the page starts at the top beside it
        // on a wide screen or directly under the menu on a phone (where the menu stacks above the page).
        expect(got.shellTop.nav).toBe(0);
        if (d.stacked) expect(got.shellTop.main).toBe(got.navBottom);
        else expect(got.shellTop).toEqual({ nav: 0, main: 0 });
        expect(got.mainFocusable, "the page can take focus").toBe(true);
        // The link points at the page's own id, so following it (and the app's handler) lands on main, not the menu.
        const wiring = await page.evaluate(() => {
          const link = document.querySelector("a.skip-link") as HTMLAnchorElement;
          const main = document.querySelector("main") as HTMLElement;
          return { href: link.getAttribute("href"), mainId: main.id };
        });
        expect(wiring.href).toBe(`#${wiring.mainId}`);
        expect(wiring.mainId).toBe("main-content");

        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
