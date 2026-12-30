// @vitest-environment jsdom
// BOS-3590: the Hire/Edit "Paid from" line and each agent's row say how the paying account charges; the Funding card
// lists the agents set to it, names kinds in plain words and links to Anthropic's Console only on an Anthropic account;
// an unpriced model says the provider still charges and leaves a "no price known" mark on the row.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company, FundingStatus } from "../src/api";
import { Agents } from "../src/pages/Agents";
import { SourceCard } from "../src/pages/Funding";
import { Funding } from "../src/pages/settings/Funding";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const source = (id: string, name: string, provider: string, kind: string, extra: object = {}) => ({ id, name, kind, provider, monthlyGrantMicros: null, ...extra });
const agent = (over: object) => ({ id: "a1", companyId: "c1", name: "Ada", role: "worker", agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: null, paused: false, starred: false, duty: null, title: "Engineer", template: null, instructions: "", funding: null, fundingKind: null, fundingProvider: null, retiredAt: null, status: "idle", current: null, openTickets: 0, pa: null, month: { costMicros: 0, runs: 0, tokens: 0 }, ...over });

const reviewPolicy = {
  trivial: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false },
  low: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false },
  medium: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false },
  high: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false },
  critical: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false },
};

function stubAgents(agents: unknown, sources: unknown, usable: unknown = sources) {
  const first = Array.isArray(agents) ? (agents[0] as { id?: string; companyId?: string } | undefined) : undefined;
  const cid = first?.companyId || "c1";
  const aid = first?.id || "a1";
  stubFetchByUrl({
    "/api/setup": { needsSetup: false },
    "/api/agent-templates": { templates: [] },
    [`/api/companies/${cid}/models`]: { runner: {}, api: [] },
    [`/api/companies/${cid}/review-policy`]: reviewPolicy,
    [`/api/companies/${cid}/funding-sources`]: usable,
    "/api/funding-sources": sources,
    [`/api/agents/${aid}/history`]: [],
    [`/api/agents/${aid}/record`]: { days: 30, finished: 0, passedFirstTime: 0, sendBacks: 0, medianMergeMs: null, costPerFinishedMicros: null, recent: [] },
    [`/api/agents/${aid}/notes`]: { items: [], limits: { count: 20, title: 80, text: 500, why: 300 } },
    [`/api/companies/${cid}/agents`]: agents,
    [`/api/agents/${aid}`]: {},
  });
}

const baseStatus = (over: Partial<FundingStatus>, source: FundingStatus["source"]): FundingStatus =>
  ({
    source,
    credit: null,
    quota: [],
    windowsSeen: [],
    forecasts: {},
    daily: [],
    byCompany: [],
    totalSpentMicros: 0,
    coverage: "boss_man_runs_only",
    ...over,
  }) as unknown as FundingStatus;

describe("how each account charges on the forms and rows (BOS-3590)", () => {
  it("says pay as you go on the Hire form when hiring straight onto a pay-as-you-go account", async () => {
    stubAgents([], [source("payg", "Anthropic API", "anthropic", "api_payg")]);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: /hire/i }));
    expect(await screen.findByText("Paid from: Anthropic API, the only source for this agent's default model.")).toBeTruthy();
    expect(screen.getByText("Pay as you go (each run is charged to this account).")).toBeTruthy();
  });

  it("says fixed monthly plan on the Edit form and beside the account on the agent's row", async () => {
    const a = agent({ fundingSourceId: "plan", funding: "Claude Max", fundingKind: "subscription", fundingProvider: "anthropic" });
    stubAgents([a], [source("plan", "Claude Max", "anthropic", "subscription")]);
    render(<Agents company={company} onChanged={() => {}} />);
    const row = await screen.findByText(/Claude Max · fixed monthly plan \(nothing extra per run\)/);
    expect(row).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ada" }));
    expect(await screen.findByText("Fixed monthly plan (nothing extra per run).")).toBeTruthy();
  });

  it("says an Ollama Cloud plan uses its included credit first, then any credit bought (BOS-4796)", async () => {
    const a = agent({ agentKind: "opencode", model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: "plan", funding: "Ollama Cloud", fundingKind: "subscription", fundingProvider: "ollama" });
    stubAgents([a], [source("plan", "Ollama Cloud", "ollama", "subscription")]);
    render(<Agents company={company} onChanged={() => {}} />);
    const row = await screen.findByText(/Ollama Cloud · fixed monthly plan \(its included credit first, then any credit you have bought\)/);
    expect(row).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ada" }));
    expect(await screen.findByText("Fixed monthly plan (its included credit first, then any credit you have bought).")).toBeTruthy();
  });

  it("marks the agent's row 'no price known' for an unpriced model after saving", async () => {
    const a = agent({ model: "synthetic/kimi-k3.1-pro", agentKind: "opencode", fundingSourceId: "payg", funding: "Synthetic API", fundingKind: "api_payg", fundingProvider: "synthetic" });
    stubAgents([a], [source("payg", "Synthetic API", "synthetic", "api_payg")]);
    render(<Agents company={company} onChanged={() => {}} />);
    const mark = await screen.findByTestId("no-price-known-a1");
    expect(mark.textContent).toContain("no price known");
    // The form also says the provider still charges and that spending limits cannot count it.
    fireEvent.click(screen.getByRole("button", { name: "Ada" }));
    expect(await screen.findByText(/provider still charges for this model/)).toBeTruthy();
    expect(screen.getByText(/spending limits cannot count it/)).toBeTruthy();
  });

  it("marks the row 'no price yet' when the provider has a price list, matching its own explanation (BOS-3485)", async () => {
    const a = agent({ model: "ollama-cloud/ergo", agentKind: "opencode", fundingSourceId: "payg", funding: "Ollama", fundingKind: "api_payg", fundingProvider: "ollama" });
    stubAgents([a], [source("payg", "Ollama", "ollama", "api_payg")]);
    render(<Agents company={company} onChanged={() => {}} />);
    const mark = await screen.findByTestId("no-price-known-a1");
    expect(mark.textContent).toContain("no price yet");
    expect(mark.getAttribute("title")).toContain("When an agent runs on it");
  });

  it("marks nothing for a model whose price has been read (BOS-3485)", async () => {
    const a = agent({ model: "ollama-cloud/ergo", agentKind: "opencode", fundingSourceId: "payg", funding: "Ollama", fundingKind: "api_payg", fundingProvider: "ollama" });
    stubAgents([a], [source("payg", "Ollama", "ollama", "api_payg", { pricedModels: ["ollama/ergo"] })]);
    render(<Agents company={company} onChanged={() => {}} />);
    await screen.findByText(/Ollama · pay as you go/);
    await waitFor(() => expect(screen.queryByTestId("no-price-known-a1")).toBeNull());
  });

  it("says before saving that a model or account change waits for the next run while one is going, and repeats it after saving", async () => {
    const a = agent({ status: "working", fundingSourceId: "plan", funding: "Claude Max", fundingKind: "subscription", fundingProvider: "anthropic" });
    stubAgents([a], [source("plan", "Claude Max", "anthropic", "subscription")]);
    const fetchMock = vi.mocked(fetch);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    fireEvent.change(await screen.findByLabelText("Model"), { target: { value: "claude-sonnet-4-5" } });
    const note = await screen.findByTestId("run-in-hand-a1");
    expect(note.textContent).toContain("applies from the next run");
    expect(note.textContent).toContain("claude-opus-4-5");
    expect(note.textContent).toContain("Claude Max");
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(screen.getByText(/Saved\. Ada still has a run in progress on claude-opus-4-5, paid from Claude Max/)).toBeTruthy());
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(true);
  });

  it("one plan-to-payg confirmation names the Save button and never says 'Send it again'", async () => {
    const a = agent({ fundingSourceId: "plan", funding: "Claude Max", fundingKind: "subscription", fundingProvider: "anthropic" });
    stubAgents([a], [source("plan", "Claude Max", "anthropic", "subscription"), source("payg", "Anthropic API", "anthropic", "api_payg")]);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    const select = (await screen.findByRole("combobox", { name: "Paid from" })) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "payg" } });
    expect(screen.queryByText(/Send it again/)).toBeNull();
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    expect(await screen.findByText(/Press Save again to confirm/)).toBeTruthy();
    expect(screen.queryByText(/Send it again/)).toBeNull();
  });
});

describe("Funding cards: agents, plain kind names and the Console link (BOS-3590)", () => {
  it("lists the agents set to an account by name with a link, before any run", () => {
    const s = baseStatus(
      { assignedAgents: [{ id: "a1", name: "Ada", companyId: "c1", companyName: "App Co" }] },
      source("s", "Claude Max", "anthropic", "subscription"),
    );
    render(<SourceCard s={s} />);
    const line = screen.getByTestId("funding-agents-s");
    expect(line.textContent).toContain("Agents set to this account: Ada");
    expect(screen.getByRole("link", { name: "Ada" }).getAttribute("href")).toBe("#/agents/a1");
  });

  it("names kinds and providers in plain words and links to Anthropic's Console only on an Anthropic account", () => {
    const ollama = baseStatus({}, source("o", "Ollama", "ollama", "api_payg"));
    const { rerender } = render(<SourceCard s={ollama} />);
    expect(screen.getByText("Pay as you go · Ollama")).toBeTruthy();
    expect(screen.queryByText(/Console cost page/)).toBeNull();
    expect(screen.queryByRole("link", { name: /Console cost page/ })).toBeNull();
    const claude = baseStatus({}, source("c", "Claude API", "anthropic", "api_payg"));
    rerender(<SourceCard s={claude} />);
    expect(screen.getByRole("link", { name: /Console cost page/ }).getAttribute("href")).toBe("https://console.anthropic.com/settings/cost");
  });

  it("names the account kinds in plain words in the Funding sources list", async () => {
    stubFetchByUrl({ "/api/funding-sources": [source("o", "Ollama", "ollama", "api_payg")], "/api/budgets": [] });
    render(<Funding company={company} onChanged={() => {}} />);
    expect(await screen.findByText(/Pay as you go · Ollama/)).toBeTruthy();
    expect(screen.queryByText(/api payg · ollama/)).toBeNull();
  });
});
