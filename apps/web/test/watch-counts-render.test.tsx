import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { GO_LIVE_EXPLAINED, WATCHING_EXPLAINED, WATCH_WORDS } from "@boss-man/shared";
import { WatchLaneCounts, WatchLaneHead, WatchLaneHint } from "../src/components/WatchLaneCounts";
import { WorkStands } from "../src/components/WorkStands";
import { uncountedLine } from "../src/pages/Dashboard";
import { phrasesWithTwoNumbers } from "./one-phrase-one-number";

// BOS-2934: the owner saw "Merged, watching" keep growing while an update was held for 20 hours: every merge waiting
// for go-live read as one more watch. The Dashboard's "Moving by itself" box and the Board's Merged, watching lane now
// show "waiting for go-live" apart from "watching", each with its count, and a check ticket counts with its build.
// Real styles.css in Chromium at the owner's two recorded screens and a phone. Skipped where no browser is installed.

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

const scratch = process.env.BOSSMAN_SCRATCH;

const merged = "a".repeat(40);
// Two builds waiting for go-live (one with its check ticket, counted once), and three live watches.
const lane = [
  { systemState: "blocked", mergeCommit: merged, goLiveWaiting: true },
  { systemState: "blocked", mergeCommit: merged, goLiveWaiting: true },
  { systemState: "blocked", mergeCommit: null, checksParentMerged: true, goLiveWaiting: true, countedWithParent: true },
  { systemState: "blocked", mergeCommit: merged, goLiveWaiting: false },
  { systemState: "in_progress", mergeCommit: merged, goLiveWaiting: false },
  { systemState: "blocked", mergeCommit: null, checksParentMerged: true, goLiveWaiting: false, countedWithParent: false },
];

const otherLane = (name: string) => `<section class="lane"><header class="lane-head"><div class="lane-title"><h2>${name}</h2><span class="mono">3</span></div></header></section>`;
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main" style="padding:16px">${renderToStaticMarkup(
  <WorkStands working={2} counts={{ inProgress: 6, nextUp: 5, beingChecked: 6, waitingGoLive: 21, watching: 29 }} hrefFor="#/board" />,
)}<div class="board-scroll"><div class="board">${["Backlog", "Ready", "In progress", "Review"].map(otherLane).join("")}<section class="lane parked" data-testid="watch-lane">${renderToStaticMarkup(
  <WatchLaneHead tickets={lane} />,
)}</section>${["Blocked", "Done"].map(otherLane).join("")}</div></div></main></body></html>`;

// BOS-2965: the owner's Board on 28 Nov: 2 waiting for go-live and 58 watching (one check ticket counted with its
// build). The Board (strip + lane) and the Dashboard (strip + "Tasks in progress" line) side by side as one page.
const ownerLane = [
  { systemState: "blocked", mergeCommit: merged, goLiveWaiting: true },
  { systemState: "blocked", mergeCommit: merged, goLiveWaiting: true },
  ...Array.from({ length: 58 }, () => ({ systemState: "blocked", mergeCommit: merged, goLiveWaiting: false })),
  { systemState: "blocked", mergeCommit: null, checksParentMerged: true, goLiveWaiting: false, countedWithParent: true },
];
const ownerCounts = { inProgress: 6, nextUp: 5, beingChecked: 1, waitingGoLive: 2, watching: 58 };
const ownerHtml = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main" style="padding:16px"><div data-testid="board-page">${renderToStaticMarkup(
  <WorkStands working={2} counts={ownerCounts} />,
)}<div class="board-scroll"><div class="board">${["Ready", "In progress", "Review"].map(otherLane).join("")}<section class="lane parked" data-testid="watch-lane">${renderToStaticMarkup(
  <WatchLaneHead tickets={ownerLane} />,
)}</section></div></div></div><div data-testid="dashboard-page">${renderToStaticMarkup(<WorkStands working={2} counts={ownerCounts} hrefFor="#/board" />)}<a class="card stat"><strong>6</strong><span>Tasks in progress</span><small class="muted" data-testid="dash-uncounted">${uncountedLine(ownerCounts)}</small></a></div></main></body></html>`;

describe("watch counts (BOS-2934)", () => {
  it("counts each watch once, go-live apart from watching", () => {
    const text = renderToStaticMarkup(<WatchLaneCounts tickets={lane} />);
    expect(text).toContain("2 waiting for go-live");
    expect(text).toContain("3 watching");
    // An older server sends no go-live flags: everything in the lane reads as watching, as before.
    expect(renderToStaticMarkup(<WatchLaneCounts tickets={[{ systemState: "blocked", mergeCommit: merged }]} />)).toContain("0 waiting for go-live");
  });
  it("the strip hides waiting for go-live at 0 and shows it apart when there is one", () => {
    const none = renderToStaticMarkup(<WorkStands counts={{ inProgress: 1, nextUp: 0, beingChecked: 0, waitingGoLive: 0, watching: 4 }} />);
    expect(none).not.toContain("waiting for go-live");
    expect(none).toContain("watching");
    expect(none).not.toContain("merged");
    expect(none).toContain(`title="${WATCHING_EXPLAINED}"`);
    const some = renderToStaticMarkup(<WorkStands counts={{ inProgress: 1, nextUp: 0, beingChecked: 0, waitingGoLive: 3, watching: 4 }} />);
    expect(some).toContain('data-testid="standing-waitingGoLive"');
    expect(some).toContain(`title="${GO_LIVE_EXPLAINED}"`);
  });

  it("says what waiting for go-live means in the lane hint, from the owner terms list (BOS-2709)", () => {
    expect(renderToStaticMarkup(<WatchLaneHint />)).toContain(`Waiting for go-live: ${GO_LIVE_EXPLAINED}`);
    expect(renderToStaticMarkup(<WatchLaneHint />)).toContain(`Watching: ${WATCHING_EXPLAINED}`);
  });

  // BOS-2965: the heading said "Merged, watching" with the total (60) while the strip said "58 merged, watching".
  it("heads the lane \"Merged\" with the two counts added up, so no phrase names two numbers", () => {
    const head = renderToStaticMarkup(<WatchLaneHead tickets={lane} />).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(head).toContain("Merged 5 ");
    // The heading is literal text (so the screen inventory lists it); it must stay the table's word.
    expect(head).toContain(`${WATCH_WORDS.lane} 5 `);
    expect(head).not.toMatch(/merged, watching/i);
    // The page the owner saw, as text: the helper names the clash; the new words have none.
    const old = "2 waiting for go-live · 58 merged, watching … 2 waiting for go-live · 58 watching";
    expect(phrasesWithTwoNumbers(old, [{ phrase: "Merged, watching", n: 60 }], ["merged, watching", "waiting for go-live"])).toEqual(['"merged, watching" shows 58 and 60']);
    const strip = renderToStaticMarkup(<WorkStands counts={{ inProgress: 1, nextUp: 0, beingChecked: 0, waitingGoLive: 2, watching: 3 }} />).replace(/<[^>]+>/g, " ");
    expect(phrasesWithTwoNumbers(`${strip} ${head}`, [{ phrase: "Merged", n: 5 }])).toEqual([]);
    // A heading that reused a strip phrase for its total would be named.
    expect(phrasesWithTwoNumbers(`${strip} ${head}`, [{ phrase: "watching", n: 5 }])).toEqual(['"watching" shows 3 and 5']);
  });

  // BOS-3168: the Dashboard's small line said "· none counted"; it now says what those tasks are not counted as.
  it("says what the extra tasks are not counted as, and drops it when there are none (BOS-3168)", () => {
    expect(uncountedLine(ownerCounts)).toBe("5 next up · 1 being checked · 2 waiting for go-live · 58 watching (not counted as in progress)");
    expect(uncountedLine({})).toBe("Nothing else is waiting");
  });
});

const read = () => {
  const box = (el: Element | null) => {
    const r = el?.getBoundingClientRect();
    return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height } : null;
  };
  const quiet = document.querySelector(".standing-quiet");
  const laneEl = document.querySelector('[data-testid="watch-lane"]');
  const lineHeight = (el: Element | null) => (el ? parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.4 : 0);
  return {
    stripText: (quiet?.textContent ?? "").replace(/\s+/g, " "),
    quiet: box(quiet),
    goLiveItem: box(document.querySelector('[data-testid="standing-waitingGoLive"]')),
    watchingItem: box(document.querySelector('[data-testid="standing-watching"]')),
    lane: box(laneEl),
    counts: box(document.querySelector('[data-testid="lane-watch-counts"]')),
    countsText: (document.querySelector('[data-testid="lane-watch-counts"]')?.textContent ?? "").replace(/\s+/g, " "),
    goLive: box(document.querySelector('[data-testid="lane-go-live"]')),
    watching: box(document.querySelector('[data-testid="lane-watching"]')),
    line: lineHeight(document.querySelector('[data-testid="lane-go-live"]')),
    title: box(laneEl?.querySelector("h2") ?? null),
    titleText: (laneEl?.querySelector(".lane-title")?.textContent ?? "").replace(/(\D)(\d)/, "$1 $2"),
  };
};

// GitHub's runners have no IBM Plex Sans and fall back to a wider font: there the one-line counts ran 7-13 px past a
// 200-209 px lane, while they just fitted here. The "wide font" rows widen every glyph so that case fails here too.
const wideFont = "<style>.lane-watch-counts, .standing-quiet { letter-spacing: 0.12em; }</style>";
const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2, extra: "" },
  { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true, extra: "" },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, extra: "" },
  { name: "safari-1550, wide font", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2, extra: wideFont },
  { name: "phone-380, wide font", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, extra: wideFont },
];

describe.skipIf(!browser)("watch counts in a real browser (BOS-2934)", () => {
  for (const d of devices) {
    it(`${d.name}: the strip and the lane show waiting for go-live and watching as two counts, each whole`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html.replace("</head>", `${d.extra}</head>`), { waitUntil: "load" });
        const g = await page.evaluate(read);
        // Dashboard strip: two items, each inside the dashed box, go-live first.
        expect(g.stripText).toContain("21 waiting for go-live");
        expect(g.stripText).toContain("29 watching");
        expect(g.stripText).not.toMatch(/merged/i);
        expect(g.titleText).toBe("Merged 5");
        for (const it of [g.goLiveItem!, g.watchingItem!]) {
          expect(it.left).toBeGreaterThanOrEqual(g.quiet!.left);
          expect(it.right).toBeLessThanOrEqual(g.quiet!.right + 1);
        }
        expect(g.goLiveItem!.left < g.watchingItem!.left || g.goLiveItem!.top < g.watchingItem!.top).toBe(true);
        // Board lane: the two counts under the heading, inside the lane, each on one line (never broken mid-count).
        expect(g.countsText).toBe("2 waiting for go-live · 3 watching");
        expect(g.counts!.top).toBeGreaterThanOrEqual(g.title!.bottom - 1);
        for (const part of [g.goLive!, g.watching!]) {
          expect(part.left).toBeGreaterThanOrEqual(g.lane!.left);
          expect(part.right).toBeLessThanOrEqual(g.lane!.right + 1);
          expect(part.height).toBeLessThanOrEqual(g.line * 1.5);
        }
        if (scratch) await page.screenshot({ path: `${scratch}/watch-counts-${d.name.replace(/\W+/g, "-")}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }

  // BOS-2965: at the owner's two recorded screens, the numbers they saw (58 and 60 under "merged, watching").
  for (const d of devices.filter((x) => !x.extra && !x.isMobile)) {
    it(`${d.name}: with 2 waiting for go-live and 58 watching, no phrase shows two numbers on the Board or Dashboard`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch });
      try {
        await page.setContent(ownerHtml, { waitUntil: "load" });
        const t = await page.evaluate(() => {
          const el = (s: string) => document.querySelector<HTMLElement>(s);
          return {
            body: document.body.innerText,
            board: el('[data-testid="board-page"]')?.innerText ?? "",
            dash: el('[data-testid="dashboard-page"]')?.innerText ?? "",
            heading: el('[data-testid="watch-lane"] h2')?.innerText ?? "",
            headingN: Number(el('[data-testid="watch-lane"] .lane-title .mono')?.innerText),
            headingW: el('[data-testid="watch-lane"] h2')?.getBoundingClientRect().width ?? 0,
          };
        });
        expect(`${t.heading} ${t.headingN}`).toBe("Merged 60");
        expect(t.headingW).toBeGreaterThan(0);
        expect(t.board.replace(/\s+/g, " ")).toContain("2 waiting for go-live · 58 watching");
        expect(t.dash.replace(/\s+/g, " ")).toContain("2 waiting for go-live · 58 watching (not counted as in progress)");
        expect(t.body).not.toMatch(/merged, watching/i);
        // Board and Dashboard text, built from the same counts here: each phrase has one number.
        const heads = [{ phrase: t.heading, n: t.headingN }];
        expect(phrasesWithTwoNumbers(t.board, heads)).toEqual([]);
        expect(phrasesWithTwoNumbers(t.dash)).toEqual([]);
        expect(phrasesWithTwoNumbers(`${t.board} ${t.dash}`, heads)).toEqual([]);
        if (scratch) await page.screenshot({ path: `${scratch}/owner-numbers-${d.name.replace(/\W+/g, "-")}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
