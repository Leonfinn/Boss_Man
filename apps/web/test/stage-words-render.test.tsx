// BOS-3711, a real-browser check that the one stage word fits where it is shown. The shared ticketStage()/stateWords()
// makes a ticket read the same word everywhere, and two of those words are longer than the old ones ("Waiting for you",
// "Approved, merging", "Being checked", "Passed, held"). This renders the real pieces that show a stage — the Dashboard's
// recent-task tag (RecentTaskTag), the ticket page's Status tag in a real ticket-props panel, and a Board lane heading —
// with the real styles.css in a headless Chromium at the owner's devices and a 390 px phone, and measures geometry:
// each word stays inside its own box, the lane heading stays one line tall, and nothing makes the page scroll sideways.
// It measures boxes, not that classes exist (BOS-2511, DR-075). Skipped, not failed, where a browser is missing.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ticketStage } from "@boss-man/shared";
import { RecentTaskTag } from "../src/pages/Dashboard";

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
      /* try the next one */
    }
  }
  return null;
}

const browser = await launch();

// The words this change makes first-class, taken from the one function so the test cannot drift from it.
const WORDS = {
  inReview: ticketStage({ systemState: "review", reviewStage: "awaiting_review" }).words,
  checking: ticketStage({ systemState: "review", reviewStage: "checking" }).words,
  merging: ticketStage({ systemState: "review", reviewStage: "merging" }).words,
  held: ticketStage({ systemState: "review", reviewStage: "held" }).words,
  yours: ticketStage({ systemState: "blocked", waitingOnOwner: true }).words,
};

// A ticket page's Properties panel as it draws the Status row: the tag inside a ticket-props dd (the real classes).
const props = (word: string, tone: string) =>
  `<dl class="ticket-props"><div class="detail"><dt>Status</dt><dd><span class="tag ${tone}">${word}</span></dd></div></dl>`;

// A Dashboard recent row: the real RecentTaskTag next to a title, as the Dashboard lists it.
const recent = (state: string) => `<ul class="dash-recent"><li>${renderToStaticMarkup(<RecentTaskTag t={{ state, outcome: null }} />)}<a href="#">A task with a title long enough to matter</a><span class="muted">Ada</span></li></ul>`;

// A Board lane with its heading (the lane h2 is the word on an untouched column, BOS-3711).
const lane = (word: string) => `<section class="lane" aria-label="${word}"><div class="lane-head"><div class="lane-title"><h2>${word}</h2></div></div></section>`;

const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${[
  props(WORDS.inReview, "purple"),
  props(WORDS.checking, "purple"),
  props(WORDS.merging, "purple"),
  props(WORDS.held, "purple"),
  props(WORDS.yours, "amber"),
  recent("review"),
  recent("blocked"),
  lane(WORDS.merging),
  lane(WORDS.yours),
].join("")}</main></body></html>`;

type Row = { kind: string; text: string; inside: boolean; oneLine?: boolean };
const read = (): { rows: Row[]; pageOverflow: number } => {
  const within = (el: HTMLElement, box: DOMRect) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
  };
  const rows: Row[] = [];
  for (const dd of document.querySelectorAll("dl.ticket-props dd")) {
    const tag = dd.querySelector(".tag") as HTMLElement;
    rows.push({ kind: "status", text: tag.innerText.trim(), inside: within(tag, dd.getBoundingClientRect()) });
  }
  for (const li of document.querySelectorAll(".dash-recent li")) {
    const tag = li.querySelector(".tag") as HTMLElement;
    rows.push({ kind: "recent", text: tag.innerText.trim(), inside: within(tag, li.getBoundingClientRect()) });
  }
  for (const h2 of document.querySelectorAll(".lane h2")) {
    const laneEl = h2.closest(".lane") as HTMLElement;
    const r = h2.getBoundingClientRect();
    // One line tall: the heading is 14 px font (line ~1.4 => about 20 px); allow a little slack, fail on a wrap.
    rows.push({ kind: "lane", text: (h2 as HTMLElement).innerText.trim(), inside: within(h2 as HTMLElement, laneEl.getBoundingClientRect()), oneLine: r.height < 28 });
  }
  return { rows, pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the one stage word fits where it is shown (BOS-3711)", () => {
  for (const d of devices) {
    it(`${d.name}: every stage word stays inside its box, the lane heading stays one line, the page does not scroll sideways`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(page, { waitUntil: "load" });
        const { rows, pageOverflow } = await p.evaluate(read);
        expect(rows.length).toBeGreaterThanOrEqual(9);
        for (const r of rows) {
          expect(r.inside, `${r.kind} "${r.text}" fits its box`).toBe(true);
          if (r.kind === "lane") expect(r.oneLine, `lane heading "${r.text}" stays one line`).toBe(true);
        }
        // The words are the long new ones, so the test guards the real worst case.
        expect(rows.map((r) => r.text)).toContain("Waiting for you");
        expect(pageOverflow, "no sideways scroll").toBeLessThanOrEqual(0);
      } finally {
        await p.close();
      }
    });
  }
});
