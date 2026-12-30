import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { HistoryReason, historyTag, historyWhat, type HistoryRow } from "../src/pages/settings/updates";

// P20 (BOS-3435): a Failed or Switched back row in Recent updates shows the recorded reason as one line the owner
// opens by tapping. This renders the real HistoryReason inside the same `li.upd-row` the Updates panel uses, with
// the real styles.css, in a headless browser at the owner's two devices and a phone width. It checks the closed line
// is one line inside the row, that a tap opens the whole text, and that a row with nothing recorded shows no line.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `recent-updates-reason-${name}.png`) : null);

const RAW = "smoke test failed: GET /api/health returned 502 after 30s; container exited with code 1; last log line: Error: connect ECONNREFUSED 127.0.0.1:5432 (database was not ready)";
const row = (over: Partial<HistoryRow>): HistoryRow => ({ id: "h", target: "server", commit: "0123456789abcdef", changes: 2, result: "deployed", message: null, at: "2026-12-03T10:00:00Z", ...over });
const rows: HistoryRow[] = [
  row({ id: "a", result: "failed", message: RAW }),
  row({ id: "b", result: "rolled_back", message: "The new version did not answer, so the old one was put back." }),
  row({ id: "c", result: "failed", message: null }),
  row({ id: "d", result: "deployed", message: "all good" }),
];

const li = (r: HistoryRow) => {
  const t = historyTag(r);
  return (
    <li key={r.id} className="upd-row" style={{ listStyle: "none" }} data-row={r.id}>
      <span>3 Dec, 10:00</span>
      <span>{historyWhat(r)}</span>
      <span className={`tag ${t.tone}`}>{t.tag}</span>
      <HistoryReason r={r} />
    </li>
  );
};
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="upd-cols"><div class="upd-col"><p>Server and runner</p></div><div class="upd-col"><h3>Recent updates</h3><ul style="margin:0;padding:0;display:flex;flex-direction:column;gap:6px;font-size:14px">${renderToStaticMarkup(<>{rows.map(li)}</>)}</ul></div></div></main></body></html>`;

const read = () =>
  [...document.querySelectorAll("li.upd-row")].map((el) => {
    const li = el as HTMLElement;
    const why = li.querySelector("[data-testid=history-reason]") as HTMLElement | null;
    const summary = why?.querySelector("summary") as HTMLElement | null;
    const shown = (summary ?? why) as HTMLElement | null;
    const box = li.getBoundingClientRect();
    const r = shown?.getBoundingClientRect();
    const lineHeight = shown ? parseFloat(getComputedStyle(shown).lineHeight) || 18 : 0;
    return {
      id: li.getAttribute("data-row"),
      hasReason: !!why,
      tappable: !!summary,
      open: (why as HTMLDetailsElement | null)?.open ?? null,
      text: why?.innerText ?? "",
      shownText: shown?.innerText ?? "",
      inside: !r || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5),
      closedLines: r ? Math.round(r.height / lineHeight) : 0,
      clipped: !!shown && shown.scrollWidth > shown.clientWidth,
      overflow: li.scrollWidth - li.clientWidth,
    };
  });

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Recent updates: the recorded reason in a real browser (BOS-3435)", () => {
  for (const d of devices) {
    it(`${d.name}: a Failed or Switched back row shows its reason as one line that a tap opens`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const closed = await page.evaluate(read);
        const [failed, back, bare, live] = closed as [(typeof closed)[0], (typeof closed)[0], (typeof closed)[0], (typeof closed)[0]];

        // Both a long and a short recorded message are a tappable closed line that starts "Boss Man recorded:".
        for (const r of [failed, back]) {
          expect(r.hasReason).toBe(true);
          expect(r.tappable).toBe(true);
          expect(r.open).toBe(false);
          expect(r.shownText).toMatch(/^Boss Man recorded: /);
          expect(r.inside).toBe(true);
          expect(r.overflow).toBeLessThanOrEqual(1);
          // One line, however narrow the screen: the rest is cut with an ellipsis, not wrapped.
          expect(r.closedLines).toBe(1);
        }
        expect(failed.shownText).toContain("smoke test failed");
        expect(back.shownText).toBe("Boss Man recorded: The new version did not answer, so the old one was put back.");
        // The long one is cut on every device, so a tap has something to show (the phone may cut the short one too).
        expect(failed.clipped).toBe(true);
        // Nothing recorded: the line says so. Not a failure: no line at all.
        expect(bare.shownText).toBe("No reason was recorded");
        expect(bare.inside).toBe(true);
        expect(live.hasReason).toBe(false);

        // A tap on the line opens the whole recorded text on as many lines as it needs, still inside the row.
        await page.evaluate(() => (document.querySelector("li[data-row=a] summary") as HTMLElement).click());
        const opened = (await page.evaluate(read))[0]!;
        expect(opened.open).toBe(true);
        expect(opened.shownText).toContain(RAW);
        expect(opened.clipped).toBe(false);
        expect(opened.closedLines).toBeGreaterThan(1);
        expect(opened.inside).toBe(true);
        expect(opened.overflow).toBeLessThanOrEqual(1);

        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
