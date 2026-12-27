import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { blockedHeading, groupBlocked, type BlockWaitInput } from "@boss-man/shared";
import { BlockGroups } from "../src/components/BlockGroups";
import { WorkStands } from "../src/components/WorkStands";

// BOS-3106: the Blocked lane with its groups and the strip's "blocked" and "parked until a date" items, in the real
// styles.css in a headless browser at the owner's devices and a phone: nothing sticks out sideways, the group headings
// stay inside the lane and wrap, and each group's cards sit under its own heading. Skipped where no browser is installed.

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `blocked-groups-${name}.png`) : null);

const NOW = Date.parse("2026-11-30T10:00:00Z");
const ref = (n: number | null | undefined) => (n ? `BOS-${n}` : null);
const on = (n: number, state: string, over: Partial<NonNullable<BlockWaitInput["blockedBy"]>[number]> = {}) => ({ ticketId: `b${n}`, ticketNumber: n, ticketState: state, engagementId: null, decisionId: null, ...over });
const t = (id: string, title: string, over: Partial<BlockWaitInput> = {}) => ({ id, title, systemState: "blocked", blockedBy: [] as BlockWaitInput["blockedBy"], ...over });
// BOS-3636: the held approved blocker (BOS-3246) is labelled with its Board lane ("approved, waiting to merge"), not "in review".
const tickets = [
  t("a", "Wait on the gate fix", { blockedBy: [on(2890, "review", { ticketReviewStage: "awaiting_review" })] }),
  t("b", "A second task waiting on the same fix, with a long title that has to wrap inside a narrow phone lane", { blockedBy: [on(2890, "review", { ticketReviewStage: "awaiting_review" })] }),
  t("f", "Wait on the held approved fix", { blockedBy: [on(3246, "review", { ticketReviewStage: "held" })] }),
  t("c", "Needs the 1 Dec release", { blockedUntil: "2026-12-01T00:00:00Z" }),
  t("d", "Waits with no blocker recorded"),
];
const groups = groupBlocked(tickets, NOW, ref);

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main" style="padding:16px">${renderToStaticMarkup(
  <>
    <WorkStands working={0} counts={{ inProgress: 3, nextUp: 1, beingChecked: 0, watching: 2, waitingGoLive: 1, blocked: 4, parkedUntil: 2 }} hrefFor="#/board" />
    <div className="board">
      <section className="lane" aria-label="Blocked">
        <header className="lane-head">
          <div className="lane-title">
            <h2>Blocked</h2>
            <span className="mono">{tickets.length}</span>
          </div>
          <span className="lane-hint" data-testid="lane-blocked-heading">{blockedHeading(groups)}</span>
        </header>
        <BlockGroups groups={groups} card={(x) => <article className="ticket" key={x.id}><a href="#/t">{x.title}</a></article>} />
      </section>
    </div>
  </>,
)}</main></body></html>`;

const read = () => {
  const lane = document.querySelector(".lane")!.getBoundingClientRect();
  return {
    heading: document.querySelector('[data-testid="lane-blocked-heading"]')!.textContent,
    groupHeads: [...document.querySelectorAll('[data-testid="block-group"] .block-group-head')].map((h) => h.textContent),
    groups: [...document.querySelectorAll('[data-testid="block-group"]')].map((g) => {
      const r = g.getBoundingClientRect();
      const head = g.querySelector(".block-group-head")!.getBoundingClientRect();
      const cards = [...g.querySelectorAll(".ticket")].map((c) => c.getBoundingClientRect());
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, headBottom: head.bottom, cardsTop: cards.map((c) => c.top), cardsRight: cards.map((c) => c.right) };
    }),
    lane: { left: lane.left, right: lane.right },
    strip: (document.querySelector('[data-testid="work-stands"]')!.textContent ?? "").replace(/\s+/g, " "),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 900 }, deviceScaleFactor: 2 },
  { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Blocked lane groups in a real browser (BOS-3106)", () => {
  for (const d of devices) {
    it(`${d.name}: groups stay inside the lane, cards sit under their heading`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const g = await page.evaluate(read);
        expect(g.heading).toBe("waiting on 3 things");
        expect(g.strip).toContain("4 blocked");
        expect(g.strip).toContain("2 parked until a date");
        expect(g.groups).toHaveLength(4);
        // BOS-3636: the held approved blocker's label names its Board lane, never its stored state.
        expect(g.groupHeads).toContain("1 waits on BOS-3246 (approved, waiting to merge)");
        expect(g.groupHeads.some((h) => h?.includes("3246") && h.includes("(in review)"))).toBe(false);
        expect(g.groupHeads).toContain("2 wait on BOS-2890 (in review)");
        for (const grp of g.groups) {
          expect(grp.left).toBeGreaterThanOrEqual(g.lane.left - 1);
          expect(grp.right).toBeLessThanOrEqual(g.lane.right + 1);
          for (const top of grp.cardsTop) expect(top).toBeGreaterThanOrEqual(grp.headBottom - 1);
          for (const right of grp.cardsRight) expect(right).toBeLessThanOrEqual(grp.right + 1);
        }
        // Groups stack: each starts below the one before it.
        for (let i = 1; i < g.groups.length; i++) expect(g.groups[i]!.top).toBeGreaterThanOrEqual(g.groups[i - 1]!.bottom - 1);
        expect(g.overflow).toBeLessThanOrEqual(0);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
