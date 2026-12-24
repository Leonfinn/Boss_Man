// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company, Decision } from "../src/api";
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
