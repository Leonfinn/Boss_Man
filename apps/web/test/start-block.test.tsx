// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company, Decision } from "../src/api";
import { NeedsYou, healthLines } from "../src/components/DashboardPanels";
import { StartBlockBar, missingText, notStartedReason, type StartBlock } from "../src/components/StartBlock";
import { Dashboard } from "../src/pages/Dashboard";
import { Decisions } from "../src/pages/Decisions";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-2814: a first task is never left silently stuck. The bar, the task's "Not started" reason, and the calm
// lines that must not say "Nothing needs you" or "Every agent can start" while nothing can.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const item = (id: "claude" | "funding" | "runner") => ({ id, label: { claude: "an account to run on", funding: "what pays for the CEO", runner: "a connected runner" }[id] });
const block = (...ids: Array<"claude" | "funding" | "runner">): StartBlock => ({ items: ids.map(item), noFunding: [] });

describe("the red bar", () => {
  it("names at most two missing items, then 'and 1 more', with a Finish setting up button and no way to dismiss", () => {
    render(<StartBlockBar block={block("claude", "funding", "runner")} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("Your agents can't start yet.");
    expect(bar.textContent).toContain("an account to run on and what pays for the CEO and 1 more");
    expect(screen.getByRole("link", { name: "Finish setting up" }).getAttribute("href")).toBe("#/setup");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("names the blocked agent when another agent can still start (BOS-4794 review)", () => {
    render(<StartBlockBar block={{ items: [item("claude")], noFunding: ["ceo1"], blockedNames: ["the CEO"], ceoBlocked: true, someCanStart: true }} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("The CEO can't start yet.");
    expect(bar.textContent).not.toContain("Your agents can't start yet.");
    expect(bar.textContent).toContain("an account to run on");
    expect(screen.getByRole("link", { name: "Finish setting up" }).getAttribute("href")).toBe("#/setup");
  });

  it("sends the owner to Agents when only a worker is blocked (BOS-4794 review)", () => {
    render(<StartBlockBar block={{ items: [item("claude")], noFunding: ["w1"], blockedNames: ["Fern"], ceoBlocked: false, someCanStart: true }} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("Fern can't start yet.");
    expect(screen.getByRole("link", { name: "Agents" }).getAttribute("href")).toBe("#/agents");
  });

  it("keeps Finish setting up when the runner is also missing, since Agents can't connect it (BOS-4794 review)", () => {
    render(<StartBlockBar block={{ items: [item("claude"), item("runner")], noFunding: ["w1"], blockedNames: ["Fern"], ceoBlocked: false, someCanStart: true }} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("Fern can't start yet.");
    expect(bar.textContent).toContain("an account to run on and a connected runner");
    expect(screen.getByRole("link", { name: "Finish setting up" }).getAttribute("href")).toBe("#/setup");
    expect(screen.queryByRole("link", { name: "Agents" })).toBeNull();
  });

  it("is gone when nothing is missing, or the read hasn't come", () => {
    const { container, rerender } = render(<StartBlockBar block={block()} />);
    expect(container.textContent).toBe("");
    rerender(<StartBlockBar block={null} />);
    expect(container.textContent).toBe("");
  });

  it("joins two items with 'and' only", () => {
    expect(missingText([item("claude"), item("runner")])).toBe("an account to run on and a connected runner");
  });
});

describe("a task's 'Not started' reason", () => {
  it("is the missing account for the CEO, then the runner, each with its own fix link", () => {
    expect(notStartedReason({ items: [item("claude")], noFunding: ["ceo1"] }, "ceo1", "the CEO", "c1")).toEqual({ text: "Not started: the CEO has no working account to run on yet.", link: "#/setup", linkText: "Connect one" });
    expect(notStartedReason(block("runner"), "ceo1", "the CEO", "c1")).toEqual({ text: "Not started: the runner isn't connected.", link: "#/settings/c1/runner", linkText: "Start it" });
    // An agent that nothing pays for can't run even when the company has a working account.
    expect(notStartedReason({ items: [], noFunding: ["w1"] }, "w1", "Fern", "c1")?.linkText).toBe("Connect one");
    // BOS-4794 review: a worker on a working account gets no line when only the CEO's account is bad.
    expect(notStartedReason({ items: [item("claude")], noFunding: ["ceo1"], blockedNames: ["the CEO"], ceoBlocked: true, someCanStart: true }, "w1", "Fern", "c1")).toBeNull();
    // A blocked worker's account is fixed on the Agents page, not the CEO-only setup wizard.
    expect(notStartedReason({ items: [item("claude")], noFunding: ["w1"], blockedNames: ["Fern"], ceoBlocked: false, someCanStart: true }, "w1", "Fern", "c1")).toEqual({ text: "Not started: Fern has no working account to run on yet.", link: "#/agents", linkText: "Agents" });
  });

  it("is nothing when the assignee can run", () => {
    expect(notStartedReason(block(), "ceo1", "the CEO", "c1")).toBeNull();
    expect(notStartedReason(null, "ceo1", "the CEO", "c1")).toBeNull();
    expect(notStartedReason({ items: [item("claude")], noFunding: [] }, null, null, "c1")).toBeNull();
  });
});

describe("the calm lines", () => {
  it("the Dashboard doesn't say 'Nothing needs you' while nothing can start", () => {
    render(<NeedsYou decisions={[] as Decision[]} tally={{ open: 0, waiting: 0 }} cantStart />);
    expect(screen.queryByText("Nothing needs you.")).toBeNull();
    expect(screen.getByText("No agent has a decision for you right now. When one needs an answer, an approval or more budget, it appears here.")).toBeTruthy();
  });

  it("the usage line doesn't say every agent can start when none, or only some, can start", () => {
    const usage = (cantStart: boolean, startBlocked = cantStart) => healthLines({ health: { usage: { agents: 0, accounts: [], firstResetAt: null } }, merges: null, stuck: null, running: 0, companyId: "c1", cantStart, startBlocked }).find((l) => l.key === "usage")!;
    expect(usage(false, false).text).toBe("Every agent can start when it has work.");
    expect(usage(false, true).text).not.toMatch(/Every agent can start/);
    expect(usage(true).text).not.toMatch(/Every agent can start/);
    expect(usage(true).href).toBe("#/setup");
  });

  it("the Dashboard health line doesn't claim every agent can start when one agent is blocked and another can start (BOS-4794 review)", async () => {
    stubFetchByUrl({
      "/api/companies/c1/dashboard": {
        agents: [],
        health: { usage: { agents: 0, accounts: [], firstResetAt: null } },
        stats: { agents: 2, running: 1, paused: 0, inProgress: 0, inReview: 0, open: 0, blocked: 0, decisionsWaiting: 0, monthCostMicros: 0, monthSubscriptionTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, monthSubscriptionRuns: 0, monthSubscriptionUnrecorded: 0 },
        runsByDay: [],
        ticketsByDay: [],
        recentTickets: [],
      },
      "/api/companies/c1/merge-queue": { waitingCount: 0, stuckCount: 0 },
      "/api/companies/c1/start-block": { items: [item("claude")], noFunding: ["ceo1"], blockedNames: ["the CEO"], ceoBlocked: true, someCanStart: true },
      "/api/companies/c1/import-checklist": () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
    });
    const company = { id: "c1", name: "App Co", mission: null, paused: false, ticketPrefix: "BOS", agents: [] } as unknown as Company;
    render(<Dashboard company={company} />);
    expect(await screen.findByText("The CEO can't start yet.")).toBeTruthy();
    expect(await screen.findByText("No usage limit holds.")).toBeTruthy();
    expect(screen.queryByText("Every agent can start when it has work.")).toBeNull();
    expect(screen.queryByText("No usage limit holds, but no agent can start yet")).toBeNull();
  });
});

describe("the Decisions page while nothing can start (BOS-2814)", () => {
  const company: Company = { id: "c1", name: "Acme Co", mission: null, paused: false, agents: [] };
  const render = (decisions: Decision[], startBlock: StartBlock | null, agentsWorking = 0) =>
    renderToStaticMarkup(<Decisions decisions={decisions} companies={[company]} loaded agentsWorking={agentsWorking} onAnswered={() => {}} startBlock={startBlock} />);

  it("shows the red bar and the calm empty state, with no 'Nothing needs you' and no celebration", () => {
    const html = render([], block("claude", "runner"));
    expect(html).toMatch(/Your agents can(?:'|&#x27;)t start yet\./);
    expect(html).toContain('data-testid="start-block-bar"');
    expect(html).toContain("No agent has a decision for you right now. When one needs an answer, an approval or more budget, it appears here.");
    expect(html).not.toContain("Nothing needs you");
    // The celebration and the busy pictures are the empty state the bar replaces; neither is rendered.
    expect(html).not.toMatch(/state[\s\S]*?<img/);
    // The bar comes before the empty-state words.
    expect(html.indexOf('data-testid="start-block-bar"')).toBeLessThan(html.indexOf("No agent has a decision for you right now."));
  });

  it("keeps the bar above real cards, so it isn't hidden while nothing can still start", () => {
    const card = { id: "d1", companyId: "c1", kind: "question", question: "Which colour?", options: ["Blue", "Green"], recommendedOption: "Blue", tier: "owner", createdAt: new Date().toISOString(), companyName: "Acme Co", agentName: null, blocks: [], score: 1, parts: { blocking: 0, urgency: 0, age: 0, liveRun: 0 }, reasons: [], ageReason: "", dueDate: null, context: null } as unknown as Decision;
    const html = render([card], block("claude"));
    expect(html).toContain('data-testid="start-block-bar"');
    expect(html.indexOf('data-testid="start-block-bar"')).toBeLessThan(html.indexOf("Which colour?"));
  });

  it("keeps the normal working state and shows the named bar when one agent is blocked and another can start (BOS-4794 review)", () => {
    const html = render([], { items: [item("claude")], noFunding: ["ceo1"], blockedNames: ["the CEO"], ceoBlocked: true, someCanStart: true }, 2);
    expect(html).toMatch(/The CEO can(?:'|&#x27;)t start yet\./);
    expect(html).toContain("2 agents are working.");
    expect(html).not.toContain("No agent has a decision for you right now.");
  });

  it("is the ordinary Decisions page when everything is set up", () => {
    const html = render([], block());
    expect(html).not.toContain("start-block-bar");
    expect(html).toContain("Nothing needs you");
  });
});
