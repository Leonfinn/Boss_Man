import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Decision, DecisionTally } from "../src/api";
import { NeedsYou } from "../src/components/DashboardPanels";

// BOS-3960: the Dashboard's "Needs you" titles were cut after two lines under 400% zoom and with wider text
// spacing (WCAG 1.4.12), so the row now grows to show the full question. This is a rendering check: the real
// NeedsYou component and the real styles.css run in headless Chromium. Every title's scrollHeight must fit its
// clientHeight (nothing cut), at default spacing at 1667 and 390, with text spacing at 390 and 320 (400% zoom),
// and at 320 the page must not scroll sideways. At default spacing a short title's row keeps its old size.
// With BOSSMAN_SCRATCH set it saves shots for the states. Skipped, not failed, where no browser is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  addStyleTag: (opts: { content: string }) => Promise<unknown>;
  evaluate: <T>(fn: () => T) => Promise<T>;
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
  const args = ["--no-sandbox", "--disable-dev-shm-usage"];
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath, args } : { args });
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

const LONG = "Dark mode has the most votes on the feedback portal. Move it to Next on the roadmap?";
const HIGH_RISK = "Moving the site to the new host is high risk. Sign it off before it merges?";
const SHORT = "Approve plan";
const RELEASE = "Publish the release notes for this week's build to the portal now?";

const card = (id: string, question: string, kind = "question"): Decision => ({
  id,
  companyId: "c1",
  kind,
  question,
  options: ["Yes", "No"],
  recommendedOption: kind === "signoff" ? "Sign off" : "Yes",
  tier: "owner",
  createdAt: new Date(Date.now() - 3_600_000).toISOString(),
  companyName: "Boss Man Co",
  agentName: "Rosalie - Background Developer",
  blocks: [{ ticketId: "11111111-1111-4111-8111-111111111111", ref: "BOS-3960", title: "Example ticket" }],
  score: 5,
  parts: { blocking: 1, urgency: 1, age: 1, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
});

const decisions = [
  card("d1", LONG),
  card("d2", HIGH_RISK, "signoff"),
  card("d3", SHORT),
  card("d4", RELEASE),
];
const tally: DecisionTally = { open: decisions.length, waiting: 0 };
const body = renderToStaticMarkup(<NeedsYou decisions={decisions} tally={tally} />);
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="dash-lead">${body}</div></main></body></html>`;

const SPACING = "html { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; }";

type Reading = {
  overflow: number;
  titles: Array<{ text: string; scrollH: number; clientH: number; boxH: number; rowH: number; topOverflow: number; bottomOverflow: number }>;
};

const read = (): Reading => {
  const titles = Array.from(document.querySelectorAll(".dash-needs-title")).map((el) => {
    const title = el as HTMLElement;
    const row = title.closest(".dash-needs-item") as HTMLElement;
    // Measure every line of text against the box the title actually occupies, and against its row.
    const range = document.createRange();
    range.selectNodeContents(title);
    const rects = Array.from(range.getClientRects());
    const tBox = title.getBoundingClientRect();
    const rBox = row.getBoundingClientRect();
    return {
      text: title.textContent ?? "",
      scrollH: title.scrollHeight,
      clientH: title.clientHeight,
      boxH: Math.round(tBox.height),
      rowH: Math.round(rBox.height),
      topOverflow: rects.length ? Math.min(...rects.map((r) => r.top)) - tBox.top : 0,
      bottomOverflow: rects.length ? Math.max(...rects.map((r) => r.bottom)) - tBox.bottom : 0,
    };
  });
  return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, titles };
};

type Case = { name: string; width: number; height: number; ratio: number; touch: boolean; spacing: boolean; shots: boolean };

const cases: Case[] = [
  { name: "foldable-1667", width: 1667, height: 1000, ratio: 3, touch: true, spacing: false, shots: true },
  { name: "phone-390", width: 390, height: 844, ratio: 2, touch: true, spacing: false, shots: true },
  { name: "phone-390-spacing", width: 390, height: 844, ratio: 2, touch: true, spacing: true, shots: true },
  { name: "zoom400-320", width: 320, height: 800, ratio: 1, touch: true, spacing: false, shots: true },
  { name: "zoom400-320-spacing", width: 320, height: 800, ratio: 1, touch: true, spacing: true, shots: false },
];

describe.skipIf(!browser)("Dashboard 'Needs you' titles show in full at 400% zoom and wider text spacing (BOS-3960)", () => {
  for (const c of cases) {
    it(`${c.name} (${c.width}px${c.spacing ? " with text spacing" : ""}): every title fits its box and the page does not scroll sideways`, async () => {
      const page = await browser!.newPage({ viewport: { width: c.width, height: c.height }, deviceScaleFactor: c.ratio, hasTouch: c.touch, isMobile: c.touch });
      try {
        await page.setContent(html, { waitUntil: "load" });
        if (c.spacing) await page.addStyleTag({ content: SPACING });
        const got = await page.evaluate(read);
        expect(got.titles).toHaveLength(decisions.length);
        expect(got.overflow, `${c.name}: the page scrolls sideways`).toBeLessThanOrEqual(0);
        for (const t of got.titles) {
          expect(t.scrollH, `${c.name}: "${t.text}" is cut off`).toBeLessThanOrEqual(t.clientH + 1);
          expect(t.topOverflow, `${c.name}: the first line of "${t.text}" is clipped`).toBeGreaterThanOrEqual(-1);
          expect(t.bottomOverflow, `${c.name}: the last line of "${t.text}" is clipped`).toBeLessThanOrEqual(1);
        }
        // The long titles really are long: they wrap past one line, so the check is doing real work.
        const long = got.titles.find((t) => t.text === LONG)!;
        expect(long.boxH).toBeGreaterThan(30);
        // A short title keeps the old two-line row on a desktop, so the design does not change at normal sizes.
        if (!c.spacing && c.width === 1667) {
          const short = got.titles.find((t) => t.text === SHORT)!;
          expect(short.boxH).toBe(45);
        }
        if (scratch && c.shots) {
          mkdirSync(scratch, { recursive: true });
          await page.screenshot({ path: path.join(scratch, `bos-3960-${c.name}.png`), fullPage: true });
        }
      } finally {
        await page.close();
      }
    });
  }
});
