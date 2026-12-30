// BOS-3742: the Review lanes show the ticket stage words "In review", "Being checked", "Approved, merging",
// "Passed, held" and "Waiting for you" (unified by BOS-3711). Each lane now carries the owner terms list's plain
// meaning of its word in its header, so the word is explained where the owner first meets it.
//
// This is the real-browser geometry check (BOS-2511, DR-075): it drives the real app (real components + styles.css,
// served by Vite) in headless Chromium at the owner's recorded widths, with a seeded board holding one review ticket
// per stage. It asserts the plain meaning is on screen in the lane that shows the word, and that the hint fits inside
// the lane without overflowing or overlapping the title or the first card — not that a class exists.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ownerTerm } from "@boss-man/shared";
import { contentEdgeProblems } from "./content-edge";
import { launch, openApp, startVite } from "./real-page";

const meaning = (id: string) => ownerTerm(id)!.meaning;

// Read styles.css so a renamed/removed rule the hint relies on fails here, not on the phone.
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
const col = (i: number, state: string, name: string, tickets: unknown[]) => ({ id: `col${i}`, name, systemState: state, wipLimit: null, tickets });
const held = { hold: { id: "h", ticketId: "h1", system: false, label: "waits on BOS-9", reason: "keep it back", reviewer: "Rex", waits: [], ready: false } };
// BOS-4621: the Board card and its tag tooltip carry the same deferred reason and the host's own words.
const deferredHost = "Failed to connect to github.com port 443 after 75001 ms: Couldn't connect to server";

// One review ticket per stage, so every Review lane renders with its word and its meaning.
const board = (extra: Record<string, unknown> = {}) => ({
  project: { id: "p1", companyId: "c1", name: "Development", repoUrl: "https://example.com/acme/app.git", defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null },
  workingAgents: 0,
  withoutTicket: [],
  columns: [
    col(0, "review", "Review", [
      reviewTicket("r1", 1, "awaiting_review"),
      reviewTicket("m1", 2, "merging"),
      reviewTicket("h1", 3, "held", held),
      reviewTicket("c1", 4, "checking"),
      reviewTicket("c2", 6, "checking", { checkHoldAt: now(), checkDeferred: { why: "push", fixes: [], hostWords: deferredHost } }),
      reviewTicket("y1", 5, "awaiting_review", { waitingOnOwner: true, assignedToOwner: true }),
    ]),
    col(1, "done", "Done", []),
  ],
  ...extra,
});

type Measured = {
  lanes: Array<{ name: string; hintText: string; meaningText: string; hintInside: boolean; hintOverflow: number; overlaps: boolean; cardOverlaps: boolean; clipped: boolean }>;
};

const measureDeferredNote = () => {
  const notes = Array.from(document.querySelectorAll("[data-testid=board-being-checked-note]")) as HTMLElement[];
  const note = notes.find((n) => (n.textContent ?? "").includes("Failed to connect")) ?? null;
  if (!note) return null;
  const cardEl = note.closest(".ticket") as HTMLElement | null;
  if (!cardEl) return null;
  const card = cardEl.getBoundingClientRect();
  const box = note.getBoundingClientRect();
  const tag = Array.from(cardEl.querySelectorAll(".tag")).find((t) => (t.textContent ?? "").includes("Held · GitHub CI")) as HTMLElement | undefined;
  return {
    text: note.textContent ?? "",
    inside: box.left >= card.left - 0.5 && box.right <= card.right + 0.5 && box.bottom <= card.bottom + 0.5,
    overflow: note.scrollWidth - note.clientWidth,
    tagTitle: tag?.title ?? "",
  };
};

// The hint carrying a lane's stage word meaning: the one that holds that meaning's text (the lane also has other
// hints, like the sibling count, so pick by content rather than by position).
const measure = (want: string): Measured => {
  const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  const lanes = Array.from(document.querySelectorAll("section.lane")) as HTMLElement[];
  return {
    lanes: lanes.map((lane) => {
      const name = lane.querySelector("h2")?.textContent ?? "";
      const hints = Array.from(lane.querySelectorAll(".lane-hint")) as HTMLElement[];
      const hint = hints.find((h) => (h.textContent ?? "").includes(want)) ?? null;
      const title = lane.querySelector(".lane-title") as HTMLElement | null;
      const firstCard = lane.querySelector(".ticket") as HTMLElement | null;
      const laneBox = lane.getBoundingClientRect();
      const hintBox = hint?.getBoundingClientRect();
      const hintStyle = hint ? getComputedStyle(hint) : null;
      const linePx = hintStyle ? parseFloat(hintStyle.lineHeight) || (parseFloat(hintStyle.fontSize) || 12) * 1.3 : 0;
      return {
        name,
        hintText: lane.textContent ?? "",
        meaningText: hint?.textContent ?? "",
        hintInside: !hintBox || (hintBox.left >= laneBox.left - 0.5 && hintBox.right <= laneBox.right + 0.5),
        hintOverflow: hint ? hint.scrollWidth - hint.clientWidth : 0,
        overlaps: !!hintBox && !!title && intersects(hintBox, title.getBoundingClientRect()),
        cardOverlaps: !!hintBox && !!firstCard && intersects(hintBox, firstCard.getBoundingClientRect()),
        clipped: !!hintBox && hintBox.height > 0 && linePx > 0 && hintBox.height < linePx - 0.5,
      };
    }),
  };
};

// The owner's recorded screens (devices tool): Brave 1667px touch and Safari 1550px mouse, plus a 390 px phone.
const sizes: Array<[string, number, number, boolean]> = [
  ["brave-1667", 1667, 724, true],
  ["safari-1550", 1550, 1611, false],
  ["phone-390", 390, 800, true],
];
const skip = !browser || !server;

describe.skipIf(skip)("Review lanes explain their stage words, in a real browser (BOS-3742)", () => {
  it("style check: the class the hints rely on still exists", () => {
    expect(css).toMatch(/\.lane-hint\b/);
  });

  for (const [label, w, h, touch] of sizes) {
    it(`${label}: each Review lane shows its word's plain meaning, and the hint fits without overflow or overlap`, async () => {
      const page = await openApp(browser!, server!, { width: w, height: h, hasTouch: touch, pixelRatio: touch ? 3 : 1, api: { "/api/projects/p1/board": board(), "/api/companies/c1/projects": [board().project] } });
      try {
        // Each lane shows its word's plain meaning from the owner terms list, in the hint that carries it.
        for (const [name, id] of [
          ["In review", "in-review"],
          ["Approved, merging", "approved-merging"],
          ["Passed, held", "passed-held"],
          ["Being checked", "being-checked"],
          ["Your review", "waiting-for-you"],
        ] as const) {
          const want = meaning(id);
          const r = (await page.evaluate(measure, want)) as Measured;
          const l = r.lanes.find((x) => x.name === name);
          expect(l, `${name} lane is on screen`).toBeTruthy();
          expect(l!.meaningText, `${name} explains ${id}`).toContain(want);
          expect(l!.hintInside).toBe(true);
          expect(l!.hintOverflow).toBeLessThanOrEqual(1);
          expect(l!.overlaps).toBe(false);
          expect(l!.cardOverlaps).toBe(false);
          expect(l!.clipped).toBe(false);
        }
        // BOS-4621: the Board card note and its tag tooltip carry the host's realistic long reason, inside the card.
        const note = (await page.evaluate(measureDeferredNote)) as ReturnType<typeof measureDeferredNote>;
        expect(note).toBeTruthy();
        expect(note!.text).toContain(`Quick check passed, held for GitHub CI: GitHub refused Boss Man's push or could not be reached (${deferredHost}). Boss Man tries it again by itself.`);
        expect(note!.tagTitle).toContain(`GitHub refused Boss Man's push or could not be reached (${deferredHost})`);
        expect(note!.inside).toBe(true);
        expect(note!.overflow).toBeLessThanOrEqual(1);
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: '.ticket[data-ticket-id="c2"]' })).toEqual([]);

        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) {
          const { mkdirSync } = await import("node:fs");
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: path.join(dir, `bos-3742-render-${label}.png`), fullPage: false });
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
