// A rendering check of the lesson card's scope choice (BOS-3462). The owner's lesson card now shows a
// "Where should it apply?" field with an "Every project in this company" tick (off = this project). This
// renders the real Decisions page with the real styles.css in a headless browser at the owner's two devices
// (Safari 1550 wide, the Brave foldable 1667×724) and a 390 px phone, and measures the field: it sits
// inside the card, above the answers and overlapping none of them, its tick box is a real target, and
// nothing makes the page scroll sideways.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ownerTerm } from "@boss-man/shared";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `decisions-lesson-scope-${name}.png`) : null);

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const card: Decision = {
  id: "d1",
  companyId: "c1",
  kind: "question",
  question: "Add this lesson to Customer app's brief? \"Run the migration check locally before approving.\"",
  options: ["Add", "Edit", "Drop"],
  recommendedOption: "Add",
  tier: "ceo",
  createdAt: new Date().toISOString(),
  companyName: "App Co",
  agentName: "CEO",
  blocks: [{ ticketId: "t1", ref: "APP-3", title: "Add rate limiting" }],
  score: 40,
  parts: { blocking: 20, urgency: 10, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "lesson", ticketId: "t1" },
};

const html = (d: Decision) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => undefined} />)}</main></body></html>`;

const read = () => {
  const field = document.querySelector('[data-testid="lesson-scope"]') as HTMLElement | null;
  if (!field) return null;
  const box = (el: Element | null) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  return {
    label: (field as HTMLElement).innerText ?? "",
    field: box(field),
    box: box(field.querySelector('input[type="checkbox"]')),
    answers: [...document.querySelectorAll('[role="group"][data-shortcut-open] button')].map(box),
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    fieldOverflow: field.scrollWidth - field.clientWidth,
  };
};

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the lesson card's scope choice in a real browser (BOS-3462)", () => {
  for (const d of devices) {
    it(`${d.name}: the scope field is inside the card, above the answers, overlapping nothing`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html(card), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got).not.toBeNull();
        const g = got!;
        expect(g.label).toContain("Where should it apply");
        expect(g.label).toContain("Every project in this company");
        // The word's plain meaning from the owner terms list is shown on the card (BOS-3462).
        expect(g.label.replace(/\s+/g, " ")).toContain(ownerTerm("every-project")!.meaning);
        // A real target: a tick box big enough to press.
        expect(g.box!.width).toBeGreaterThanOrEqual(13);
        expect(g.box!.height).toBeGreaterThanOrEqual(13);
        // Above the answers: choose the scope, then press Add.
        for (const a of g.answers) {
          expect(a!.top).toBeGreaterThanOrEqual(g.field!.bottom - 0.5);
          expect(overlaps(a!, g.field!)).toBe(false);
        }
        expect(g.field!.left).toBeGreaterThanOrEqual(-0.5);
        expect(g.fieldOverflow).toBeLessThanOrEqual(1);
        expect(g.pageOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
