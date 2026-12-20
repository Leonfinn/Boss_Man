import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Decision, DecisionTally } from "../src/api";
import { NeedsYou, shortTitle } from "../src/components/DashboardPanels";
import { contentEdgeProblems } from "./content-edge";

// BOS-4479: each Dashboard "Needs you" card is one compact row: a one-line short title with an ellipsis, its
// ticket/who/age small line, and the Answer button, at most 3 rows with an "and N more" link to Decisions.
// BOS-3960's accessibility fix stays: at 400% zoom (320px) the short title wraps in full instead of being cut, the
// page never scrolls sideways, and every card still carries the full question on its title attribute and links to
// the Decision card where the full text lives. This is a rendering check with the real NeedsYou and styles.css in
// headless Chromium. With BOSSMAN_SCRATCH set it saves before/after shots for the states. Skipped where no browser.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  addStyleTag: (opts: { content: string }) => Promise<unknown>;
  evaluate: <T, A = undefined>(fn: (arg: A) => T, arg?: A) => Promise<T>;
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

// A playbook card like the one in the owner's screenshot: its first sentence alone is far wider than one line.
const LONG =
  "A workflow retro suggests a change: Add the playbook \"break-long-hold-chains\" for scrum-master agents, with a full list of checks for every holder's state, size, review round and shared files. Apply sends it to the Security Reviewer and then to the owner as an add-a-skill decision.";
const HIGH_RISK = "Moving the site to the new host is high risk. Sign it off before it merges?";
const SHORT = "Approve plan";
const RELEASE = "Update Boss Man now? 12 changes are ready. The database is backed up first, then Boss Man restarts.";

const card = (id: string, question: string, kind = "question"): Decision => ({
  id,
  companyId: "c1",
  kind,
  question,
  options: kind === "plan" ? ["Approve plan", "Keep planning"] : ["Yes", "No"],
  recommendedOption: kind === "signoff" ? "Sign off" : kind === "plan" ? "Approve plan" : "Yes",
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
  card("d3", SHORT, "plan"),
  card("d4", RELEASE),
];
const three = decisions.slice(0, 3);
const tally: DecisionTally = { open: three.length, waiting: 0, oldestOpenAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), medianAnswerMs: 5 * 3_600_000 };
const moreTally: DecisionTally = { open: decisions.length, waiting: 0, oldestOpenAt: new Date(Date.now() - 8 * 24 * 3_600_000).toISOString(), medianAnswerMs: 18 * 60_000 };

const pageHtml = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="dash-lead">${body}</div></main></body></html>`;

const threeHtml = pageHtml(renderToStaticMarkup(<NeedsYou decisions={three} tally={tally} />));
const allHtml = pageHtml(renderToStaticMarkup(<NeedsYou decisions={decisions} tally={moreTally} />));

const SPACING = "html { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; }";

// The old card (before BOS-4479): full question in a growing title, stacked on a phone. Used only for before shots.
const OLD_CSS = `.dash-needs-title { min-height: calc(2 * 1.5em); display: flex; align-items: center; white-space: normal; overflow: visible; text-overflow: clip; }
@media (max-width: 640px) { .dash-needs-item { grid-template-columns: minmax(0, 1fr); grid-template-areas: "tag" "title" "small" "btn"; gap: 4px; justify-items: start; padding: 10px 0; } }`;

type Reading = {
  overflow: number;
  sectionH: number;
  rows: number;
  titles: Array<{
    text: string;
    titleAttr: string;
    href: string;
    scrollH: number;
    clientH: number;
    boxH: number;
    scrollW: number;
    clientW: number;
    whiteSpace: string;
    textOverflow: string;
    rowH: number;
    topOverflow: number;
    bottomOverflow: number;
  }>;
  buttons: Array<{ href: string; rowH: number; rowIndex: number; sameRowAsTitle: boolean }>;
  moreText: string;
  moreHref: string | null;
  badge: string;
};

const read = (): Reading => {
  const section = document.querySelector(".dash-needs") as HTMLElement | null;
  const rows = Array.from(document.querySelectorAll(".dash-needs-item"));
  const titles = Array.from(document.querySelectorAll(".dash-needs-title")).map((el) => {
    const title = el as HTMLElement;
    const row = title.closest(".dash-needs-item") as HTMLElement;
    const cs = getComputedStyle(title);
    const range = document.createRange();
    range.selectNodeContents(title);
    const rects = Array.from(range.getClientRects());
    const tBox = title.getBoundingClientRect();
    return {
      text: title.textContent ?? "",
      titleAttr: title.getAttribute("title") ?? "",
      href: title.getAttribute("href") ?? "",
      scrollH: title.scrollHeight,
      clientH: title.clientHeight,
      boxH: Math.round(tBox.height),
      scrollW: title.scrollWidth,
      clientW: title.clientWidth,
      whiteSpace: cs.whiteSpace,
      textOverflow: cs.textOverflow,
      rowH: Math.round(row.getBoundingClientRect().height),
      topOverflow: rects.length ? Math.min(...rects.map((r) => r.top)) - tBox.top : 0,
      bottomOverflow: rects.length ? Math.max(...rects.map((r) => r.bottom)) - tBox.bottom : 0,
    };
  });
  const buttons = Array.from(document.querySelectorAll(".dash-needs-btn")).map((el) => {
    const btn = el as HTMLElement;
    const row = btn.closest(".dash-needs-item") as HTMLElement;
    const title = row.querySelector(".dash-needs-title") as HTMLElement;
    const b = btn.getBoundingClientRect();
    const t = title.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    return {
      href: btn.getAttribute("href") ?? "",
      rowH: Math.round(r.height),
      rowIndex: rows.indexOf(row),
      sameRowAsTitle: b.left >= t.right - 0.5 && b.top < t.bottom && b.bottom > t.top,
    };
  });
  const more = Array.from(document.querySelectorAll(".dash-needs-foot a")).find((a) => /^and \d+ more$/.test(a.textContent ?? "")) as HTMLAnchorElement | undefined;
  return {
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    sectionH: section ? Math.round(section.getBoundingClientRect().height) : 0,
    rows: rows.length,
    titles,
    buttons,
    moreText: more?.textContent ?? "",
    moreHref: more?.getAttribute("href") ?? null,
    badge: document.querySelector(".dash-count")?.textContent ?? "",
  };
};

// Content-edge check (BOS-3552; docs/28): a clipped one-line title holds its full text node inside an
// overflow:hidden box, so Range rects report the hidden text. Temporarily let the titles wrap, measure every
// text line against the panel's padding edge with the shared helper, then remove the probe style.
const expectContentEdges = async (page: Page) => {
  await page.evaluate(() => {
    const s = document.createElement("style");
    s.id = "bos-4479-edge-probe";
    s.textContent = ".dash-needs-title { white-space: normal !important; overflow: visible !important; }";
    document.head.appendChild(s);
  });
  const problems = await page.evaluate(contentEdgeProblems, { boxSelector: ".dash-needs" });
  await page.evaluate(() => document.getElementById("bos-4479-edge-probe")?.remove());
  expect(problems).toEqual([]);
};

const shot = async (page: Page, name: string) => {
  if (!scratch) return;
  mkdirSync(scratch, { recursive: true });
  await page.screenshot({ path: path.join(scratch, name), fullPage: true });
};

const beforeAfter = async (page: Page, html: string, questions: string[], prefix: string) => {
  if (!scratch) return;
  await page.setContent(html, { waitUntil: "load" });
  await page.addStyleTag({ content: OLD_CSS });
  await page.evaluate((arg) => {
    const qs = arg as string[];
    document.querySelectorAll(".dash-needs-title").forEach((el, i) => {
      if (qs[i]) el.textContent = qs[i]!;
    });
  }, questions);
  await shot(page, `${prefix}-before.png`);
  await page.setContent(html, { waitUntil: "load" });
  await shot(page, `${prefix}-after.png`);
};

describe.skipIf(!browser)("Dashboard 'Needs you' rows roll up to one short line, 3 at most (BOS-4479)", () => {
  it("desktop 1667x724: 3 cards including the long playbook card stay under 320 px, one line each, Answer on the row", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true });
    try {
      await beforeAfter(page, threeHtml, [LONG, HIGH_RISK, SHORT], "bos-4479-1667x724");
      await page.setContent(threeHtml, { waitUntil: "load" });
      const got = await page.evaluate(read);
      expect(got.overflow, "the page scrolls sideways").toBeLessThanOrEqual(0);
      expect(got.rows).toBe(3);
      expect(got.sectionH, "the Needs you panel is taller than about 320 px").toBeLessThanOrEqual(320);
      expect(got.titles).toHaveLength(3);
      got.titles.forEach((t, i) => {
        expect(t.text, "the row shows the question's short title").toBe(shortTitle(three[i]!.question));
        expect(t.titleAttr, "the full question is on the title for hover").toBe(three[i]!.question);
        if (i < 2) expect(t.titleAttr.length, "the full question is longer than the short title").toBeGreaterThan(t.text.length);
        expect(t.whiteSpace).toBe("nowrap");
        expect(t.textOverflow).toBe("ellipsis");
        expect(t.scrollH, `"${t.text}" is cut off vertically`).toBeLessThanOrEqual(t.clientH + 1);
        expect(t.boxH, `"${t.text}" wraps past one line`).toBeLessThanOrEqual(30);
      });
      // The long playbook title really is longer than its one line, so the ellipsis is doing the work.
      expect(got.titles[0]!.scrollW).toBeGreaterThan(got.titles[0]!.clientW);
      expect(got.buttons).toHaveLength(3);
      for (const b of got.buttons) {
        expect(b.sameRowAsTitle, "the Answer button sits on the card's row").toBe(true);
        expect(b.rowH).toBeLessThanOrEqual(80);
      }
      expect(got.buttons[0]!.href).toBe("#/decisions/d1");
      await expectContentEdges(page);
    } finally {
      await page.close();
    }
  });

  it("phone 380x844: 3 cards fit one phone screen, the title is one line and the Answer button stays on the row", async () => {
    const page = await browser!.newPage({ viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    try {
      await beforeAfter(page, threeHtml, [LONG, HIGH_RISK, SHORT], "bos-4479-phone-380");
      await page.setContent(threeHtml, { waitUntil: "load" });
      const got = await page.evaluate(read);
      expect(got.overflow, "the page scrolls sideways").toBeLessThanOrEqual(0);
      expect(got.rows).toBe(3);
      expect(got.sectionH, "the Needs you panel is taller than one phone screen").toBeLessThanOrEqual(844);
      got.titles.forEach((t, i) => {
        expect(t.text).toBe(shortTitle(three[i]!.question));
        expect(t.whiteSpace).toBe("nowrap");
        expect(t.textOverflow).toBe("ellipsis");
        expect(t.boxH, `"${t.text}" wraps past one line on a phone`).toBeLessThanOrEqual(30);
      });
      expect(got.titles[0]!.scrollW).toBeGreaterThan(got.titles[0]!.clientW);
      for (const b of got.buttons) {
        expect(b.sameRowAsTitle, "the Answer button sits on the row without stacking under it").toBe(true);
        expect(b.rowH, "the phone row is stretched to several lines").toBeLessThanOrEqual(110);
      }
      await expectContentEdges(page);
    } finally {
      await page.close();
    }
  });

  it("more than 3 open cards: only 3 rows show, plus an 'and N more' link to Decisions and the full count badge", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true });
    try {
      await page.setContent(allHtml, { waitUntil: "load" });
      const got = await page.evaluate(read);
      expect(got.rows).toBe(3);
      expect(got.moreText).toBe("and 1 more");
      expect(got.moreHref).toBe("#/decisions");
      expect(got.badge).toBe("4");
      expect(got.overflow).toBeLessThanOrEqual(0);
      await shot(page, "bos-4479-more-1667x724.png");
    } finally {
      await page.close();
    }
  });
});

describe.skipIf(!browser)("BOS-3960 stays fixed under BOS-4479: short titles readable at 400% zoom and wider text spacing", () => {
  const cases = [
    { name: "safari-1550", width: 1550, height: 1611, ratio: 2, touch: false, spacing: false, wrap: false, shot: "bos-4479-a11y-1550.png" },
    { name: "desktop-1667", width: 1667, height: 724, ratio: 3, touch: true, spacing: false, wrap: false, shot: "bos-4479-a11y-1667.png" },
    { name: "phone-390", width: 390, height: 844, ratio: 2, touch: true, spacing: false, wrap: false, shot: "bos-4479-a11y-390.png" },
    { name: "phone-390-spacing", width: 390, height: 844, ratio: 2, touch: true, spacing: true, wrap: true, shot: "bos-4479-a11y-390-spacing.png" },
    { name: "zoom400-320", width: 320, height: 800, ratio: 1, touch: true, spacing: false, wrap: true, shot: "bos-4479-a11y-320.png" },
    { name: "zoom400-320-spacing", width: 320, height: 800, ratio: 1, touch: true, spacing: true, wrap: true, shot: "bos-4479-a11y-320-spacing.png" },
  ];
  for (const c of cases) {
    it(`${c.name}: no sideways scroll, the short title is readable, and the full question is still reachable`, async () => {
      const page = await browser!.newPage({ viewport: { width: c.width, height: c.height }, deviceScaleFactor: c.ratio, hasTouch: c.touch, isMobile: c.touch });
      try {
        await page.setContent(allHtml, { waitUntil: "load" });
        if (c.spacing) {
          await page.addStyleTag({ content: SPACING });
          // Static markup runs no React effect: NeedsYou adds dash-needs-wide when it sees wider text spacing
          // (covered in dashboard-needs-you-right-now.test.tsx). Add the same class the effect adds.
          await page.evaluate(() => document.querySelector(".dash-needs")?.classList.add("dash-needs-wide"));
        }
        const got = await page.evaluate(read);
        expect(got.overflow, "the page scrolls sideways").toBeLessThanOrEqual(0);
        // Only the 3 rows show, but every shown card is a full link to its Decision card and keeps the whole
        // question in its title, so nothing is lost without a way to reach it.
        expect(got.titles).toHaveLength(3);
        got.titles.forEach((t, i) => {
          expect(t.href).toBe(`#/decisions/${decisions[i]!.id}`);
          expect(t.titleAttr).toBe(decisions[i]!.question);
          expect(t.text).toBe(shortTitle(decisions[i]!.question));
        });
        for (const t of got.titles) {
          expect(t.topOverflow, `${c.name}: the first line of "${t.text}" is clipped`).toBeGreaterThanOrEqual(-1);
          expect(t.bottomOverflow, `${c.name}: the last line of "${t.text}" is clipped`).toBeLessThanOrEqual(1);
          if (c.wrap) {
            expect(t.whiteSpace, `${c.name}: the short title should wrap at 400% zoom / wider text spacing`).toBe("normal");
            expect(t.scrollH, `${c.name}: "${t.text}" is cut off at 400% zoom / wider text spacing`).toBeLessThanOrEqual(t.clientH + 1);
          } else {
            expect(t.scrollH, `${c.name}: "${t.text}" is cut off vertically`).toBeLessThanOrEqual(t.clientH + 1);
          }
        }
        if (c.wrap) {
          // The long playbook short title really wraps past one line rather than being cut off.
          expect(got.titles[0]!.boxH, `${c.name}: the long short title did not wrap`).toBeGreaterThan(30);
        }
        // No text sits on or past the panel's padding edge (BOS-3552; docs/28).
        await expectContentEdges(page);
        if (c.shot) await shot(page, c.shot);
      } finally {
        await page.close();
      }
    });
  }
});
