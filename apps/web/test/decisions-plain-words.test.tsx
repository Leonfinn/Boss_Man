// @vitest-environment jsdom
// BOS-3645 (plain-words sweep E2, E3, F6): an update card and an overridden card say things in words, with no script path,
// rule code or "Deployer copy:" label. (The source scan for "scripts/" and ticket numbers is decisions-plain-words-source.test.ts.)
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";

afterEach(cleanup);

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const decision = (over: Partial<Decision> = {}): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "question",
  question: "Q?",
  options: ["Done"],
  recommendedOption: "Done",
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "App Co",
  agentName: "CEO",
  blocks: [],
  score: 1,
  parts: { blocking: 0, urgency: 0, age: 0, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  ...over,
} as Decision);

describe("cards read in words (BOS-3645)", () => {
  it("a by-hand update card says whether you copy the deploy script by hand, not 'Deployer copy:'", () => {
    const update = (needsDeployerCopy: boolean) => ({
      from: "a".repeat(40),
      to: "b".repeat(40),
      total: 1,
      files: 1,
      changes: [{ ticketId: "t1", ref: "APP-1", title: "Change one" }],
      more: 0,
      otherCommits: [],
      handEffect: "deployer" as const,
      needsDeployerCopy,
      needsRunnerUpdate: false,
      risks: [],
    });
    const card = (id: string, needsDeployerCopy: boolean) =>
      decision({ id, kind: "approval", question: "Main has moved to bbbbbbbb.", options: ["Approve", "Not now"], recommendedOption: "Approve", context: { type: "self_deploy", update: update(needsDeployerCopy), handSteps: ["First step"] } as never });
    const { container } = render(<Decisions decisions={[card("d1", true), card("d2", false)]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    expect(container.textContent).not.toContain("Deployer copy:");
    expect(screen.getAllByText("You copy the deploy script into place by hand: yes.")).toHaveLength(1);
    expect(screen.getAllByText("You copy the deploy script into place by hand: no.")).toHaveLength(1);
    // The sentence about what changes names no script file; the card's numbered steps are where a file name belongs.
    expect(screen.getAllByText("This changes the script that runs deploys on your server; Boss Man's own server doesn't change.").length).toBeGreaterThan(0);
    expect(container.textContent).not.toContain("host-deployer.sh");
  });

  it("an overridden card lists each flagged step and its problem with no rule code", () => {
    const d = decision({
      context: {
        type: "question",
        steps: ["Run it.", "Then this."],
        lint: {
          warn: [],
          override: {
            reason: "Fine for this host.",
            findings: [],
            entries: [
              { reason: "Fine for this host.", findings: [{ step: 2, rule: "R19", problem: "names a file the owner cannot find" }, { step: 3, rule: "R6", problem: "has no way back" }] },
            ],
          },
        },
      } as never,
    });
    const { container } = render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    const note = container.querySelector("[data-lint-override]")!.textContent!;
    expect(note).toContain("Boss Man flagged step 2: names a file the owner cannot find; step 3: has no way back. The CEO says: Fine for this host.");
    expect(note).not.toMatch(/\(R\d+\)|R19|R6/);
  });
});
