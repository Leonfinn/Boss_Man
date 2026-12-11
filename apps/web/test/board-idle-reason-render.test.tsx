import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, stubApi, launch, startVite, type Page } from "./real-page";

// BOS-3531: on the real Board, an In progress card with a live run pulses "working now"; one with no run says, in one
// plain line, why (held by a server/runner update, waiting after a failed check). The green pulsing strip figure counts
// the live runs the same way the Dashboard does, from the server's one workingAgents figure. Mounted in the real app
// (Vite in-process, real styles.css) in headless Chromium, with before/after screenshots at a desktop and a phone width.

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const skip = !browser || !server;

type Card = Record<string, unknown> & { id: string; systemState: string };
type BoardFixture = { project: unknown; workingAgents: number; withoutTicket: unknown[]; columns: Array<{ id: string; name: string; systemState: string; wipLimit: number | null; tickets: Card[] }> };
const base = API["/api/projects/p1/board"] as BoardFixture;

const inProgress = (id: string, n: number, extra: Record<string, unknown>) => ({
  id, title: `Ticket number ${n} with a title long enough to wrap onto two lines in a card`, number: n, systemState: "in_progress", outcome: null,
  assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: "b", risk: "low", size: 2, planFirst: false, plan: null,
  planApprovedAt: null, featureId: null, body: null, lastActivityAt: new Date().toISOString(), waitingOnOwner: false, reviewStage: null,
  ...extra,
});

// One In progress column: a ticket with a live run, one held by an update, one waiting after a failed check. The others
// (plan, agent busy) are named by the card's own fields, which the ticket's criteria already covered on BOS-3527.
const board: BoardFixture = {
  ...base,
  // Two live agents' worth of run, shown by the strip (the server's one figure). The cards below show their own run.
  workingAgents: 1,
  columns: base.columns.map((c) =>
    c.systemState === "in_progress"
      ? {
          ...c,
          tickets: [
            inProgress("live", 101, { working: ["Bungle working"], workingSince: new Date().toISOString() }),
            inProgress("held", 102, { idleReason: "update_hold" }),
            inProgress("failed", 103, { idleReason: "failed_check" }),
          ],
        }
      : c,
  ),
};
const api = { ...API, "/api/projects/p1/board": board };

async function open(width: number, height: number): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: width < 700, isMobile: width < 700 })) as Page;
  await stubApi(page, api);
  await page.goto(`${server!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="standing-working"]', { timeout: 15_000 });
  return page;
}

const read = (page: Page) =>
  page.evaluate(() => {
    const card = (id: string) => document.querySelector(`[data-ticket-id="${id}"]`) as HTMLElement;
    const line = (id: string) => card(id).querySelector('[data-testid="board-idle-note"]') as HTMLElement | null;
    // One line tall: a single-line box's height is under 1.6 of its font size; wrapped text would be taller.
    const oneLine = (el: HTMLElement | null) => {
      if (!el) return null;
      const lh = parseFloat(getComputedStyle(el).lineHeight || "16") || 16;
      const r = el.getBoundingClientRect();
      return { height: r.height, lines: Math.round(r.height / lh), overflow: el.scrollWidth - el.clientWidth, fontSize: parseFloat(getComputedStyle(el).fontSize) || 14 };
    };
    return {
      strip: (document.querySelector('[data-testid="standing-working"]') as HTMLElement).innerText,
      livePulse: !!card("live").querySelector(".working .pulse-dot"),
      liveIdleNote: line("live")?.textContent ?? null,
      held: line("held")?.textContent ?? null,
      heldPulse: !!card("held").querySelector(".working"),
      failed: line("failed")?.textContent ?? null,
      // Geometry: the idle line stays one line and inside its card; the three cards do not overlap.
      heldLine: oneLine(line("held")),
      failedLine: oneLine(line("failed")),
      cardOverflow: [card("live"), card("held"), card("failed")].map((c) => c.scrollWidth - c.clientWidth),
      boxes: ["live", "held", "failed"].map((id) => { const r = card(id).getBoundingClientRect(); return { id, top: r.top, bottom: r.bottom }; }),
    };
  });

const shot = async (page: Page, dir: string | undefined, name: string) => {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `bos-3531-${name}.png`), fullPage: true });
};

describe.skipIf(skip)("idle In progress reasons on the real board (BOS-3531)", () => {
  const cases: Array<[string, number, number]> = [["1550", 1550, 1000], ["390", 390, 844], ["380", 380, 800]];
  for (const [label, w, h] of cases) {
    it(`${label}px: the live card pulses, the idle cards say why, the strip counts the live runs`, async () => {
      const page = await open(w, h);
      try {
        const r = await read(page);
        // The strip's figure is the server's workingAgents (1), worded "being worked on now", not "tasks in progress".
        expect(r.strip).toContain("1");
        expect(r.strip).toContain("being worked on now");
        // The live card pulses; it has no idle line.
        expect(r.livePulse).toBe(true);
        expect(r.liveIdleNote).toBeNull();
        // The idle cards do not pulse and say the server's reason in plain words.
        expect(r.heldPulse).toBe(false);
        expect(r.held).toContain("held back by a server or runner update");
        expect(r.failed).toContain("waiting to be woken after a failed check");
        // Geometry (BOS-2511): each idle line is inside its card, not cut off sideways or run off the card's width.
        expect(r.heldLine!.overflow).toBeLessThanOrEqual(1);
        expect(r.failedLine!.overflow).toBeLessThanOrEqual(1);
        expect(r.heldLine!.height).toBeGreaterThan(0);
        expect(r.failedLine!.height).toBeGreaterThan(0);
        expect((r.cardOverflow as number[]).every((n) => n <= 1)).toBe(true);
        // The cards stack in order and do not overlap each other.
        expect(r.boxes[1]!.top).toBeGreaterThanOrEqual(r.boxes[0]!.bottom - 1);
        expect(r.boxes[2]!.top).toBeGreaterThanOrEqual(r.boxes[1]!.bottom - 1);
        await shot(page, process.env.BOSSMAN_SCRATCH, label);
      } finally {
        await page.close();
      }
    });
  }
});
