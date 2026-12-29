// @vitest-environment jsdom
// BOS-3742: the ticket stage words the Review lanes show ("In review", "Being checked", "Approved, merging",
// "Passed, held", "Waiting for you") each come with their plain meaning from the owner terms list, so none stands
// unexplained where the owner first meets it.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OWNER_TERMS, REVIEW_STAGE_WORDS, ownerTerm, reviewStageWords } from "@boss-man/shared";
import type { Company } from "../src/api";
import { Board } from "../src/pages/Board";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const card = (over: Record<string, unknown>) => ({ systemState: "review", outcome: null, assigneeAgentId: null, assignedToOwner: false, dueDate: null, blockedBy: [], branch: null, risk: null, planFirst: false, plan: null, planApprovedAt: null, reviewsOpen: 0, ...over });

const lane = (over: Record<string, unknown>) => ({ id: "c3", name: "Review", systemState: "review", wipLimit: null, tickets: [], ...over });

function stub(columns: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/projects")) return json([{ id: "p1", companyId: "c1", name: "App", repoUrl: "https://example.com/acme/app.git" }]);
      if (url.endsWith("/board")) return json({ project: { id: "p1", companyId: "c1", name: "App" }, columns });
      if (url.endsWith("/features")) return json({ settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] });
      return json([]);
    }),
  );
}

const meaning = (id: string) => ownerTerm(id)!.meaning;

describe("Review lane stage words (BOS-3742)", () => {
  it("every new stage word has a plain meaning at least 20 characters long, and its pattern finds it", () => {
    for (const id of ["in-review", "being-checked", "approved-merging", "passed-held", "waiting-for-you"]) {
      const t = OWNER_TERMS.find((x) => x.id === id)!;
      expect(t.meaning.length, id).toBeGreaterThanOrEqual(20);
      expect(t.pattern.test(t.term), id).toBe(true);
    }
    // The map the screens read matches the list, and the stage keys resolve to it.
    expect(REVIEW_STAGE_WORDS.inReview).toBe(meaning("in-review"));
    expect(reviewStageWords("checking")).toBe(meaning("being-checked"));
    expect(reviewStageWords("merging")).toBe(meaning("approved-merging"));
    expect(reviewStageWords("held")).toBe(meaning("passed-held"));
    expect(reviewStageWords("waiting")).toBe(meaning("waiting-for-you"));
  });

  it("shows In review, Approved, merging, Passed, held and Being checked, each with its meaning in its lane", async () => {
    stub([
      lane({
        tickets: [
          card({ id: "t1", title: "Handed in", reviewStage: "awaiting_review" }),
          card({ id: "t2", title: "Checking", reviewStage: "checking" }),
          card({ id: "t3", title: "Merging", reviewStage: "merging" }),
          card({ id: "t4", title: "Held", reviewStage: "held", hold: { id: "h1", system: true, reason: "x", reviewer: null, releaseAt: null, ready: false, label: "waits on BOS-9", waits: [] } }),
          card({ id: "t5", title: "Mine", waitingOnOwner: true, ownerQuestion: "Ship it?", ownerQuestionId: "card-1" }),
        ],
      }),
    ]);
    render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);

    const reviewCol = await screen.findByRole("region", { name: "In review" });
    expect(reviewCol.textContent).toContain(meaning("in-review"));

    const merging = screen.getByRole("region", { name: "Approved, merging" });
    expect(merging.textContent).toContain(meaning("approved-merging"));

    const held = screen.getByRole("region", { name: "Passed, held" });
    expect(held.textContent).toContain(meaning("passed-held"));

    // "Being checked" first shows on the Board in its own lane, whose hint carries the owner terms meaning of the word
    // (and the ticket's wait line carries it too).
    const checking = screen.getByRole("region", { name: "Being checked" });
    expect(checking.textContent).toContain(meaning("being-checked"));
    expect(checking.textContent).toContain("Nobody is asked to review until it passes");

    const yourReview = screen.getByRole("region", { name: "Your review" });
    expect(within(yourReview).getByTestId("owner-asks-lane-stage-words").textContent).toBe(meaning("waiting-for-you"));
  });

  it("BOS-4423: a Being checked card says its GitHub run waits for budget, not that its quick check does", async () => {
    stub([lane({ tickets: [card({ id: "t2", title: "Checking", reviewStage: "checking", checkLine: "waiting for its check", githubBudgetWait: "waiting for GitHub budget, next slot at 14:05 UTC" })] })]);
    render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
    const checking = await screen.findByRole("region", { name: "Being checked" });
    expect(checking.textContent).toContain("GitHub's CI before review is waiting for GitHub budget, next slot at 14:05 UTC. It starts by itself, and reviewers are woken when it passes.");
    expect(checking.textContent).not.toContain("Quick check:");
  });

  it("BOS-4231: a held-for-CI ticket says its quick check passed and why CI is held, and the lane hint explains it", async () => {
    stub([
      lane({
        tickets: [
          card({ id: "t1", title: "Waits on a fix", reviewStage: "checking", checkDeferred: { why: "fix", fixes: ["BOS-4230"] } }),
          card({ id: "t2", title: "Push refused", reviewStage: "checking", checkDeferred: { why: "push", fixes: [] } }),
        ],
      }),
    ]);
    render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);

    const checking = await screen.findByRole("region", { name: "Being checked" });
    expect(checking.textContent).toContain("A task held for GitHub CI has passed its quick check");
    expect(checking.textContent).toContain("Held · waits on BOS-4230");
    expect(checking.textContent).toContain("Held · GitHub CI");
    expect(checking.textContent).toContain("Quick check passed, held for GitHub CI: it waits on BOS-4230");
    expect(checking.textContent).toContain("Quick check passed, held for GitHub CI: GitHub refused Boss Man's push or could not be reached");
    expect(checking.textContent).not.toContain("Quick check: waiting");
  });
});
