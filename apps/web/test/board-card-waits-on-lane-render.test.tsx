import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { BoardTicket } from "../src/api";
import { TicketCard } from "../src/pages/Board";

// BOS-3636: the Blocked lane's group heading named a blocker's Board lane ("approved, waiting to merge"), but the card's
// own "Waits on" line still printed only "BOS-3609 · Claude…" with no lane, so the owner could not tell a held approved
// blocker from one still in review. The owner's live screenshot showed exactly that. The line (collapsed, expanded and its
// tooltip) must use the same boardLane words, so it can never contradict the lane the blocker's card sits in.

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `board-waits-on-lane-${name}.png`) : null);

function blocked(waitingOn: Array<{ n: number; state: string; stage?: "awaiting_review" | "merging" | "held" | "checking" | null; owner?: boolean; title?: string }>): BoardTicket {
  return {
    id: "t1",
    number: 3623,
    title: "Owner screens: keep each screen's typical tasks within reach",
    systemState: "blocked",
    outcome: null,
    assigneeAgentId: "a1",
    assignedToOwner: false,
    dueDate: null,
    blockedBy: waitingOn.map((w) => ({ ticketId: `b${w.n}`, ticketNumber: w.n, ticketTitle: w.title ?? "Claude usage resets on the 1st", ticketState: w.state, ticketReviewStage: w.stage ?? null, ticketWaitingOnOwner: w.owner ?? null, engagementId: null, decisionId: null })),
    branch: null,
    risk: null,
    planFirst: false,
    planApprovedAt: null,
    hasPlan: false,
    featureId: null,
    featureTitle: null,
    working: [],
  };
}

function card(t: BoardTicket) {
  return renderToStaticMarkup(<TicketCard t={t} mine={false} merging={false} who={undefined} name="George" prefix="BOS" companyId="c1" tiers={[]} numberOf={() => null} onRunNow={() => {}} />);
}

describe("Board card 'Waits on' line names the blocker's Board lane (BOS-3636)", () => {
  it("a held approved blocker reads 'approved, waiting to merge', never 'in review'", () => {
    const html = card(blocked([{ n: 3609, state: "review", stage: "held" }]));
    expect(html).toContain("Waits on");
    expect(html).toContain("BOS-3609");
    expect(html).toContain("(approved, waiting to merge)");
    expect(html).not.toContain("(in review)");
  });
  it("a blocker still awaiting reviews keeps 'in review'", () => {
    const html = card(blocked([{ n: 3609, state: "review", stage: "awaiting_review" }]));
    expect(html).toContain("(in review)");
  });
  it("a blocker in the Being checked lane says 'being checked'", () => {
    const html = card(blocked([{ n: 3609, state: "review", stage: "checking" }]));
    expect(html).toContain("(being checked)");
    expect(html).not.toContain("(in review)");
  });
  it("with several blockers, each is labelled with its own lane", () => {
    const html = card(
      blocked([
        { n: 3609, state: "review", stage: "held" },
        { n: 3610, state: "review", stage: "checking" },
      ]),
    );
    expect(html).toContain("(approved, waiting to merge)");
    expect(html).toContain("(being checked)");
    expect(html).not.toContain("(in review)");
  });
});

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="board"><section class="lane" style="width:260px;box-sizing:border-box">${card(
  blocked([
    { n: 3609, state: "review", stage: "held" },
    { n: 3610, state: "review", stage: "checking" },
  ]),
)}</section></div></main></body></html>`;

const read = () => {
  const line = document.querySelector(".waits-open, .note.clamp1") as HTMLElement | null;
  const lane = document.querySelector(".lane")!.getBoundingClientRect();
  const cardEl = document.querySelector("article.ticket")!.getBoundingClientRect();
  return {
    text: (line?.textContent ?? "").replace(/\s+/g, " ").trim(),
    left: cardEl.left,
    right: cardEl.right,
    laneLeft: lane.left,
    laneRight: lane.right,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 900 }, deviceScaleFactor: 2 },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Board card 'Waits on' line in a real browser (BOS-3636)", () => {
  for (const d of devices) {
    it(`${d.name}: the line names each blocker's lane and stays inside the lane`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const g = await page.evaluate(read);
        expect(g.text).toContain("(approved, waiting to merge)");
        expect(g.text).toContain("(being checked)");
        expect(g.left).toBeGreaterThanOrEqual(g.laneLeft - 1);
        expect(g.right).toBeLessThanOrEqual(g.laneRight + 1);
        expect(g.overflow).toBeLessThanOrEqual(0);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
