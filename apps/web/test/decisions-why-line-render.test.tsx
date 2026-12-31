import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";

// BOS-3849: the "Why: …" line a decision card shows directly under its recommended button. This renders the real
// Decisions page with the real styles.css in a headless browser at a 390 px phone and the owner's 1550 px Safari, for the
// two shapes of answer row (a question's full-width buttons, and a permission card's buttons with an effect line each),
// with the longest line a card may save (160 characters), and checks it wraps to at most 3 lines on the phone (4 for 160 unbroken characters, which cannot fit in three at 390px), stays
// inside the card, sits right under the recommended button, leaves every button fully on screen and clear of it, that its
// text is at least 4.5:1 against what is behind it, and that nothing makes the page scroll sideways.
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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per case. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `decisions-why-${name}.png`) : null);

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
// Exactly 160 characters, in words, so it wraps the way a real reason does.
const WHY_160 = "the merge line is quiet with two in it, so this is the cheapest moment to update, and the runners do not need a rebuild for what is in this one, so say so";
const base: Decision = {
  id: "d1",
  companyId: "c1",
  kind: "question",
  question: "Update the server now?",
  options: ["Update now", "Wait for the merge line to empty"],
  recommendedOption: "Update now",
  recommendedWhy: `${WHY_160} and so on, with more words to fill the line out to the very end of it.`.slice(0, 160),
  tier: "owner",
  createdAt: new Date(Date.now() - 9 * 3_600_000).toISOString(),
  companyName: "App Co",
  agentName: "Engineer",
  blocks: [],
  score: 10,
  parts: { blocking: 0, urgency: 0, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "question" },
};
const cases: Array<{ name: string; card: Decision }> = [
  { name: "question", card: base },
  { name: "permission", card: { ...base, kind: "permission", question: "Let Engineer run a command?", options: ["Allow once", "Deny"], recommendedOption: "Deny", context: { type: "permission" } } },
];
// The same two cards with a reason of 160 letters and no space to break at.
const unbroken = "x".repeat(160);

const html = (d: Decision) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => undefined} />)}</main></body></html>`;

/** Everything the checks need, read from the rendered page. */
const read = () => {
  type B = { left: number; right: number; top: number; bottom: number; width: number; height: number };
  const box = (el: Element): B => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const card = document.querySelector("li.decision") as HTMLElement;
  const why = document.querySelector(".rec-why") as HTMLElement | null;
  if (!why) return null;
  const buttons = [...card.querySelectorAll('[role="group"][data-shortcut-open] button')] as HTMLElement[];
  const recommended = buttons.find((b) => b.classList.contains("primary"))!;
  // The colour behind the text: the first parent with a solid background.
  const channels = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
  const solid = (el: HTMLElement | null): number[] => {
    for (let e = el; e; e = e.parentElement) {
      const c = channels(getComputedStyle(e).backgroundColor);
      if (c.length >= 3 && (c[3] ?? 1) > 0.99) return c;
    }
    return [0, 0, 0];
  };
  const lum = (c: number[]) => {
    const [r, g, b] = c.slice(0, 3).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const fg = channels(getComputedStyle(why).color);
  const [hi, lo] = [lum(fg), lum(solid(why))].sort((a, b) => b - a);
  const style = getComputedStyle(why);
  const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4;
  return {
    text: why.innerText,
    card: box(card),
    why: box(why),
    line,
    recommended: box(recommended),
    buttons: buttons.map(box),
    contrast: (hi! + 0.05) / (lo! + 0.05),
    whyOverflow: why.scrollWidth - why.clientWidth,
    whyClipped: why.scrollHeight - why.clientHeight,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    viewportWidth: window.innerWidth,
  };
};

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

const devices = [
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, maxLines: 3 },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2, hasTouch: false, isMobile: false, maxLines: 3 },
];

describe.skipIf(!browser)("the Why line under the recommended button, in a real browser (BOS-3849)", () => {
  for (const d of devices) {
    for (const c of cases) {
      for (const [variant, why] of [["words", c.card.recommendedWhy!], ["no spaces", unbroken]] as const) {
        // 160 unbroken characters cannot wrap into 3 lines in a 390 px phone card at 14px; at most 4 still catches a fault.
        const maxLines = variant === "no spaces" && d.viewport.width < 500 ? d.maxLines + 1 : d.maxLines;
        it(`${d.name}, ${c.name} card, 160 characters (${variant}): wraps to at most ${maxLines} lines, inside the card, buttons all visible, contrast 4.5 or more`, async () => {
          expect(why).toHaveLength(160);
          const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
          try {
            await page.setContent(html({ ...c.card, recommendedWhy: why }), { waitUntil: "load" });
            const got = await page.evaluate(read);
            expect(got).not.toBeNull();
            const g = got!;
            expect(g.viewportWidth).toBe(d.viewport.width);
            expect(g.text).toBe(`Why: ${why}`);
            // At most the line limit.
            expect(g.why.height).toBeLessThanOrEqual(g.line * maxLines + 1);
            // Inside the card, and not wider than the screen.
            expect(g.why.left).toBeGreaterThanOrEqual(g.card.left - 0.5);
            expect(g.why.right).toBeLessThanOrEqual(g.card.right + 0.5);
            expect(g.whyOverflow).toBeLessThanOrEqual(1);
            expect(g.pageOverflow).toBeLessThanOrEqual(1);
            // Directly under the recommended button: below it, close to it, starting at the same edge when the button is not full width.
            expect(g.why.top).toBeGreaterThanOrEqual(g.recommended.bottom - 0.5);
            expect(g.why.top - g.recommended.bottom).toBeLessThanOrEqual(12);
            expect(g.why.left).toBeGreaterThanOrEqual(g.recommended.left - 0.5);
            // Every button fully on screen, inside the card, and clear of the line.
            expect(g.buttons.length).toBe(c.card.options.length);
            for (const b of g.buttons) {
              expect(b.width).toBeGreaterThan(40);
              expect(b.height).toBeGreaterThan(20);
              expect(b.left).toBeGreaterThanOrEqual(g.card.left - 0.5);
              expect(b.right).toBeLessThanOrEqual(g.card.right + 0.5);
              expect(b.right).toBeLessThanOrEqual(g.viewportWidth + 0.5);
              expect(overlaps(b, g.why)).toBe(false);
            }
            // Readable.
            expect(g.contrast).toBeGreaterThanOrEqual(4.5);
            const path = variant === "words" ? await shotPath(`${d.name}-${c.name}`) : null;
            if (path) await page.screenshot({ path, fullPage: true });
          } finally {
            await page.close();
          }
        });
      }
    }
  }

  it("a card with no reason draws no Why line at all", async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await page.setContent(html({ ...base, recommendedWhy: null }), { waitUntil: "load" });
      expect(await page.evaluate(read)).toBeNull();
    } finally {
      await page.close();
    }
  });
});

// BOS-3855: three of the cards that gained a Why line in this ticket, with their real words, buttons and contexts.
const signoff: Decision = {
  ...base,
  kind: "approval",
  question: 'Merge "Export CSV"? Rod approved it, and it is rated high risk.',
  options: ["Approve and merge", "Send it back"],
  recommendedOption: "Approve and merge",
  recommendedWhy: "2 reviews passed (code, security) and the quick check passed",
  context: {
    type: "risk_review",
    ticketId: "t1",
    builder: "Moss",
    risk: "high",
    reviews: [{ name: "Rod", kind: "code", verdict: "passed" }, { name: "Fred", kind: "security", verdict: "passed" }],
    quickCheck: { result: "passed", sha: "0123456789abcdef", at: new Date().toISOString() },
  },
};
const reviewStalled: Decision = {
  ...base,
  kind: "question",
  question: "\"Export CSV\" is waiting for Kit's code review. Kit was woken about it this round 3 times without giving a verdict. What should happen to the review?",
  options: ["Take the review", "Reassign the review", "Send it back for the merge", "Leave it another hour"],
  recommendedOption: "Leave it another hour",
  recommendedWhy: "the safe choice. Kit's code review stays as it is for one more hour; nothing is lost",
  context: { type: "review_stall", reviewId: "r1", ticketId: "t1", reviewerAgentId: "a1", kind: "code" },
};
const monthlyCap: Decision = {
  ...base,
  kind: "budget",
  question: "Customer app reached its monthly cap of $20.00 ($21.50 spent this month). Raise the cap by half, or keep it paused until next month?",
  options: ["Raise the cap by half", "Keep it paused"],
  recommendedOption: "Keep it paused",
  recommendedWhy: "the safe choice. Customer app stays paused until next month and spends no more",
  context: { type: "project_cap", projectId: "p1" },
};
const threeCards = [
  { name: "owner-signoff", card: signoff },
  { name: "review-stalled", card: reviewStalled },
  { name: "monthly-cap", card: monthlyCap },
];

describe.skipIf(!browser)("three BOS-3855 cards: Why line fully visible and every button fully visible at 390 and 1550 px", () => {
  for (const d of devices) {
    for (const c of threeCards) {
      it(`${d.name}, ${c.name}: Why line inside the card with no clipping, every button fully visible`, async () => {
        const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await page.setContent(html(c.card), { waitUntil: "load" });
          const got = await page.evaluate(read);
          expect(got).not.toBeNull();
          const g = got!;
          expect(g.text).toBe(`Why: ${c.card.recommendedWhy}`);
          expect(g.viewportWidth).toBe(d.viewport.width);
          // The Why line is fully visible inside the card: within its edges and not clipped.
          expect(g.why.height).toBeGreaterThan(0);
          expect(g.why.top).toBeGreaterThanOrEqual(g.card.top - 0.5);
          expect(g.why.bottom).toBeLessThanOrEqual(g.card.bottom + 0.5);
          expect(g.why.left).toBeGreaterThanOrEqual(g.card.left - 0.5);
          expect(g.why.right).toBeLessThanOrEqual(g.card.right + 0.5);
          expect(g.whyOverflow).toBeLessThanOrEqual(1);
          expect(g.whyClipped).toBeLessThanOrEqual(1);
          expect(g.pageOverflow).toBeLessThanOrEqual(1);
          // Directly under the recommended button.
          expect(g.why.top).toBeGreaterThanOrEqual(g.recommended.bottom - 0.5);
          expect(g.why.top - g.recommended.bottom).toBeLessThanOrEqual(12);
          // Every button is present, fully inside the card and the screen, and clear of the Why line.
          expect(g.buttons.length).toBe(c.card.options.length);
          for (const b of g.buttons) {
            expect(b.width).toBeGreaterThan(40);
            expect(b.height).toBeGreaterThan(20);
            expect(b.top).toBeGreaterThanOrEqual(g.card.top - 0.5);
            expect(b.bottom).toBeLessThanOrEqual(g.card.bottom + 0.5);
            expect(b.left).toBeGreaterThanOrEqual(g.card.left - 0.5);
            expect(b.right).toBeLessThanOrEqual(g.card.right + 0.5);
            expect(b.right).toBeLessThanOrEqual(g.viewportWidth + 0.5);
            expect(overlaps(b, g.why)).toBe(false);
          }
          // Readable, and a screenshot word for the proof folder when BOSSMAN_SCRATCH is set.
          expect(g.contrast).toBeGreaterThanOrEqual(4.5);
          const path = await shotPath(`card-${d.name}-${c.name}`);
          if (path) await page.screenshot({ path, fullPage: true });
        } finally {
          await page.close();
        }
      });
    }
  }
});
