import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { Waiting } from "../src/pages/MergeQueue";

// BOS-4217: a merge waiting for a place now says why (every place taken, an update hold, a restart) on its status line. This
// renders the real Waiting component with the real styles.css in a headless browser at the owner's two devices and a phone
// width, and checks the reason is on screen, the line is not run off the row, and the row does not scroll sideways. It asserts
// geometry, not that a class exists (BOS-2511). Skipped, not failed, where no browser is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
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

const since = new Date(Date.now() - 20 * 60_000).toISOString();
const base = { minutes: 20, stuck: false, risk: "low" as const, urgent: false, failedCheck: false, actor: "system" as const, decisionId: null, next: "It gets a place as soon as one frees; its check then starts by itself." };
const rows = [
  {
    ...base,
    ticketId: "t1",
    ref: "BOS-7401",
    title: "A long ticket title that could easily wrap on a phone",
    state: "waiting_for_seat" as const,
    label: "waiting for a place in the merge queue (2 ahead)",
    statusLine: { step: "waiting for a place in the merge queue (2 ahead)", since, next: base.next, blocker: "Only a few restarted merges go at once after a server update.", message: "the server restarted during its merge, so it is starting again" },
  },
  {
    ...base,
    ticketId: "t2",
    ref: "BOS-7402",
    title: "Another waiting merge",
    state: "waiting_for_seat" as const,
    label: "waiting for a place in the merge queue (next up)",
    statusLine: { step: "waiting for a place in the merge queue (next up)", since, next: base.next, blocker: null, message: "no new merge starts while a server or runner update holds new checks" },
  },
];

const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<Waiting rows={rows} />)}</main></body></html>`;

const read = () =>
  [...document.querySelectorAll("article.mq-item")].map((a) => {
    const el = a as HTMLElement;
    const why = el.querySelector("[data-seat-why]") as HTMLElement | null;
    const blocker = el.querySelector("[data-in-the-way]") as HTMLElement | null;
    const box = el.getBoundingClientRect();
    const r = why?.getBoundingClientRect();
    return {
      text: el.innerText,
      whyText: why?.innerText ?? null,
      whyVisible: !!why && (r?.width ?? 0) > 0 && (r?.height ?? 0) > 0,
      blockerText: blocker?.innerText ?? null,
      inside: !r || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5),
      overflow: el.scrollWidth - el.clientWidth,
    };
  });

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("merge queue seat-wait reasons in a real browser (BOS-4217)", () => {
  for (const d of devices) {
    it(`${d.name}: the reason shows on the row and nothing runs off it`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got).toHaveLength(2);
        expect(got[0]!.whyVisible).toBe(true);
        expect(got[0]!.whyText).toMatch(/the server restarted during its merge/);
        expect(got[0]!.blockerText).toMatch(/Only a few restarted merges go at once/);
        expect(got[1]!.whyText).toMatch(/a server or runner update holds new checks/);
        expect(got[1]!.blockerText).toBeNull();
        expect(got[1]!.text.match(/no new merge starts while a server or runner update holds new checks/gi)).toHaveLength(1);
        for (const r of got) {
          expect(r.inside).toBe(true);
          expect(r.overflow).toBeLessThanOrEqual(1);
        }
      } finally {
        await page.close();
      }
    });
  }
});
