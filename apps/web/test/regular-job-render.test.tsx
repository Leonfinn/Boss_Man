import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { RegularJob } from "../src/components/RegularJob";
import { RecurringTag } from "../src/components/RecurringTag";

// A rendering check of a regular job's panel and tag (BOS-3263). The ticket page shows when the job reopens next and lets the
// owner change, pause, resume or remove the schedule; the board card's tag carries the schedule and next time. This renders the
// real components to markup with the real styles.css and reads them in a headless browser at the owner's two devices (Safari
// 1550 wide, the Brave foldable 1667x724) and a phone width: the words are on screen, every control is visible, and nothing runs
// off the page or out of its box.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `regular-job-${name}.png`) : null);

const nextAt = new Date(2026, 11, 8, 9, 0).toISOString();
const noop = async () => true;
const panel = (props: Partial<Parameters<typeof RegularJob>[0]>) => <RegularJob schedule={null} nextAt={null} paused={false} state="done" busy={false} save={noop} {...props} />;
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">
<div class="card" id="tag-row"><div class="meta">${renderToStaticMarkup(<RecurringTag schedule={{ kind: "weekly", weekday: 1, time: "09:00" }} nextAt={nextAt} paused={false} />)} ${renderToStaticMarkup(<RecurringTag schedule={{ kind: "hours", every: 48 }} nextAt={nextAt} paused />)} ${renderToStaticMarkup(<RecurringTag />)}</div></div>
<div id="weekly">${renderToStaticMarkup(panel({ schedule: { kind: "weekly", weekday: 1, time: "09:00" }, nextAt }))}</div>
<div id="paused">${renderToStaticMarkup(panel({ schedule: { kind: "hours", every: 48 }, nextAt, paused: true }))}</div>
<div id="none">${renderToStaticMarkup(panel({}))}</div>
<div id="busy">${renderToStaticMarkup(panel({ schedule: { kind: "monthly", day: 31, time: "06:30" }, nextAt, state: "in_progress" }))}</div>
</main></body></html>`;

const read = () => {
  const out: Record<string, { text: string; buttons: string[]; allVisible: boolean; inside: boolean; overflow: number }> = {};
  for (const id of ["weekly", "paused", "none", "busy"]) {
    const root = document.getElementById(id)!;
    const box = root.getBoundingClientRect();
    const controls = [...root.querySelectorAll("button, select, input")] as HTMLElement[];
    out[id] = {
      text: (root.querySelector("[data-testid=regular-job]") as HTMLElement).innerText,
      buttons: [...root.querySelectorAll("button")].map((b) => b.innerText.trim()),
      allVisible: controls.every((c) => c.getBoundingClientRect().width > 0 && c.getBoundingClientRect().height > 0),
      inside: controls.every((c) => c.getBoundingClientRect().right <= box.right + 0.5 && c.getBoundingClientRect().left >= box.left - 0.5),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  }
  const tags = [...document.querySelectorAll("#tag-row [data-testid=recurring-tag]")] as HTMLElement[];
  const row = document.getElementById("tag-row")!.getBoundingClientRect();
  return { panels: out, tags: tags.map((t) => t.innerText.replace(/\s+/g, " ").trim()), tagsInside: tags.every((t) => t.getBoundingClientRect().right <= row.right + 0.5) };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("regular job panel and tag in a real browser (BOS-3263)", () => {
  for (const d of devices) {
    it(`${d.name}: the schedule, next time and controls are on screen and fit`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);

        expect(got.tags[0]).toMatch(/^↻ Recurring: every Monday at 09:00, next .*Dec/);
        expect(got.tags[1]).toBe("↻ Recurring: every 2 days, paused");
        expect(got.tags[2]).toBe("↻ Recurring");
        expect(got.tagsInside).toBe(true);

        const { weekly, paused, none, busy } = got.panels;
        expect(weekly!.text).toMatch(/reopens by itself every Monday at 09:00\. Next: .*Dec/);
        expect(weekly!.buttons).toEqual(["Save schedule", "Pause schedule", "Remove schedule"]);
        expect(paused!.text).toContain("The schedule is paused, so it will not reopen.");
        expect(paused!.buttons).toEqual(["Save schedule", "Resume schedule", "Remove schedule"]);
        expect(none!.text).toContain("No schedule yet");
        expect(none!.buttons).toEqual(["Save schedule"]);
        expect(busy!.text).toContain("It is still being worked, so a time that comes now is skipped, not queued.");
        for (const p of [weekly!, paused!, none!, busy!]) {
          expect(p.allVisible).toBe(true);
          expect(p.inside).toBe(true);
          expect(p.overflow).toBeLessThanOrEqual(1);
        }
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
