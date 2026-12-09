// BOS-3971: the plain "In review" lane read "0 / Nothing to review" while every ticket in review sat in the lanes beside
// it (Being checked, Approved merging, Passed held, "Your review"). At phone width those lanes are off the visible edge,
// so the owner saw an empty In review column beside a Blocked header naming a ticket "in review". The lane's header now
// counts the sibling-lane tickets and names which side each sits on.
//
// This is the real-browser geometry check (BOS-2511, DR-075): it drives the real app (real components + styles.css, served
// by Vite) in headless Chromium at the owner's recorded widths, with seeded boards. It asserts what the owner sees and that
// the hint sits inside the lane without overlapping the title or the empty text — not that a class exists. A jsdom render
// measures zeros, so it cannot stand in for this. BOS-3971 review: this replaces the two near-identical real-page files, so
// CI starts Chromium + Vite once, not twice, and covers a ticket waiting on its reviewer, a left-side "being checked" lane,
// a "Your review" ticket in the review state, and a non-review Blocked ticket waiting on the owner.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// Read styles.css so a renamed/removed rule that the hint relies on (no overflow) fails here, not on the phone.
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const now = () => new Date().toISOString();
const reviewTicket = (id: string, n: number, stage: string | null, extra: Record<string, unknown> = {}) => ({
  id, title: `Review ticket ${n} with a title long enough to wrap onto two lines in a card`, number: n, systemState: "review", outcome: null,
  assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: "bossman/x", risk: "low", size: 2,
  planFirst: false, plan: null, planApprovedAt: null, featureId: null, body: null, lastActivityAt: now(), stateChangedAt: now(),
  waitingOnOwner: false, reviewStage: stage, hold: null, ...extra,
});
const otherTicket = (id: string, n: number, state: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Ticket ${n} in ${state}`, number: n, systemState: state, outcome: null,
  assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: "bossman/x", risk: "low", size: 2,
  planFirst: false, plan: null, planApprovedAt: null, featureId: null, body: null, lastActivityAt: now(), stateChangedAt: now(),
  waitingOnOwner: false, reviewStage: null, hold: null, ...extra,
});
const col = (i: number, state: string, name: string, tickets: unknown[]) => ({ id: `col${i}`, name, systemState: state, wipLimit: null, tickets });
const held = { hold: { id: "h", ticketId: "h1", system: false, label: "waits on BOS-9", reason: "keep it back", reviewer: "Rex", waits: [], ready: false } };

// The whole picture, all in one board: a ticket still with its reviewer (plain lane), one approved and merging, one held,
// one being checked (a lane that renders LEFT of the plain lane), the owner's review ticket in the review state (hoisted to
// the first lane), and — to guard the count — a Blocked ticket that also waits on the owner but is NOT in review.
// r1 (plain lane), m1 (merging), h1 (held), c1 (being checked), y1 (Your review: waiting on the owner, in review), and the
// Blocked b1 which also waits on the owner but is NOT in review — so the count must be 5, not 6. The empty-text and "← / →"
// checks and the search-hide checks use variants without r1, so the plain lane is empty while review tickets exist.
const board = (extra: Record<string, unknown> = {}) => ({
  project: (API["/api/projects/p1/board"] as { project: unknown }).project,
  workingAgents: 0,
  withoutTicket: [],
  columns: [
    col(0, "blocked", "Blocked", [otherTicket("b1", 10, "blocked", { blockedBy: [], waitingOnOwner: true })]),
    col(1, "review", "Review", [
      reviewTicket("r1", 1, "awaiting_review"),
      reviewTicket("m1", 2, "merging"),
      reviewTicket("h1", 3, "held", held),
      reviewTicket("c1", 4, "checking"),
      reviewTicket("y1", 5, "awaiting_review", { waitingOnOwner: true, assignedToOwner: true }),
    ]),
    col(2, "done", "Done", []),
  ],
  ...extra,
});

async function open(width: number, height: number, touch: boolean, b: ReturnType<typeof board>): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: touch ? 3 : 1, hasTouch: touch, isMobile: touch })) as Page;
  await stubApi(page, { ...API, "/api/projects/p1/board": b });
  await page.goto(`${server!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".board-scroll .ticket h3", { timeout: 15_000 });
  return page;
}

type Measured = {
  count: string;
  hintText: string;
  empty: string;
  laneText: string;
  onBoard: string[];
  overlaps: boolean;
  cardOverlaps: boolean;
  hintInside: boolean;
  hintOverflow: number;
  clipped: boolean;
};

const measure = (): Measured => {
  const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  const lane = Array.from(document.querySelectorAll("section.lane")).find((s) => s.querySelector("h2")?.textContent === "In review") as HTMLElement | null;
  const onBoard = Array.from(document.querySelectorAll(".board-scroll [data-ticket-id]")).map((e) => e.getAttribute("data-ticket-id") ?? "");
  if (!lane) return { count: "", hintText: "", empty: "", laneText: "", onBoard, overlaps: false, cardOverlaps: false, hintInside: false, hintOverflow: 0, clipped: false };
  const title = lane.querySelector(".lane-title") as HTMLElement | null;
  const count = title?.querySelector(".mono")?.textContent ?? "";
  const hint = lane.querySelector('[data-testid="lane-review-elsewhere"]') as HTMLElement | null;
  const emptyEl = lane.querySelector(".lane-empty") as HTMLElement | null;
  const laneBox = lane.getBoundingClientRect();
  const hintBox = hint?.getBoundingClientRect();
  const titleBox = title?.getBoundingClientRect();
  const emptyBox = emptyEl?.getBoundingClientRect();
  // Real overlap test (a tautology on line height, as the first draft had, can never fail).
  const overlaps = !!hintBox && ((!!titleBox && intersects(hintBox, titleBox)) || (!!emptyBox && intersects(hintBox, emptyBox)));
  // Criterion 2: with a ticket in the plain lane, the hint must not overlap the first card of the lane.
  const firstCard = lane.querySelector(".ticket") as HTMLElement | null;
  const cardOverlaps = !!hintBox && !!firstCard && intersects(hintBox, firstCard.getBoundingClientRect());
  const hintStyle = hint ? getComputedStyle(hint) : null;
  const linePx = hintStyle ? parseFloat(hintStyle.lineHeight) || (parseFloat(hintStyle.fontSize) || 12) * 1.3 : 0;
  const clipped = !!hintBox && hintBox.height > 0 && linePx > 0 && hintBox.height < linePx - 0.5;
  return {
    count,
    hintText: hint?.textContent ?? "",
    empty: emptyEl?.textContent ?? "",
    laneText: lane.textContent ?? "",
    onBoard,
    overlaps,
    cardOverlaps,
    hintInside: !hintBox || (hintBox.left >= laneBox.left - 0.5 && hintBox.right <= laneBox.right + 0.5),
    hintOverflow: hint ? hint.scrollWidth - hint.clientWidth : 0,
    clipped,
  };
};

// A board whose review tickets are only in the sibling lanes (plain lane empty), for the empty-text and search-hide checks.
const siblingOnlyBoard = () => {
  const b = board();
  const reviewCol = b.columns[1] as { tickets: Array<{ id: string }> };
  reviewCol.tickets = reviewCol.tickets.filter((t) => t.id !== "r1");
  return b;
};

// The owner's recorded screens (devices tool): Brave 1667px touch and Safari 1550px mouse, plus the phone width the ticket
// reports (380px). Heights are the tool's 100dvh figures for the desktop ones and a phone-height default for 380.
const sizes: Array<[string, number, number, boolean]> = [
  ["brave-1667", 1667, 724, true],
  ["safari-1550", 1550, 1611, false],
  ["desktop-1440", 1440, 900, false],
  ["phone-380", 380, 800, true],
];
const skip = !browser || !server;

describe.skipIf(skip)("the In review lane accounts for its sibling lanes, in a real browser (BOS-3971)", () => {
  it("style check: the class the hint relies on still exists", () => {
    expect(css).toMatch(/\.lane-hint\b/);
  });

  for (const [label, w, h, touch] of sizes) {
    it(`${label}: header counts and names every sibling-lane ticket, each seeded ticket is on the board, the hint fits and does not overlap`, async () => {
      const page = await open(w, h, touch, board());
      try {
        // Bring the plain In review lane into view, sideways and vertically, so the phone screenshot actually shows it.
        await page.evaluate(() => {
          const lane = Array.from(document.querySelectorAll("section.lane")).find((s) => s.querySelector("h2")?.textContent === "In review") as HTMLElement | null;
          const scroller = document.querySelector(".board-scroll") as HTMLElement | null;
          if (!lane) return;
          const box = lane.getBoundingClientRect();
          if (scroller) scroller.scrollLeft = scroller.scrollLeft + box.left - 12;
          lane.scrollIntoView({ block: "start" });
        });
        const r = await page.evaluate(measure);

        // Every seeded ticket renders somewhere on the board (criterion 2: one waiting on its reviewer, one merging, one held).
        for (const id of ["r1", "m1", "h1", "c1", "y1"]) expect(r.onBoard).toContain(id);

        // The header counts every review-state sibling plus r1 in the plain lane (m1, h1, c1, y1, r1). The Blocked b1 waits on
        // the owner but is NOT in review, so it must not be counted here (that was the review's finding 1).
        expect(r.count).toBe("5");

        // The hint names each side: Being checked and Your review sit to the LEFT (←), merging and held to the RIGHT (→),
        // and r1 is the "1 waiting for review" in the plain lane itself.
        expect(r.hintText).toContain("1 waiting for review");
        expect(r.hintText).toContain("1 being checked");
        expect(r.hintText).toContain("1 in Your review");
        expect(r.hintText).toMatch(/← · 1 waiting for review/);
        expect(r.hintText).toContain("→ 1 merging · 1 held");
        // Direction: the left-side group ends with ← before the base count, and the right group starts with →.
        const leftArrowAt = r.hintText.indexOf("←");
        const baseAt = r.hintText.indexOf("waiting for review");
        const rightArrowAt = r.hintText.indexOf("→");
        expect(leftArrowAt).toBeGreaterThanOrEqual(0);
        expect(leftArrowAt).toBeLessThan(baseAt);
        expect(rightArrowAt).toBeGreaterThan(baseAt);

        // Never the old "Nothing to review" while review tickets exist.
        expect(r.laneText).not.toContain("Nothing to review");

        // Geometry: inside the lane, no horizontal overflow, no clipping, no overlap with the title or empty text.
        expect(r.hintInside).toBe(true);
        expect(r.hintOverflow).toBeLessThanOrEqual(1);
        expect(r.clipped).toBe(false);
        expect(r.overlaps).toBe(false);
        // r1 is in the plain lane, so a card is present: the hint must not sit on top of it (criterion 2).
        expect(r.cardOverlaps).toBe(false);

        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) {
          const { mkdirSync } = await import("node:fs");
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: path.join(dir, `bos-3971-render-${label}.png`), fullPage: false });
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  it("phone-380: with the base lane empty, the empty text names both sides instead of 'Nothing to review'", async () => {
    // No r1 here: every review ticket is in a sibling lane, so the plain lane is empty but review tickets exist.
    const page = await open(380, 800, true, siblingOnlyBoard());
    try {
      const r = await page.evaluate(measure);
      expect(r.laneText).not.toContain("Nothing to review");
      expect(r.empty).toContain("Nothing is waiting for a reviewer right now");
      expect(r.empty).toContain("←");
      expect(r.empty).toContain("→");
    } finally {
      await page.close();
    }
  }, 60_000);

  it("phone-380: a search that hides the sibling lanes says no tasks match, never 'Nothing to review'", async () => {
    // Review tickets exist only in sibling lanes (base In review empty), and a search matching none hides them all, so the
    // plain lane's own tickets and its sibling count are both empty — the case the review said fell through to "Nothing to
    // review" (Board.tsx:1614-1630). The sibling-only board is built first so the fallthrough is real.
    const page = await open(380, 800, true, siblingOnlyBoard());
    try {
      await page.evaluate(() => {
        const input = document.querySelector(".board-search") as HTMLInputElement | null;
        if (input) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
          setter.call(input, "zzz-no-such-ticket");
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      });
      // Give React a moment to re-render the lanes.
      await page.waitForFunction(() => {
        const lane = Array.from(document.querySelectorAll("section.lane")).find((s) => s.querySelector("h2")?.textContent === "In review");
        return !!lane && /match|Nothing/i.test(lane.querySelector(".lane-empty")?.textContent ?? "");
      }, { timeout: 5_000 });
      const r = await page.evaluate(measure);
      expect(r.laneText).not.toContain("Nothing to review");
      expect(r.empty).toMatch(/No review tasks match your search or filters/);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("desktop-1440: a truly empty In review column (no review tickets, no search or filters) says 'Nothing to review'", async () => {
    // The review's Bug 1: laneList always emits the merging/mine sibling lanes even when empty, so the plain lane must NOT
    // read "No review tasks match your search or filters" when nothing is in review and no filter is set.
    const empty = board();
    (empty.columns[1] as { tickets: unknown[] }).tickets = [];
    const page = await open(1440, 900, false, empty);
    try {
      const r = await page.evaluate(measure);
      expect(r.count).toBe("0");
      expect(r.empty).toContain("Nothing to review");
      expect(r.empty).not.toContain("No review tasks match");
      expect(r.laneText).not.toContain("No review tasks match");
    } finally {
      await page.close();
    }
  }, 60_000);
});
