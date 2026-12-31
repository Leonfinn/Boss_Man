import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Company, Decision, TeamAlert } from "../src/api";
import { Decisions } from "../src/pages/Decisions";

// BOS-5038: the "May be out of date: …" line on an open card whose ticket has moved on. This renders the real Decisions
// page with the real styles.css in a headless browser, on a phone and on a desktop, with the longest reason the server
// writes (three tickets with 80-character titles, then "and N more"), and checks the line sits above the question, stays
// inside the card, covers no button, makes nothing scroll sideways and is at least 4.5:1 against its background. The
// unchanged card beside it has no line.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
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

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const base: Decision = {
  id: "same",
  companyId: "c1",
  kind: "question",
  question: "Should the header be blue?",
  options: ["Blue", "Navy"],
  recommendedOption: "Blue",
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
  staleReason: null,
  context: { type: "question" },
};
const title = "Rework the footer so that every link in it still fits on the smallest phone we sell".slice(0, 80);
const LONG = `BOS-1201 "${title}" is now in review; BOS-1202 "${title}" was moved to Backlog; BOS-1203 "${"x".repeat(80)}" is now in progress; and 2 more.`;
const changed: Decision = { ...base, id: "changed", question: "Should the footer be blue?", staleReason: LONG };
// Cards whose ticket is back with an agent: folded under "With team, nothing to do yet".
const waiting: Decision[] = [
  { ...changed, id: "waiting-changed", question: "Should the menu be blue?", waiting: "The Engineer is working on it." },
  { ...base, id: "waiting-same", question: "Should the logo be blue?", waiting: "The Engineer is working on it." },
];
const team: TeamAlert[] = [
  { id: "t1", companyId: "c1", question: "The footer job keeps failing.", holder: "the CEO", since: base.createdAt, staleReason: 'BOS-1201 "Fix the footer" is now in review.' },
  { id: "t2", companyId: "c1", question: "The header job keeps failing.", holder: "the CEO", since: base.createdAt, staleReason: null },
];

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<Decisions decisions={[changed, base, ...waiting]} companies={[company]} loaded agentsWorking={0} onAnswered={() => undefined} withTeam={team} />)}</main></body></html>`;

/** Everything the checks need, read from the rendered page. */
const read = () => {
  const box = (el: Element) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height };
  };
  const card = document.getElementById("decision-changed")!;
  const line = card.querySelector('[data-testid="card-stale"]') as HTMLElement | null;
  if (!line) return null;
  const channels = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
  const lum = (c: number[]) => {
    const [r, g, b] = c.slice(0, 3).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const waitingRow = document.getElementById("decision-waiting-changed")!;
  waitingRow.closest("details")!.open = true;
  const waitingLine = waitingRow.querySelector('[data-testid="waiting-stale"]') as HTMLElement | null;
  const style = getComputedStyle(line);
  const [hi, lo] = [lum(channels(style.color)), lum(channels(style.backgroundColor))].sort((a, b) => b - a);
  return {
    text: line.innerText,
    card: box(card),
    line: box(line),
    question: box(card.querySelector("h2")!),
    buttons: [...card.querySelectorAll('[role="group"][data-shortcut-open] button')].map(box),
    contrast: (hi! + 0.05) / (lo! + 0.05),
    background: style.backgroundColor,
    lineOverflow: line.scrollWidth - line.clientWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    unchanged: document.getElementById("decision-same")!.textContent ?? "",
    waitingRow: box(waitingRow),
    waitingLine: waitingLine && { ...box(waitingLine), text: waitingLine.innerText, overflow: waitingLine.scrollWidth - waitingLine.clientWidth },
    waitingSame: document.getElementById("decision-waiting-same")!.textContent ?? "",
    team: [...document.querySelectorAll('[data-testid="with-team-row"]')].map((r) => r.textContent ?? ""),
  };
};

const devices = [
  { name: "phone-390", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  { name: "desktop-1550", viewport: { width: 1550, height: 1000 }, hasTouch: false, isMobile: false },
];

describe.skipIf(!browser)("the out-of-date line on an open card, in a real browser (BOS-5038)", () => {
  for (const { name, ...opts } of devices) {
    it(`${name}: shown above the question on the changed card only, inside the card, clear of the buttons, readable`, async () => {
      const page = await browser!.newPage(opts);
      try {
        await page.setContent(html, { waitUntil: "load" });
        const g = await page.evaluate(read);
        expect(g).not.toBeNull();
        expect(g!.text).toBe(`May be out of date: ${LONG}`);
        expect(g!.line.height).toBeGreaterThan(20);
        expect(g!.line.bottom).toBeLessThanOrEqual(g!.question.top + 0.5);
        expect(g!.line.left).toBeGreaterThanOrEqual(g!.card.left - 0.5);
        expect(g!.line.right).toBeLessThanOrEqual(g!.card.right + 0.5);
        expect(g!.lineOverflow).toBeLessThanOrEqual(1);
        expect(g!.pageOverflow).toBeLessThanOrEqual(1);
        expect(g!.buttons).toHaveLength(2);
        for (const b of g!.buttons) expect(b.top).toBeGreaterThanOrEqual(g!.line.bottom - 0.5);
        expect(g!.background).not.toBe("rgba(0, 0, 0, 0)");
        expect(g!.contrast).toBeGreaterThanOrEqual(4.5);
        expect(g!.unchanged).toContain("Should the header be blue?");
        expect(g!.unchanged).not.toContain("out of date");
        // So does a card folded under "With team, nothing to do yet", once the fold is open.
        expect(g!.waitingLine?.text).toBe(`May be out of date: ${LONG}`);
        expect(g!.waitingLine!.height).toBeGreaterThan(10);
        expect(g!.waitingLine!.overflow).toBeLessThanOrEqual(1);
        expect(g!.waitingLine!.right).toBeLessThanOrEqual(g!.waitingRow.right + 0.5);
        expect(g!.waitingLine!.bottom).toBeLessThanOrEqual(g!.waitingRow.bottom + 0.5);
        expect(g!.waitingSame).toContain("Should the logo be blue?");
        expect(g!.waitingSame).not.toContain("out of date");
        // The cards the team still holds say it on their row.
        expect(g!.team).toHaveLength(2);
        expect(g!.team[0]).toContain('May be out of date: BOS-1201 "Fix the footer" is now in review.');
        expect(g!.team[1]).not.toContain("out of date");
      } finally {
        await page.close();
      }
    });
  }
});
