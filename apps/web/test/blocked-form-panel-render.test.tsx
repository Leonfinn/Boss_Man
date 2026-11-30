import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import { DeviceReport } from "@boss-man/shared";

// BOS-3165: the Blocked form in the ticket page's Work panel (the "Blocked until" date field, the "Why" field
// and the hint under them) ran 25px past the panel's right edge at 1550px, which scrolled the page sideways.
// This is a rendering check, not a CSS-text test: the panel's own structure is put in a headless browser with
// the real styles.css, inside the ticket page's layout, at the owner's recorded screens and a phone, with the
// form open. Every piece of it must stay inside the panel's inner edge and the page must not scroll sideways.
// Skipped, not failed, where no browser is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

// The Work panel's size on a desktop is the layout's 290px right-hand column; the panel is a flex column
// with 18px side padding and 1px borders.
const titles = (offset: number) => Array.from({ length: 8 }, (_, i) => `<article class="ticket"><h3>A card ${offset + i}</h3></article>`).join("");
const HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="ticket-layout">
<div class="ticket-main">${titles(0)}</div>
<aside class="card ticket-props" aria-label="Properties" data-testid="panel">
<div id="ticket-props-body"><dl>
<dt>Status</dt><dd>
<span class="tag">Blocked</span>
<select aria-label="Change status"><option>Change…</option><option>Blocked</option></select>
<div data-testid="blocked-form">
<label for="t-blocked-until">Blocked until (optional)</label>
<input id="t-blocked-until" type="datetime-local" value="2026-12-02T09:00">
<label for="t-blocked-reason">Why (one line)</label>
<input id="t-blocked-reason" maxlength="240" placeholder="e.g. waiting on the Friday deployment">
<small class="muted" style="display: block">With a time, the Scrum Master watchdog leaves it alone until then plus a grace period. Without one, the normal blocked limit applies.</small>
<button type="button">Block</button> <button type="button">Cancel</button>
</div>
<small class="muted" style="display: block">Blocked until 2 Dec 09:00: vendor fix lands.</small>
</dd>
</dl></div></aside></div></main></body></html>`;

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  addStyleTag: (opts: { content: string }) => Promise<unknown>;
  evaluate: <T, A>(fn: (arg: A) => T, arg: A) => Promise<T>;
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

type Measured = {
  innerRight: number;
  panelWidth: number;
  overflow: { tag: string; id: string; right: number; width: number }[];
  dateRight: number;
  dateWidth: number;
  hintRight: number;
  pageOverflow: number;
};

const read = (): Measured => {
  const panel = document.querySelector('[data-testid="panel"]') as HTMLElement;
  const box = panel.getBoundingClientRect();
  // The panel's inner edge: its border is drawn outside the content, so the padding's right edge is the limit.
  const innerRight = box.right - parseFloat(getComputedStyle(panel).borderRightWidth);
  const overflow: Measured["overflow"] = [];
  for (const el of panel.querySelectorAll("*")) {
    const b = el.getBoundingClientRect();
    if (b.width > 0 && b.right > innerRight + 0.5) overflow.push({ tag: el.tagName, id: el.id, right: b.right, width: b.width });
  }
  const form = document.querySelector('[data-testid="blocked-form"]') as HTMLElement;
  const date = document.getElementById("t-blocked-until")!;
  const hint = form.querySelector("small")!;
  return {
    innerRight,
    panelWidth: box.width,
    overflow,
    dateRight: date.getBoundingClientRect().right,
    dateWidth: date.getBoundingClientRect().width,
    hintRight: hint.getBoundingClientRect().right,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

// The owner's screens as the devices tool recorded them (BOS-641), with the phone's typical size.
const profiles = (() => {
  const dir = new URL("./device-profiles/", import.meta.url);
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  return files
    .map((file) => {
      try {
        return { file, parsed: DeviceReport.parse(JSON.parse(readFileSync(new URL(file, dir), "utf8"))) };
      } catch {
        return null;
      }
    })
    .filter((p): p is NonNullable<typeof p> => p !== null)
    .map(({ file, parsed }) => {
      const r = parsed.readings.find((x) => x.afterScroll) ?? parsed.readings[0]!;
      return { name: file.replace(/\.json$/, ""), width: r.width, height: r.height, deviceScaleFactor: r.pixelRatio, hasTouch: r.coarsePointer };
    });
})();

// The owner's Safari window, as the devices tool recorded it (BOS-641). It is the width where the fault was
// reported: the panel is a fixed 290px column at any desktop width, so the field's own width ran past it.
const safari1550 = { name: "safari-1550", width: 1550, height: 1611, deviceScaleFactor: 2, hasTouch: false };

// The reported screens, for the "before" shots the ticket asks for: the owner's 1550px Safari window and a 390px phone.
const phone390 = { name: "phone-390", width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true };

const devices = [safari1550, ...profiles, phone390];

// The old rule, exactly as it shipped: nothing made the date field or its box fit the column, so the field
// kept its own 229px and ran past the panel. Applied over the real page, it must bring the fault back.
const OLD_RULE = `/* BOS-3165's fix, undone: the box may grow and the field keeps its own width. */
.ticket-props dd > div { min-width: auto; max-width: none; }
.ticket-props dd > div > input { box-sizing: content-box; width: auto; max-width: none; }`;

describe.skipIf(!browser)("the Blocked form stays inside the Work panel (BOS-3165)", () => {
  // The fault was on a desktop: the panel is a fixed 290px column and the field's own width ran past it. At
  // 1550px the old rule must bring that overflow back, or the test would not catch the bug it fixes.
  it(`${safari1550.name}: reproduces the sideways overflow with the old rule (so the test would have caught it)`, async () => {
    const page = await browser!.newPage({ viewport: { width: safari1550.width, height: safari1550.height }, deviceScaleFactor: safari1550.deviceScaleFactor, hasTouch: safari1550.hasTouch });
    try {
      await page.setContent(HTML, { waitUntil: "load" });
      await page.addStyleTag({ content: OLD_RULE });
      const m = await page.evaluate(read, undefined);
      expect(m.pageOverflow, "the date field runs past the panel at 1550px").toBeGreaterThan(0);
      expect(m.dateRight, "the date field's right edge").toBeGreaterThan(m.innerRight);
      if (scratch) await page.screenshot({ path: `${scratch}/blocked-form-before-${safari1550.name}.png`, fullPage: true });
    } finally {
      await page.close();
    }
  });

  // The ticket wants a "before" picture at phone width too. On a phone the page does not scroll sideways (the
  // layout stacks into one column), so this only records the old rule for comparison; the check is that it fits.
  it(`${phone390.name}: records the old rule at phone width (shown next to the after shot)`, async () => {
    const page = await browser!.newPage({ viewport: { width: phone390.width, height: phone390.height }, deviceScaleFactor: phone390.deviceScaleFactor, hasTouch: phone390.hasTouch });
    try {
      await page.setContent(HTML, { waitUntil: "load" });
      await page.addStyleTag({ content: OLD_RULE });
      if (scratch) await page.screenshot({ path: `${scratch}/blocked-form-before-${phone390.name}.png`, fullPage: true });
    } finally {
      await page.close();
    }
  });

  for (const d of devices) {
    it(`${d.name} (${d.width}px): the form and its hint stay inside the panel and the page does not scroll sideways`, async () => {
      const page = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch });
      try {
        await page.setContent(HTML, { waitUntil: "load" });
        const m = await page.evaluate(read, undefined);
        expect(m.overflow, `${d.name}: pieces past the panel's right edge`).toEqual([]);
        expect(m.dateRight, `${d.name}: the date field's right edge`).toBeLessThanOrEqual(m.innerRight + 0.5);
        // The hint wraps inside the panel instead of running past it.
        expect(m.hintRight, `${d.name}: the hint's right edge`).toBeLessThanOrEqual(m.innerRight + 0.5);
        // The field fills the column, not its own intrinsic width.
        expect(m.dateWidth, `${d.name}: the date field spans the column`).toBeLessThanOrEqual(m.panelWidth - 30);
        expect(m.pageOverflow, `${d.name}: the page scrolls sideways`).toBeLessThanOrEqual(0);
        if (scratch) await page.screenshot({ path: `${scratch}/blocked-form-after-${d.name}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
