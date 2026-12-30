import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { StepOrderNote, StepTag } from "../src/pages/Decisions";

// BOS-3433: the cards Boss Man numbers for the owner used to carry a bare "Step 1" tag, its meaning only in a hover
// title that touch screens never show, so a Boss Man update and a newsletter to-do read as two halves of one job. The
// tag now reads "Do in order: N" and a line above the list says what that means. This renders the tag in a card's head
// line (beside the project and kind tags, as on the page) and the note with the real styles.css in a headless browser
// at the owner's two devices (Safari 1550 wide, the Brave foldable 1667×724) and a phone width, and checks the words
// are on screen without a hover, the tag stays one line tall and inside its card, and nothing runs off the page.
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `decisions-step-order-${name}.png`) : null);

// Two unrelated kinds, as in the walk: a Boss Man update and a newsletter to-do; step 12 for a wide number.
const card = (step: number, kind: string, question: string) => (
  <li className="decision">
    <div className="body">
      <div className="head-line">
        <StepTag step={step} />
        <span className="tag">Company-wide</span>
        <span className="tag blue">{kind}</span>
        <span className="muted" style={{ fontSize: 13 }}>Example Co · CEO · 5h ago</span>
      </div>
      <h3>{question}</h3>
    </div>
  </li>
);
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
  <>
    <StepOrderNote />
    <ol className="queue">
      {card(1, "Boss Man update", "Update Boss Man to the latest version?")}
      {card(2, "Question", "Send this week's newsletter.")}
      {card(12, "Waiting for you", "Add the new key to the host.")}
    </ol>
  </>,
)}</main></body></html>`;

const read = () => {
  const note = document.querySelector('[data-testid="step-order-note"]') as HTMLElement;
  const nb = note.getBoundingClientRect();
  return {
    note: { text: note.innerText.replace(/\s+/g, " ").trim(), visible: nb.width > 0 && nb.height > 0, overflow: note.scrollWidth - note.clientWidth },
    tags: [...document.querySelectorAll('[data-testid="step-tag"]')].map((t) => {
      const el = t as HTMLElement;
      const b = el.getBoundingClientRect();
      const li = el.closest("li")!.getBoundingClientRect();
      const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.5;
      return {
        text: el.innerText.trim(),
        title: el.getAttribute("title"),
        visible: b.width > 0 && b.height > 0,
        // One line tall: the tag's content box is under two line heights.
        oneLine: el.getClientRects().length === 1 && b.height < lineHeight * 2,
        inside: b.left >= li.left - 0.5 && b.right <= li.right + 0.5,
      };
    }),
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Decisions: ordered-card tags say what they are without a hover (BOS-3433)", () => {
  for (const d of devices) {
    it(`${d.name}: "Do in order: N" tags on one line inside their cards, and the note says what they mean`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.note.visible).toBe(true);
        expect(got.note.text).toContain('"Do in order" cards are');
        expect(got.note.text).toContain("They are separate jobs");
        expect(got.note.overflow).toBeLessThanOrEqual(1);
        expect(got.tags.map((t) => t.text)).toEqual(["Do in order: 1", "Do in order: 2", "Do in order: 12"]);
        for (const t of got.tags) {
          expect(t.title).toBeNull();
          expect(t.visible).toBe(true);
          expect(t.oneLine).toBe(true);
          expect(t.inside).toBe(true);
        }
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
