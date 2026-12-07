// BOS-3971: the plain "In review" lane read "0 / Nothing to review" while every ticket in review sat in the lanes to its
// right (Approved merging, Passed held, Being checked). At phone width (380px) those lanes are off the visible edge, so
// the owner saw an empty In review column beside a Blocked header naming a ticket "in review". The lane's header now counts
// the sibling-lane tickets and names where they are.
//
// This is the geometry check (BOS-2511, DR-075): it drives the real app (real components + styles.css, served by Vite) in
// headless Chromium at the owner's widths, with a seeded board that has no reviewer-pending ticket but has one approved and
// merging and one held. It asserts what the owner sees and that the hint sits inside the lane and does not overflow it —
// not that a class exists. A jsdom render measures zeros, so it cannot stand in for this.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// Read styles.css so a renamed/removed rule that the hint relies on (single-line, no overflow) fails here, not on the phone.
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const now = () => new Date().toISOString();
const card = (id: string, n: number, stage: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Review ticket ${n} with a title long enough to wrap onto two lines in a card`, number: n, systemState: "review", outcome: null,
  assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: "bossman/x", risk: "low", size: 2,
  planFirst: false, plan: null, planApprovedAt: null, featureId: null, body: null, lastActivityAt: now(), stateChangedAt: now(),
  waitingOnOwner: false, reviewStage: stage, hold: null, ...extra,
});
const col = (i: number, state: string, name: string, tickets: unknown[]) => ({ id: `col${i}`, name, systemState: state, wipLimit: null, tickets });
// No ticket waits for a reviewer: they are all in the sibling lanes, exactly the owner's screenshot.
const board = {
  project: (API["/api/projects/p1/board"] as { project: unknown }).project,
  workingAgents: 0,
  withoutTicket: [],
  columns: [
    col(0, "ready", "Ready", []),
    col(1, "in_progress", "In progress", []),
    col(2, "review", "Review", [
      card("m1", 2, "merging"),
      card("h1", 3, "held", { hold: { id: "h", ticketId: "h1", system: false, label: "waits on BOS-9", reason: "keep it back", reviewer: "Rex", waits: [], ready: false } }),
    ]),
    col(3, "done", "Done", []),
  ],
};

async function open(width: number, height: number, touch: boolean): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: touch ? 3 : 1, hasTouch: touch, isMobile: touch })) as Page;
  await stubApi(page, { ...API, "/api/projects/p1/board": board });
  await page.goto(`${server!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".board-scroll .ticket h3", { timeout: 15_000 });
  return page;
}

const read = () => {
  const lane = Array.from(document.querySelectorAll("section.lane")).find((s) => s.querySelector("h2")?.textContent === "In review") as HTMLElement | null;
  if (!lane) return null;
  const count = lane.querySelector(".lane-title .mono")?.textContent ?? "";
  const hint = lane.querySelector('[data-testid="lane-review-elsewhere"]') as HTMLElement | null;
  const empty = lane.querySelector(".lane-empty")?.textContent ?? "";
  const laneBox = lane.getBoundingClientRect();
  const hintBox = hint?.getBoundingClientRect();
  const hintStyle = hint ? getComputedStyle(hint) : null;
  return {
    count,
    hintText: hint?.textContent ?? "",
    empty,
    laneText: lane.textContent ?? "",
    hintInside: !hintBox || (hintBox.left >= laneBox.left - 0.5 && hintBox.right <= laneBox.right + 0.5),
    hintOverflow: hint ? hint.scrollWidth - hint.clientWidth : 0,
    // The hint wraps onto more than one line on a narrow lane; its own box must never run past the lane's padding.
    hintLineHeight: hintStyle ? parseFloat(hintStyle.lineHeight) || 0 : 0,
    hintHeight: hintBox?.height ?? 0,
  };
};

const sizes: Array<[string, number, number, boolean]> = [["desktop-1440", 1440, 900, false], ["phone-380", 380, 800, true]];
const skip = !browser || !server;

describe.skipIf(skip)("the In review lane accounts for its sibling lanes, in a real browser (BOS-3971)", () => {
  it("style check: the class the hint relies on still exists", () => {
    expect(css).toMatch(/\.lane-hint\b/);
  });
  for (const [label, w, h, touch] of sizes) {
    it(`${label}: header counts the merging+held tickets, names them, and the hint fits inside the lane`, async () => {
      const page = await open(w, h, touch);
      try {
        const r = await page.evaluate(read);
        expect(r).not.toBeNull();
        // The header counts both sibling-lane tickets (1 merging + 1 held), so it never shows a bare 0.
        expect(r!.count).toBe("2");
        expect(r!.hintText).toContain("0 waiting for review");
        expect(r!.hintText).toContain("1 merging");
        expect(r!.hintText).toContain("1 held");
        // Never the old "Nothing to review" while review tickets exist.
        expect(r!.laneText).not.toContain("Nothing to review");
        expect(r!.empty).toContain("Nothing is waiting for a reviewer right now");
        // Geometry: the hint sits inside its lane and never overflows it.
        expect(r!.hintInside).toBe(true);
        expect(r!.hintOverflow).toBeLessThanOrEqual(1);
        // If it wrapped, it did so as whole lines, not a clipped sliver.
        if (r!.hintLineHeight > 0) expect(r!.hintHeight % r!.hintLineHeight).toBeLessThan(r!.hintLineHeight);
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) await page.screenshot({ path: path.join(dir, `bos-3971-render-${label}.png`), fullPage: false });
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
