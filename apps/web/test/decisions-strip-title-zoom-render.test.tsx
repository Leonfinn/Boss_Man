import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { FilterHiddenLine } from "../src/pages/Decisions";

// BOS-3961: on the Decisions page the status strip titles (`.strip.stack-narrow .strip-title`) were clamped to 2
// lines. At 400% zoom (a 1280 px window is 320 CSS px wide) a title wraps to 3 lines and was cut off mid-sentence
// ("… "Add a…"). The strip now grows to show the whole title. This renders the real strips with the real
// styles.css in a headless browser at 320 px (400% zoom), 390 px (phone) and the Brave foldable's 1667 px (touch,
// where the strips also stack), and checks that every title's text is fully inside its own box (nothing hidden by
// a clamp or overflow), that no line clamp is set, and that the page does not scroll sideways.
// Skipped, not failed, where no browser is installed (CI's web-browser job has one).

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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `decisions-strip-title-zoom-${name}.png`) : null);

const noop = () => {};
const PLAN_TITLE = `Approve Priya - Product Manager's plan for "Add a pricing page"`;
// The "being re-checked" strip, as Decisions.tsx writes it (a `strip amber stack-narrow` list item with a bold title).
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
  <>
    <ul data-testid="recheck-lines" style={{ listStyle: "none", padding: 0, margin: "12px 0" }}>
      <li className="strip amber stack-narrow" style={{ marginBottom: 6 }}>
        <strong className="strip-title">{PLAN_TITLE}</strong>
        <div style={{ fontSize: 13 }}>Being re-checked by the CEO. Back on your list within the hour unless it is confirmed or closed first.</div>
      </li>
    </ul>
    <ul style={{ listStyle: "none", padding: 0, margin: "12px 0" }}>
      <li className="strip amber stack-narrow" style={{ marginBottom: 6 }}>
        <strong className="strip-title">{`${PLAN_TITLE}, with a new header, a price table and a short FAQ`}</strong>
        <div style={{ fontSize: 13 }}>Being re-checked by the CEO.</div>
      </li>
    </ul>
    <FilterHiddenLine count={12} filterName={'"Boss Man Website" and "permission"'} onShowAll={noop} />
  </>,
)}</main></body></html>`;

/** For every strip title: is all its text inside the title's own box, and is a line clamp set? */
const read = () => ({
  sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  titles: [...document.querySelectorAll<HTMLElement>(".strip.stack-narrow .strip-title")].map((el) => {
    const box = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const text = range.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      text: (el.textContent ?? "").trim().slice(0, 30),
      textBelowBox: text.bottom - box.bottom,
      hiddenHeight: el.scrollHeight - el.clientHeight,
      clamp: cs.getPropertyValue("-webkit-line-clamp"),
      lines: Math.round(text.height / parseFloat(cs.lineHeight === "normal" ? String(parseFloat(cs.fontSize) * 1.2) : cs.lineHeight)),
    };
  }),
});

const devices = [
  { name: "zoom-400-320", viewport: { width: 320, height: 640 }, deviceScaleFactor: 4, hasTouch: false, isMobile: false, wraps: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, wraps: false },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true, isMobile: false, wraps: false },
];

describe.skipIf(!browser)("Decisions status strip titles in a real browser (BOS-3961)", () => {
  for (const d of devices) {
    it(`${d.name}: every strip title shows in full, with no clamp and no sideways scroll`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.titles.length).toBeGreaterThanOrEqual(2);
        for (const t of got.titles) {
          // No line clamp, and none of the title's text sits below its box or is hidden by overflow.
          expect(t.clamp, t.text).toBe("none");
          expect(t.textBelowBox, t.text).toBeLessThanOrEqual(1);
          expect(t.hiddenHeight, t.text).toBeLessThanOrEqual(1);
        }
        // At 400% zoom the plan title needs 3 lines: more than the old 2-line clamp could show.
        if (d.wraps) expect(Math.max(...got.titles.map((t) => t.lines))).toBeGreaterThanOrEqual(3);
        expect(got.sideways).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
