// @vitest-environment jsdom
// BOS-3906 (WCAG 2.5.3 Label in Name): the Dashboard status lines and the Decisions recommended-option buttons had an
// aria-label that replaced the words on screen. Their spoken name must start with those words.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { RightNow, type HealthLine } from "../src/components/DashboardPanels";
import { Decisions } from "../src/pages/Decisions";

afterEach(cleanup);

const line = (over: Partial<HealthLine>): HealthLine => ({ key: "runner", tone: "warn", symbol: "!", state: "Runner offline", pill: "Runner offline", text: "Runs and checks can't start.", href: "#/runner", linkText: "Runner settings", refresh: "Updates every 10 s.", ...over });

describe("Dashboard status lines: spoken name starts with the words on screen (BOS-3906)", () => {
  it("Runner: the link's name opens with its state, then the sentence, the refresh note and where it goes", () => {
    render(<RightNow lines={[line({})]} paused={false} companyId="c1" loading={false} />);
    const link = screen.getByRole("link", { name: /^Runner offline/ });
    expect(link.hasAttribute("aria-label")).toBe(false);
    expect(link.textContent).toContain("Runner offline");
    expect(link.textContent).toContain("Open Runner settings.");
  });

  it("Updates: a line with no sentence still opens with its state and adds the hidden destination", () => {
    render(<RightNow lines={[line({ key: "update", tone: "ok", symbol: "✓", state: "No update waiting", pill: "No update waiting", text: "", href: "#/settings/c1/updates", linkText: "Updates" })]} paused={false} companyId="c1" loading={false} />);
    const link = screen.getByRole("link", { name: /^No update waiting/ });
    expect(link.hasAttribute("aria-label")).toBe(false);
    expect(link.textContent).toContain("Open Updates.");
  });
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const decision = (over: Partial<Decision> = {}): Decision => ({ id: "d1", companyId: "c1", kind: "approval", question: "Approve Moss's plan?", options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", tier: "owner", createdAt: new Date().toISOString(), companyName: "App Co", agentName: "Moss", blocks: [], about: [], score: 0, parts: { blocking: 0, urgency: 0, age: 0, liveRun: 0 }, reasons: [], ageReason: "", dueDate: null, ...over });

describe("Decisions recommended option: spoken name starts with the visible words (BOS-3906)", () => {
  it("has no aria-label; the name starts with the option's words (WCAG 2.5.3)", () => {
    render(<Decisions decisions={[decision()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    const button = screen.getByRole("button", { name: /^Approve plan/ });
    expect(button.hasAttribute("aria-label")).toBe(false);
    expect(button.textContent).toContain("Approve plan");
    expect(button.className).toContain("primary");
    // The other option is unaffected.
    expect(screen.getByRole("button", { name: "Keep planning" }).hasAttribute("aria-label")).toBe(false);
  });

  it("a card with no effect line keeps the words first, with Recommended after them", () => {
    // No effects on either option, so the Recommended tag sits inside the button (BOS-1236).
    render(<Decisions decisions={[decision({ kind: "question", options: ["Yes", "No"], recommendedOption: "Yes", context: { type: "question" } })]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    const button = screen.getByRole("button", { name: "Yes Recommended" });
    expect(button.hasAttribute("aria-label")).toBe(false);
    expect(button.textContent).toContain("Yes");
  });
});
