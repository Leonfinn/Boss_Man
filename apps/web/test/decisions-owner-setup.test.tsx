// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClosedNoticeCard, Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";

// BOS-4592: a go-live "Ready to use" card is raised with its "Why:" and "If you skip it:" lines in the question's
// second paragraph (raiseOwnerSetup), but the owner_setup branch drew only the first paragraph. The owner saw the
// heading and the steps, never the two lines the ticket author wrote for it.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

const setupCard = (question: string, steps: string[]): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "question",
  question,
  options: ["Done", "It partly worked"],
  recommendedOption: "Done",
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "App Co",
  agentName: "Engineer",
  blocks: [],
  score: 10,
  parts: { blocking: 0, urgency: 0, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "owner_setup", ticketId: "t1", steps },
});

const renderCard = (d: Decision) => render(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);

describe("go-live setup card opening lines (BOS-4592)", () => {
  it("shows Why, If you skip it and Where above the steps", () => {
    const steps = ["Open Settings → Server and runner and press Save."];
    const question = `"Penpot over the network" is live.\n\nWhy: Lets Penpot open from your laptop.\nIf you skip it: Nothing breaks; Penpot stays reachable only from the server.\nWhere: Step 1: Boss Man, in Settings\n\nSteps:\n\n1. ${steps[0]}`;
    const { container } = renderCard(setupCard(question, steps));
    const text = container.textContent ?? "";
    expect(screen.getByText('"Penpot over the network" is live.')).toBeTruthy();
    expect(text).toContain("Why: Lets Penpot open from your laptop.");
    expect(text).toContain("If you skip it: Nothing breaks; Penpot stays reachable only from the server.");
    expect(text).toContain("Where: Step 1: Boss Man, in Settings");
    expect(text).toContain(steps[0]);
    expect(container.querySelectorAll("[data-owner-setup-opening]")).toHaveLength(1);
  });

  it("shows each ticket's own lines on a shared card", () => {
    const steps = ["Open Settings → Server and runner and press Save."];
    const question = `"First" and "Second" are live.\n\n"First"\nWhy: Reason A.\nIf you skip it: Skip A.\n\n"Second"\nWhy: Reason B.\nIf you skip it: Skip B.\n\nSteps for them all:\n\n1. ${steps[0]}`;
    const { container } = renderCard(setupCard(question, steps));
    const text = container.textContent ?? "";
    expect(text).toContain("Why: Reason A.");
    expect(text).toContain("If you skip it: Skip A.");
    expect(text).toContain("Why: Reason B.");
    expect(text).toContain("If you skip it: Skip B.");
    expect(container.querySelectorAll("[data-owner-setup-opening]")).toHaveLength(2);
  });

  it("an older card with only a heading and Steps (no why paragraph) draws no empty opening", () => {
    const steps = ["Open Settings → Server and runner and press Save."];
    const question = `"Old ticket" is live.\n\nSteps:\n\n1. ${steps[0]}`;
    const { container } = renderCard(setupCard(question, steps));
    expect(container.querySelectorAll("[data-owner-setup-opening]")).toHaveLength(0);
    expect(screen.getByText('"Old ticket" is live.')).toBeTruthy();
    expect(container.textContent).toContain(steps[0]);
  });

  it("a card whose question has no Steps label still shows its steps once, not as an opening line", () => {
    const steps = ["Open Settings → Server and runner and press Save."];
    const question = `"Thing" is live. To start using it:\n\n${steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`;
    const { container } = renderCard(setupCard(question, steps));
    expect(container.querySelectorAll("[data-owner-setup-opening]")).toHaveLength(0);
    expect(screen.getAllByText(steps[0]!)).toHaveLength(1);
  });
});

// BOS-4615: raiseOwnerSetup adds two notes after the steps (the unknown-folders note and the CEO's note about steps let
// past the card check). The owner_setup branch drew the heading and opening lines and the steps list, but never these
// trailing paragraphs. They belong once, below the steps, on single-ticket and shared cards alike.
describe("go-live setup card notes after the steps (BOS-4615)", () => {
  const steps = ["Open Settings → Server and runner and press Save."];
  const unknown = "Boss Man doesn't know this server's folders yet, so where a step needs one it says where to look it up (Settings → Server and runner → This server).";
  const override = "The CEO let these steps past Boss Man's card check:\nStep 1 (R19): the site's docs were checked on 20 Dec";

  const after = (container: HTMLElement) => container.querySelector("[data-owner-setup-after-steps]") as HTMLElement | null;
  const isAfter = (stepsEl: Element | null, notesEl: Element | null) => !!stepsEl && !!notesEl && !!(stepsEl.compareDocumentPosition(notesEl) & Node.DOCUMENT_POSITION_FOLLOWING);

  it("shows the unknown-folders note once, below the steps", () => {
    const question = `"Penpot over the network" is live.\n\nWhy: Lets Penpot open from your laptop.\nIf you skip it: Nothing breaks.\n\nSteps:\n\n1. ${steps[0]}\n\n${unknown}`;
    const { container } = renderCard(setupCard(question, steps));
    const notes = after(container);
    expect(notes).not.toBeNull();
    expect(notes!.textContent).toBe(unknown);
    expect(isAfter(container.querySelector("[data-steps]"), notes)).toBe(true);
    expect(container.textContent!.split("Boss Man doesn't know this server's folders yet").length - 1).toBe(1);
    expect(screen.getAllByText(steps[0]!)).toHaveLength(1);
    expect(container.textContent).toContain("Why: Lets Penpot open from your laptop.");
  });

  it("shows the CEO's note after the steps, keeping its lines", () => {
    const question = `"Penpot over the network" is live.\n\nWhy: Lets Penpot open from your laptop.\nIf you skip it: Nothing breaks.\n\nSteps:\n\n1. ${steps[0]}\n\n${override}`;
    const { container } = renderCard(setupCard(question, steps));
    const notes = after(container);
    expect(notes).not.toBeNull();
    expect(notes!.textContent).toBe(override);
    expect(isAfter(container.querySelector("[data-steps]"), notes)).toBe(true);
    expect(container.textContent!.split("The CEO let these steps past Boss Man's card check").length - 1).toBe(1);
  });

  it("shows both notes once on a shared card for several tickets", () => {
    const question = `"Backup rotation" and "Backup pruning" are live.\n\n"Backup rotation"\nWhy: Reason A.\nIf you skip it: Skip A.\n\n"Backup pruning"\nWhy: Reason B.\nIf you skip it: Skip B.\n\nSteps for them all:\n\n1. ${steps[0]}\n\n${unknown}\n\n${override}`;
    const { container } = renderCard(setupCard(question, steps));
    const notes = after(container);
    expect(notes).not.toBeNull();
    expect(notes!.children).toHaveLength(2);
    expect(notes!.textContent).toContain(unknown);
    expect(notes!.textContent).toContain(override);
    expect(isAfter(container.querySelector("[data-steps]"), notes)).toBe(true);
    expect(container.textContent!.split("Boss Man doesn't know this server's folders yet").length - 1).toBe(1);
    expect(container.textContent!.split("The CEO let these steps past Boss Man's card check").length - 1).toBe(1);
    expect(screen.getAllByText(steps[0]!)).toHaveLength(1);
  });

  it("a blank line inside a fenced step does not leak part of the step into the notes", () => {
    const multi = ["Run this check:\n```sh\nfirst line\n\nsecond line\n```"];
    const question = `"Thing" is live.\n\nWhy: Check it.\nIf you skip it: Nothing breaks.\n\nSteps:\n\n1. ${multi[0]}\n\n${unknown}`;
    const { container } = renderCard(setupCard(question, multi));
    const notes = after(container);
    expect(notes).not.toBeNull();
    expect(notes!.textContent).toBe(unknown);
    expect(notes!.textContent).not.toContain("second line");
    expect(isAfter(container.querySelector("[data-steps]"), notes)).toBe(true);
    expect(container.textContent).toContain("second line");
  });

  it("an older card with no notes draws no after-steps block", () => {
    const question = `"Old ticket" is live.\n\nWhy: Old.\nIf you skip it: Nothing breaks.\n\nSteps:\n\n1. ${steps[0]}`;
    const { container } = renderCard(setupCard(question, steps));
    expect(after(container)).toBeNull();
  });

  it("keeps the notes with the steps when a switched-back card is closed", () => {
    const question = `"Penpot over the network" is live.\n\nWhy: Lets Penpot open from your laptop.\nIf you skip it: Nothing breaks.\n\nSteps:\n\n1. ${steps[0]}\n\n${unknown}\n\n${override}`;
    const closed: ClosedNoticeCard = {
      id: "closed-setup",
      companyId: "c1",
      question,
      context: { type: "owner_setup", steps },
      notice: { why: "switched-back", text: "Boss Man switched back to an older version, so this change isn't running any more and its setup steps no longer apply.", at: new Date().toISOString(), until: new Date(Date.now() - 1000).toISOString() },
    };
    const { container } = render(<Decisions decisions={[]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} closedNotices={[closed]} />);
    const notes = after(container);
    expect(notes).not.toBeNull();
    expect(notes!.textContent).toContain(unknown);
    expect(notes!.textContent).toContain(override);
    expect(isAfter(container.querySelector("[data-steps]"), notes)).toBe(true);
  });
});
