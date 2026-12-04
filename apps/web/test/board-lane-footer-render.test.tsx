import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// BOS-2509: BOS-2400 added "oldest 4 h" to the lane header and "in progress 4 h" to the card footer with no
// screenshot, and on the real board the lane name wrapped, "3 d" split across lines, and the footer text drew over the
// agent's picture. This mounts the real page in Chromium with a lane that has an oldest age and a card in each state
// that shows a time in state, and measures: no line break inside the age, the lane name on one line, the footer text
// clear of the picture. With BOSSMAN_SCRATCH set it saves the shots. Skipped where no browser or Vite is installed.

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const card = (id: string, state: string, n: number, hours: number, extra: Record<string, unknown> = {}) => ({
  id, title: `Ticket ${n} with a title long enough to wrap onto two lines in a card`, number: n, systemState: state, outcome: null,
  assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: "b", risk: "low", size: 2, planFirst: false, plan: null,
  planApprovedAt: null, featureId: null, body: null, lastActivityAt: hoursAgo(hours), stateChangedAt: hoursAgo(hours), waitingOnOwner: false,
  reviewStage: state === "review" ? "awaiting_review" : null, ...extra,
});
const col = (i: number, state: string, name: string, tickets: unknown[]) => ({ id: `col${i}`, name, systemState: state, wipLimit: null, tickets });
const board = {
  project: (API["/api/projects/p1/board"] as { project: unknown }).project,
  workingAgents: 0,
  withoutTicket: [],
  columns: [
    col(0, "ready", "Ready", [card("r1", "ready", 1, 3)]),
    col(1, "in_progress", "In progress", [card("i1", "in_progress", 2, 4), card("i2", "in_progress", 3, 30)]),
    col(2, "blocked", "Blocked", [card("b1", "blocked", 4, 1), card("b2", "blocked", 5, 80, { dueDate: "2026-12-01" })]),
    col(3, "review", "Review", [card("v1", "review", 6, 17)]),
    col(4, "done", "Done", [card("d1", "done", 7, 5)]),
  ],
};

async function open(width: number, height: number, touch: boolean, theBoard: unknown = board): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: touch ? 3 : 1, hasTouch: touch, isMobile: touch })) as Page;
  const api = { ...API, "/api/projects/p1/board": theBoard, "/api/companies": [{ ...(API["/api/companies"] as any[])[0], agents: [{ ...(API["/api/companies"] as any[])[0].agents[0], name: "Bungle - Web Developer" }] }] };
  await stubApi(page, api);
  await page.goto(`${server!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".board-scroll .ticket h3", { timeout: 15_000 });
  return page;
}

function measure(page: Page) {
  return page.evaluate(() => {
    const box = (e: Element) => e.getBoundingClientRect();
    const lines = (e: Element) => { const r = document.createRange(); r.selectNodeContents(e); return new Set(Array.from(r.getClientRects()).map((x) => Math.round(x.top))).size; };
    const heads = Array.from(document.querySelectorAll(".lane-head")).map((h) => {
      const h2 = h.querySelector("h2")!;
      const old = h.querySelector(".lane-oldest");
      return { name: h2.textContent, nameLines: lines(h2), old: old?.textContent ?? null, oldLines: old ? lines(old) : 0, oldBelowTitle: old ? box(old).top >= box(h.querySelector(".lane-title")!).bottom - 1 : true };
    });
    const rows = Array.from(document.querySelectorAll(".ticket .row")).map((r) => {
      const av = r.querySelector(".avatar");
      const end = r.querySelector(".end");
      const texts = Array.from(r.querySelectorAll(".end .mono"));
      const overlap = av ? texts.some((t) => { const a = box(av), b = box(t); return b.left < a.right && b.right > a.left && b.top < a.bottom && b.bottom > a.top; }) : false;
      const marks = texts.filter((t) => /\d+\s?[hd]\b/.test(t.textContent ?? "")).length;
      return { avatarW: av ? box(av).width : 0, overlap, endRight: end ? box(end).right <= box(r).right + 0.5 : true, marks, split: texts.some((t) => lines(t) > 1) };
    });
    return { heads, rows };
  });
}

// Render test (BOS-2511): the page is served by Vite with the real src/styles.css, so the geometry below is measured on that stylesheet.
const stylesCss = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const skip = !browser || !server;
const sizes: Array<[string, number, number, boolean]> = [["desktop-1440", 1440, 900, false], ["brave-1667-touch", 1667, 724, true], ["phone-380", 380, 800, true]];

describe.skipIf(skip)("board lane header and card footer (BOS-2509, real page)", () => {
  it("the stylesheet the page loads lets the card foot row wrap", () => {
    expect(stylesCss).toMatch(/\.ticket \.row \{[^}]*flex-wrap: wrap/);
  });

  for (const [label, w, h, touch] of sizes) {
    it(`${label}: lane name on one line, age unbroken under the title, footer clear of the picture, age shown once`, async () => {
      const page = await open(w, h, touch);
      try {
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) {
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: path.join(dir, `bos-2509-${process.env.BOS_2509_TAG ?? "after"}-${label}.png`), fullPage: false });
        }
        const m: { heads: Array<{ name: string | null; nameLines: number; old: string | null; oldLines: number; oldBelowTitle: boolean }>; rows: Array<{ avatarW: number; overlap: boolean; endRight: boolean; marks: number; split: boolean }> } = await measure(page);
        const withAge = m.heads.filter((x) => x.old);
        expect(withAge.length).toBeGreaterThanOrEqual(3);
        for (const x of m.heads) expect(x.nameLines, `${x.name} stays on one line`).toBe(1);
        for (const x of withAge) {
          expect(x.oldLines, `${x.old} is on one line`).toBe(1);
          expect(x.oldBelowTitle, `${x.old} sits under the title`).toBe(true);
        }
        for (const r of m.rows) {
          expect(r.avatarW).toBeGreaterThanOrEqual(27);
          expect(r.overlap, "footer text does not cover the picture").toBe(false);
          expect(r.endRight).toBe(true);
          expect(r.split).toBe(false);
          expect(r.marks, "the age shows once").toBeLessThanOrEqual(1);
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  // BOS-3432: the age says what it counts as visible text (touch screens have no hover), a card under an hour old reads
  // "under an hour", and the review lane uses the ticket page's word; an owner-renamed lane keeps its own name.
  for (const [label, w, h, touch] of sizes) {
    it(`${label}: card age is visible text with its state, "under an hour", lane named "In review", nothing overflows`, async () => {
      const young = { ...board, columns: board.columns.map((c) => (c.systemState === "review" ? { ...c, tickets: [card("v2", "review", 8, 0.2), ...c.tickets] } : c)) };
      const page = await open(w, h, touch, young);
      try {
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) {
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: path.join(dir, `bos-3432-${process.env.BOS_3432_TAG ?? "after"}-${label}.png`), fullPage: false });
        }
        const r = await page.evaluate(() => {
          const lane = Array.from(document.querySelectorAll(".lane-head")).find((x) => /review/i.test(x.querySelector("h2")?.textContent ?? ""))!;
          const ages = Array.from(document.querySelectorAll(".ticket .state-age")).map((e) => ({ text: e.textContent ?? "", fits: e.getBoundingClientRect().right <= (e.closest(".ticket") as Element).getBoundingClientRect().right + 0.5, wide: e.scrollWidth <= e.clientWidth + 1 }));
          return { name: lane.querySelector("h2")!.textContent, oldest: lane.querySelector(".lane-oldest")?.textContent ?? "", ages };
        });
        expect(r.name).toBe("In review");
        expect(r.oldest).toBe("oldest 17 h");
        const texts = r.ages.map((a: { text: string }) => a.text);
        expect(texts).toContain("under an hour in review");
        expect(texts).toContain("17 h in review");
        expect(texts).toContain("4 h in progress");
        expect(texts).toContain("3 d blocked");
        for (const a of r.ages) { expect(a.fits, `${a.text} stays inside its card`).toBe(true); expect(a.wide, `${a.text} is not cut off`).toBe(true); }
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  // BOS-3543: at 724 px "under an hour in progress" ran past the card border and a blocked card's arrow sat outside it.
  // Every lane gets cards with the longest age phrase; no foot text or control may end past the card's inner padding edge.
  const allLanes = {
    ...board,
    columns: [
      col(0, "backlog", "Backlog", [card("k1", "backlog", 11, 0.1, { title: "Backlog ticket with a long title that needs the arrow ".repeat(3) })]),
      col(1, "ready", "Ready", [card("k2", "ready", 12, 0.1, { dueDate: "2026-12-01" })]),
      col(2, "in_progress", "In progress", [card("k3", "in_progress", 13, 0.1, { title: "In progress ticket with a long title that needs the arrow ".repeat(3) }), card("k4", "in_progress", 14, 24 * 99)]),
      col(3, "blocked", "Blocked", [card("k5", "blocked", 15, 0.1, { title: "Blocked ticket with a long title that needs the arrow ".repeat(3) }), card("k6", "blocked", 16, 24 * 99, { dueDate: "2026-12-01" })]),
      col(4, "watching", "Watching", [card("k7", "watching", 17, 0.1)]),
      col(5, "review", "Review", [card("k8", "review", 18, 0.1, { title: "Review ticket with a long title that needs the arrow ".repeat(3) })]),
      col(6, "done", "Done", [card("k9", "done", 19, 0.1)]),
    ],
  };
  const widths: Array<[string, number, number, boolean]> = [["brave-1667-touch", 1667, 724, true], ["foldable-724", 724, 900, true], ["phone-390", 390, 800, true], ["desktop-1440", 1440, 900, false]];
  for (const [label, w, h, touch] of widths) {
    it(`${label}: every lane's card foot (longest age phrase, arrow) stays inside the card's padding; lane "oldest" inside its lane`, async () => {
      const page = await open(w, h, touch, allLanes);
      try {
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) {
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: path.join(dir, `bos-3543-${process.env.BOS_3543_TAG ?? "after"}-${label}.png`), fullPage: false });
        }
        const r = await page.evaluate(() => {
          const out: string[] = [];
          let feet = 0, arrows = 0, ages = 0;
          for (const t of Array.from(document.querySelectorAll(".ticket"))) {
            const tb = t.getBoundingClientRect();
            const pad = parseFloat(getComputedStyle(t).paddingRight);
            const inner = tb.right - pad - parseFloat(getComputedStyle(t).borderRightWidth);
            for (const e of Array.from(t.querySelectorAll(".row, .row *"))) {
              const b = e.getBoundingClientRect();
              if (!b.width) continue;
              feet++;
              if (e.matches(".state-age")) ages++;
              if (e.matches(".expand")) arrows++;
              if (b.right > inner + 0.5) out.push(`${e.className || e.tagName} "${(e.textContent ?? "").slice(0, 30)}" right ${Math.round(b.right)} > ${Math.round(inner)}`);
              const range = document.createRange(); range.selectNodeContents(e);
              if (e.children.length === 0 && range.getBoundingClientRect().right > inner + 0.5) out.push(`text of ${e.className} runs past ${Math.round(inner)}`);
            }
          }
          for (const h of Array.from(document.querySelectorAll(".lane-head"))) {
            const o = h.querySelector(".lane-oldest");
            const lane = h.closest(".lane") ?? h.parentElement!;
            if (o && o.getBoundingClientRect().right > lane.getBoundingClientRect().right + 0.5) out.push(`oldest "${o.textContent}" past its lane`);
          }
          return { out, feet, arrows, ages };
        });
        expect(r.ages, "in progress, blocked and review cards show an age").toBeGreaterThanOrEqual(5);
        expect(r.arrows, "cards with long titles show the arrow").toBeGreaterThanOrEqual(1);
        expect(r.out).toEqual([]);
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  it("a lane the owner renamed keeps its own name, and a lane with only a young card says 'oldest under an hour'", async () => {
    const renamed = { ...board, columns: board.columns.map((c) => (c.systemState === "review" ? { ...c, name: "Needs eyes", tickets: [card("v3", "review", 9, 0.1)] } : c)) };
    const page = await open(1667, 724, true, renamed);
    try {
      const names = await page.evaluate(() => Array.from(document.querySelectorAll(".lane-head")).map((x) => ({ n: x.querySelector("h2")?.textContent ?? "", o: x.querySelector(".lane-oldest")?.textContent ?? "" })));
      expect(names.find((x: { n: string; o: string }) => x.n === "Needs eyes")?.o).toBe("oldest under an hour");
      expect(names.some((x: { n: string; o: string }) => x.n === "In review")).toBe(false);
    } finally {
      await page.close();
    }
  }, 60_000);
});
