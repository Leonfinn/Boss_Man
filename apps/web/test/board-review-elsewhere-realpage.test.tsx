// BOS-3971: on the real page, at desktop and phone width, the plain "In review" lane never reads "0 / Nothing to
// review" while tickets in review sit in the lanes to its right (Approved merging, Passed held, Being checked). Its
// header counts them and names where they are. The owner's phone shows only the base lane, beside a Blocked header that
// names a ticket "in review", so this is the exact contradiction the ticket reports.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const now = () => new Date().toISOString();
const card = (id: string, n: number, stage: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Review ticket ${n} with a title long enough to wrap`, number: n, systemState: "review", outcome: null,
  assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: "bossman/x", risk: "low", size: 1,
  planFirst: false, plan: null, planApprovedAt: null, featureId: null, body: null, lastActivityAt: now(), stateChangedAt: now(),
  waitingOnOwner: false, reviewStage: stage, ...extra,
});
const col = (i: number, state: string, name: string, tickets: unknown[]) => ({ id: `col${i}`, name, systemState: state, wipLimit: null, tickets });
// No ticket is waiting for a reviewer: they are all in the sibling lanes, as in the owner's screenshot.
const board = {
  project: (API["/api/projects/p1/board"] as { project: unknown }).project,
  workingAgents: 0,
  withoutTicket: [],
  columns: [
    col(0, "blocked", "Blocked", [card("b1", 1, "awaiting_review", { blockedBy: [] })]),
    col(1, "review", "Review", [card("m1", 2, "merging"), card("h1", 3, "held", { hold: { id: "h", ticketId: "h1", system: false, label: "waits on BOS-9", reason: "keep it back", reviewer: "Rex", waits: [], ready: false } }), card("c1", 4, "checking")]),
  ],
};

async function open(width: number, height: number, touch: boolean): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: touch ? 3 : 1, hasTouch: touch, isMobile: touch })) as Page;
  await stubApi(page, { ...API, "/api/projects/p1/board": board });
  await page.goto(`${server!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".board-scroll .ticket h3", { timeout: 15_000 });
  return page;
}

const sizes: Array<[string, number, number, boolean]> = [["desktop-1440", 1440, 900, false], ["phone-380", 380, 800, true]];
const skip = !browser || !server;

describe.skipIf(skip)("the In review lane accounts for its sibling lanes (BOS-3971, real page)", () => {
  for (const [label, w, h, touch] of sizes) {
    it(`${label}: In review names the merging/held/being-checked tickets and never reads "Nothing to review"`, async () => {
      const page = await open(w, h, touch);
      try {
        // Bring the plain In review lane into view sideways (it is past Blocked and Watching), so the shot shows it.
        await page.evaluate(() => {
          const lane = Array.from(document.querySelectorAll("section.lane")).find((s) => s.querySelector("h2")?.textContent === "In review");
          const scroller = document.querySelector(".board-scroll") as HTMLElement | null;
          const box = lane?.getBoundingClientRect();
          if (scroller && box) scroller.scrollLeft = scroller.scrollLeft + box.left - 12;
        });
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) {
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: path.join(dir, `bos-3971-${label}.png`), fullPage: false });
        }
        const r = await page.evaluate(() => {
          const lane = Array.from(document.querySelectorAll("section.lane")).find((s) => s.querySelector("h2")?.textContent === "In review")!;
          return {
            count: lane.querySelector(".lane-title .mono")?.textContent ?? "",
            elsewhere: lane.querySelector('[data-testid="lane-review-elsewhere"]')?.textContent ?? "",
            empty: lane.querySelector(".lane-empty")?.textContent ?? "",
            text: lane.textContent ?? "",
          };
        });
        expect(r.count).toBe("3");
        expect(r.elsewhere).toContain("0 waiting for review");
        expect(r.elsewhere).toContain("1 merging");
        expect(r.elsewhere).toContain("1 held");
        expect(r.elsewhere).toContain("1 being checked");
        expect(r.empty).not.toContain("Nothing to review");
        expect(r.text).not.toContain("Nothing to review");
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
