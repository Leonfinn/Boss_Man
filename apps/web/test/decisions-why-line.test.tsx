// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Company, Decision } from "../src/api";
import { NeedsYou } from "../src/components/DashboardPanels";
import { Decisions, effectiveRecommendation, whyUnderRecommended } from "../src/pages/Decisions";

// BOS-3849 (ticket A of six from BOS-3847): a card keeps a one-line reason beside its recommended answer. The Decisions
// page shows it as "Why: …" directly under the recommended button; the Dashboard's short line carries the same words; a
// card with one button, or whose recommended answer is not a button, tags nothing; a card with no reason looks as before.

beforeEach(() => {
  // Pin the clock so two drawings of the same card, including the age label, can be compared whole.
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const WHY = "Boss Man's rule: the merge line is quiet, so this is the cheapest moment.";

const card = (over: Partial<Decision> = {}): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "question",
  question: "Update the server now?",
  options: ["Update now", "Wait"],
  recommendedOption: "Update now",
  tier: "owner",
  createdAt: new Date(Date.now() - 3_600_000).toISOString(),
  companyName: "App Co",
  agentName: "Engineer",
  blocks: [],
  score: 10,
  parts: { blocking: 0, urgency: 0, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "question" },
  ...over,
});

/** The Decisions page for one card, drawn the way the browser draws it, then read as a document. */
const page = (d: Decision) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => undefined} />);
  return host;
};

describe("the Decisions page", () => {
  it("shows 'Why: …' directly under the recommended button", () => {
    const host = page(card({ recommendedWhy: WHY }));
    const why = host.querySelector(".rec-why") as HTMLElement;
    expect(why.textContent).toBe(`Why: ${WHY}`);
    const button = why.previousElementSibling as HTMLElement;
    expect(button.tagName).toBe("BUTTON");
    expect(button.classList.contains("primary")).toBe(true);
    expect(button.hasAttribute("aria-label")).toBe(false);
    expect(button.textContent).toBe("Update now Recommended");
    expect(button.getAttribute("aria-describedby")).toBe(why.id);
    // The other button stays a plain button, with no reason under it.
    expect(host.querySelectorAll(".rec-why")).toHaveLength(1);
  });

  it("looks exactly as before for a card saved with no reason", () => {
    const withNull = page(card({ recommendedWhy: null })).innerHTML;
    expect(withNull).not.toContain("rec-why");
    expect(withNull).not.toContain("rec-wrap");
    expect(withNull).toContain("Recommended");
    expect(page(card({ recommendedWhy: "   " })).innerHTML).toBe(withNull);
    expect(page(card({})).innerHTML).toBe(withNull);
  });

  it("a card with one button shows no Recommended tag and no Why line", () => {
    const host = page(card({ question: "Disk is filling.", options: ["Got it"], recommendedOption: "Got it", recommendedWhy: WHY }));
    expect(host.textContent).not.toContain("Recommended");
    expect(host.querySelector(".rec-why")).toBeNull();
    expect(host.querySelector(".rec-tag")).toBeNull();
    expect(Array.from(host.querySelectorAll("button")).some((b) => b.classList.contains("primary"))).toBe(false);
  });

  it("a recommended answer that is not a button tags nothing, and its reason is not shown", () => {
    const host = page(card({ recommendedOption: "Update the runners too", recommendedWhy: WHY }));
    expect(host.querySelector(".rec-tag")).toBeNull();
    expect(host.querySelector(".rec-why")).toBeNull();
    expect(Array.from(host.querySelectorAll("button")).map((b) => b.textContent).join("|")).toContain("Update now");
    expect(Array.from(host.querySelectorAll("button")).map((b) => b.textContent).join("|")).toContain("Wait");
  });

  it("a card of stacked answers (each button with its effect) puts the Why under the recommended one", () => {
    const host = page(card({ kind: "permission", question: "Let Engineer run a command?", options: ["Allow once", "Deny"], recommendedOption: "Deny", recommendedWhy: WHY, context: { type: "permission" } }));
    const why = host.querySelector(".actions.stacked .answer .rec-why") as HTMLElement;
    expect(why.textContent).toBe(`Why: ${WHY}`);
    // It sits in the recommended button's own block, after the button and its effect line, and only once.
    const block = why.parentElement as HTMLElement;
    const recButton = block.querySelector("button")!;
    expect(recButton.textContent).toBe("Deny");
    expect(recButton.classList.contains("primary")).toBe(true);
    expect(recButton.hasAttribute("aria-label")).toBe(false);
    expect(block.querySelector(".rec-tag")?.textContent).toBe("Recommended");
    expect(host.querySelectorAll(".rec-why")).toHaveLength(1);
  });
});

describe("effectiveRecommendation and whyUnderRecommended", () => {
  it("tags only a button of a card that has two or more", () => {
    expect(effectiveRecommendation(card()).option).toBe("Update now");
    expect(effectiveRecommendation(card({ options: ["Got it"], recommendedOption: "Got it" })).option).toBeNull();
    expect(effectiveRecommendation(card({ recommendedOption: "Maybe" })).option).toBeNull();
  });

  it("keeps the Why under Boss Man's own answer, never under the CEO's different advice", () => {
    const perm = card({ kind: "permission", options: ["Allow once", "Deny"], recommendedOption: "Deny", recommendedWhy: "The command reaches outside the checkout.", context: { type: "permission", advice: { state: "advised", recommendation: "allow" } as never } });
    const eff = effectiveRecommendation(perm);
    expect(eff.option).toBe("Allow once");
    expect(whyUnderRecommended(perm, eff.option)).toBeNull();
    // With no advice on the card, "Deny" is tagged and Boss Man's reason sits under it.
    expect(whyUnderRecommended(perm, "Deny")).toBe("Why: The command reaches outside the checkout.");
  });
});

describe("the Dashboard's short line", () => {
  const small = (d: Decision) => {
    const { container } = render(<NeedsYou decisions={[d]} tally={{ open: 1, waiting: 0 }} />);
    return (container.querySelector(".dash-needs-item small") as HTMLElement).textContent!;
  };

  it("carries the same 'Why: …' words after the recommended answer", () => {
    const line = small(card({ recommendedWhy: WHY }));
    expect(line).toContain("recommends Update now · Why: " + WHY);
  });

  it("is as before with no reason, and says no 'recommends' for a one-button card or an answer that is no button", () => {
    expect(small(card())).toContain("recommends Update now");
    expect(small(card())).not.toContain("Why:");
    cleanup();
    expect(small(card({ options: ["Got it"], recommendedOption: "Got it", recommendedWhy: WHY }))).not.toMatch(/recommends|Why:/);
    cleanup();
    expect(small(card({ recommendedOption: "Maybe", recommendedWhy: WHY }))).not.toMatch(/recommends|Why:/);
  });

  it("follows the CEO's advice on a permission card, and says no Why for Boss Man's different answer", () => {
    const invited = { state: "advised", recommendation: "allow" } as never;
    const opposite = card({ kind: "permission", options: ["Allow once", "Deny"], recommendedOption: "Deny", recommendedWhy: WHY, context: { type: "permission", advice: invited } });
    const line = small(opposite);
    expect(line).toContain("recommends Allow once");
    expect(line).not.toContain("Why:");
    cleanup();
    const agreeing = card({ kind: "permission", options: ["Allow once", "Deny"], recommendedOption: "Allow once", recommendedWhy: WHY, context: { type: "permission", advice: invited } });
    expect(small(agreeing)).toContain("recommends Allow once · Why: " + WHY);
  });
});
