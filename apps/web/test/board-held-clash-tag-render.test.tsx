// BOS-4470: a ticket held before review names the ticket and the file it clashes with on its Board card. The server sends the
// file's full path; the tag shows the file's own name (the part that says which file) and keeps the path in its tooltip.
// The real app with its real styles.css, served by Vite and measured in Playwright's Chromium (launched by real-page.ts): on the
// narrowest card the whole tag must be readable, so it wraps and is never cut off.
import { afterAll, describe, expect, it } from "vitest";
import { heldTitle, heldWords } from "../src/pages/Board";
import { contentEdgeProblems } from "./content-edge";
import { launch, openApp, startVite } from "./real-page";

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

// A long path with a long file name: the name alone is wider than a narrow card's first line.
const LONG = "clashes with BOS-4465 in apps/web/test/merge-queue-held-before-review-render.test.tsx";
const OLD = "waits on BOS-12 (same files)";

const now = () => new Date().toISOString();
const ticket = (id: string, n: number, heldBeforeReview: string) => ({
  id, title: `Held ticket ${n}`, number: n, systemState: "review", outcome: null, assigneeAgentId: "a1", assignedToOwner: false, dueDate: null,
  blockedBy: [], branch: "bossman/x", risk: "low", size: 2, planFirst: false, plan: null, planApprovedAt: null, featureId: null, body: null,
  lastActivityAt: now(), stateChangedAt: now(), waitingOnOwner: false, reviewStage: "held_before_review", hold: null, heldBeforeReview,
});
const project = { id: "p1", companyId: "c1", name: "Development", repoUrl: "https://example.com/acme/app.git", defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null };
const board = () => ({
  project, workingAgents: 0, withoutTicket: [],
  columns: [
    { id: "col0", name: "Review", systemState: "review", wipLimit: null, tickets: [ticket("h1", 1, LONG), ticket("h2", 2, OLD), ticket("h3", 3, "merge main"), ticket("h4", 4, "hand in again")] },
    { id: "col1", name: "Done", systemState: "done", wipLimit: null, tickets: [] },
  ],
});

const measure = () =>
  (Array.from(document.querySelectorAll(".ticket .tag.amber")) as HTMLElement[])
    .filter((e) => (e.textContent ?? "").startsWith("Held ·"))
    .map((e) => {
      const card = e.closest(".ticket")!.getBoundingClientRect();
      const box = e.getBoundingClientRect();
      return { text: (e.textContent ?? "").trim(), title: e.title, cutX: e.scrollWidth - e.clientWidth, cutY: e.scrollHeight - e.clientHeight, inside: box.left >= card.left && box.right <= card.right && box.bottom <= card.bottom, height: box.height };
    });

describe("the words of a held ticket's tag (BOS-4470, BOS-4542)", () => {
  it("shows the file's name without its folders, and leaves a line with no file as it is", () => {
    expect(heldWords("clashes with BOS-12 in apps/server/src/app.ts")).toBe("clashes with BOS-12 in app.ts");
    expect(heldWords("clashes with BOS-12 in README.md")).toBe("clashes with BOS-12 in README.md");
    expect(heldWords(OLD)).toBe(OLD);
    expect(heldWords("merge main")).toBe("merge main");
    expect(heldWords("hand in again")).toBe("hand in again");
    expect(heldWords("hand in the new head")).toBe("hand in the new head");
  });
  it("the tooltip has the full path, and says a merge was tried only when one was", () => {
    expect(heldTitle("clashes with BOS-12 in apps/server/src/app.ts")).toContain("tried the merge, and this branch clashes with BOS-12 in apps/server/src/app.ts");
    expect(heldTitle(OLD)).not.toContain("tried the merge");
  });
  it("the marked Review states get their own tooltip: what the developer was asked to do, not another ticket's merge", () => {
    expect(heldTitle("merge main")).toBe("Finished, but it needs main merged: its developer has been asked to do it, and its reviews open after that.");
    expect(heldTitle("hand in again")).toContain("hand it in again");
    expect(heldTitle("hand in the new head")).toContain("hand it in again");
    for (const line of ["merge main", "hand in again", "hand in the new head"]) expect(heldTitle(line)).not.toContain("this ticket");
  });
});

describe.skipIf(!browser || !server)("the held tag on a Board card, in a real browser (BOS-4470)", () => {
  // The owner's recorded screens, and the narrowest phone the Board supports.
  for (const [label, width, height, touch] of [["1667 touch", 1667, 724, true], ["1550", 1550, 1611, false], ["390 phone", 390, 800, true], ["320 phone", 320, 700, true]] as const) {
    it(`${label}: the ticket and the file name are fully readable, inside the card`, async () => {
      const page = await openApp(browser!, server!, { width, height, hasTouch: touch, pixelRatio: touch ? 3 : 1, api: { "/api/projects/p1/board": board(), "/api/companies/c1/projects": [project] } });
      try {
        const tags = (await page.evaluate(measure)) as ReturnType<typeof measure>;
        expect(tags.map((t) => t.text).sort()).toEqual(["Held · clashes with BOS-4465 in merge-queue-held-before-review-render.test.tsx", "Held · hand in again", "Held · merge main", `Held · ${OLD}`]);
        for (const t of tags) {
          expect(t.cutX, t.text).toBeLessThanOrEqual(1);
          expect(t.cutY, t.text).toBeLessThanOrEqual(1);
          expect(t.inside, t.text).toBe(true);
          expect(t.height).toBeGreaterThan(0);
        }
        expect(tags.find((t) => t.text.includes("clashes"))!.title).toContain("apps/web/test/merge-queue-held-before-review-render.test.tsx");
        expect(tags.find((t) => t.text === "Held · merge main")!.title).toContain("its developer has been asked to do it");
        expect(tags.find((t) => t.text === "Held · hand in again")!.title).toContain("hand it in again");
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".ticket" })).toEqual([]);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
