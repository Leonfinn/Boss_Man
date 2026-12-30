// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Funding, Settings } from "../src/pages/Settings";
import { ProjectBudgets } from "../src/pages/settings/Funding";
import { FundingCards } from "../src/pages/Funding";
import { OLLAMA_PRICE_SOURCE } from "@boss-man/shared";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("funding source provider", () => {
  it("only offers plans for a subscription, and resets an invalid provider", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
    render(<Funding company={{ id: "c1", name: "Co", mission: null, paused: false, agents: [] } as Company} onChanged={() => {}} />);
    const provider = (await screen.findByLabelText("Provider")) as HTMLSelectElement;
    const options = () => [...provider.options].map((o) => o.value);
    expect(options()).toEqual(["anthropic", "openai", "ollama", "synthetic", "google"]);
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "api_payg" } });
    expect(options()).toContain("bedrock");
    // BOS-3379: Google is a subscription only (signed in to on the runner).
    expect(options()).not.toContain("google");
    fireEvent.change(provider, { target: { value: "bedrock" } });
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "subscription" } });
    expect(provider.value).toBe("anthropic");
    expect(screen.getByText("What the provider controls")).toBeTruthy();
  });

  it("gives a local Ollama an address a runner can reach and says how to allow it (BOS-4797)", async () => {
    stubFetchByUrl({ "/api/funding-sources": [] });
    render(<Funding company={{ id: "c1", name: "Co", mission: null, paused: false, agents: [] } as Company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("What the provider controls"));
    const text = (screen.getByText("What the provider controls").closest("details") as HTMLDetailsElement).textContent ?? "";
    expect(text).toContain('"baseURL":"http://192.168.1.50:11434/v1"');
    expect(text).not.toMatch(/"baseURL":"http:\/\/host\.docker\.internal/);
    expect(text).toContain("OLLAMA_HOST=0.0.0.0:11434");
    expect(text).toContain("Settings → Server and runner → This server → Network guard → Extra addresses for a company");
    expect(text).toContain("192.168.1.50:11434");
    expect(text).toContain("Monthly plan + Anthropic");
    expect(text).toContain("API key kinds");
    expect(text).not.toContain("Subscription +");
    expect(text).not.toMatch(/\bAPI kinds\b/);
  });
});

describe("editing and deleting a funding source", () => {
  const source = { id: "f1", name: "Router", kind: "api_payg", provider: "openai", monthlyGrantMicros: null, cycleAnchor: null };
  const setup = (reply: (url: string, method: string) => Response) => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== "GET") return reply(url, init!.method!);
      if (url.endsWith("/status")) return new Response(JSON.stringify({ source, assignedAgents: [] }), { status: 200 });
      return new Response(JSON.stringify([source]), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Funding company={{ id: "c1", name: "Co", mission: null, paused: false, agents: [] } as Company} onChanged={() => {}} />);
    return fetchMock;
  };

  it("pre-fills the form and sends a PATCH", async () => {
    const fetchMock = setup(() => new Response("{}", { status: 200 }));
    fireEvent.click(await screen.findByLabelText("Edit Router"));
    expect((screen.getByLabelText("Editing Router") as HTMLInputElement).value).toBe("Router");
    expect((screen.getByLabelText("Provider") as HTMLSelectElement).value).toBe("openai");
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openrouter" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/funding-sources/f1", expect.objectContaining({ method: "PATCH", body: expect.stringContaining('"provider":"openrouter"') })));
  });

  it("confirms before deleting and shows the server's refusal", async () => {
    const fetchMock = setup(() => new Response(JSON.stringify({ message: "It has spend. Edit it instead." }), { status: 409 }));
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    fireEvent.click(await screen.findByLabelText("Delete Router"));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith("Delete Router? No agents run on it."));
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByLabelText("Delete Router"));
    expect((await screen.findByRole("alert")).textContent).toBe("It has spend. Edit it instead.");
    expect(fetchMock).toHaveBeenCalledWith("/api/funding-sources/f1", expect.objectContaining({ method: "DELETE" }));
  });

  it("counts agents in every company when confirming a delete (BOS-5078)", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const assignedAgents = [
      { id: "a1", name: "CEO", companyId: "c2", companyName: "Other Co" },
      { id: "a2", name: "Dev", companyId: "c3", companyName: "Third Co" },
    ];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === "DELETE"
        ? new Response(JSON.stringify({ agentsUnlinked: 2 }), { status: 200 })
        : url.endsWith("/status")
          ? new Response(JSON.stringify({ source, assignedAgents }), { status: 200 })
          : new Response(JSON.stringify([source]), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    // This company's own agent list is empty: the count comes from the shared status, not company.agents.
    render(<Funding company={{ id: "c1", name: "Co", mission: null, paused: false, agents: [] }} onChanged={() => {}} />);
    fireEvent.click(await screen.findByLabelText("Delete Router"));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith("Delete Router? 2 agents run on it. You'll need to choose another account for them on the Agents page."));
    expect(await screen.findByText("Deleted. 2 agents need another account: choose one on the Agents page.")).toBeTruthy();
  });

  it("uses the singular for one agent and the plain words for none (BOS-5078), and uses the plain kind names", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === "DELETE"
        ? new Response(JSON.stringify({ agentsUnlinked: 1 }), { status: 200 })
        : url.endsWith("/status")
          ? new Response(JSON.stringify({ source, assignedAgents: [{ id: "a1", name: "CEO", companyId: "c2", companyName: "Other Co" }] }), { status: 200 })
          : new Response(JSON.stringify([source]), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<Funding company={{ id: "c1", name: "Co", mission: null, paused: false, agents: [] }} onChanged={() => {}} />);
    expect(await screen.findByText(/Choose which of your accounts the CEO runs on/)).toBeTruthy();
    const kind = screen.getByLabelText("Kind") as HTMLSelectElement;
    expect([...kind.options].map((o) => o.textContent)).toEqual(["Monthly plan", "API key with a monthly credit", "API key, pay for what you use", "Extra usage credits"]);
    fireEvent.click(screen.getByLabelText("Delete Router"));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith("Delete Router? 1 agent runs on it. You'll need to choose another account for it on the Agents page."));
    expect(await screen.findByText("Deleted. 1 agent needs another account: choose one on the Agents page.")).toBeTruthy();
    cleanup();
  });

  it("says no agents were using a deleted source (BOS-5078)", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === "DELETE"
        ? new Response(JSON.stringify({ agentsUnlinked: 0 }), { status: 200 })
        : url.endsWith("/status")
          ? new Response(JSON.stringify({ source, assignedAgents: [] }), { status: 200 })
          : new Response(JSON.stringify([source]), { status: 200 }),
    ));
    render(<Funding company={{ id: "c1", name: "Co", mission: null, paused: false, agents: [] }} onChanged={() => {}} />);
    fireEvent.click(await screen.findByLabelText("Delete Router"));
    expect(await screen.findByText("Deleted. No agents were using it.")).toBeTruthy();
  });
});

// BOS-1053: the Settings → Funding page lost its per-source status cards and spend tables once, and a heading check
// could not see it ("Budgets" is a heading on both versions). So assert the reads and the cards themselves.
describe("Settings → Funding page", () => {
  it("shows a status card per source and the budget-policy table, not just the sources list and project budgets", async () => {
    const source = { id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, cycleAnchor: null };
    const status = { source, credit: null, quota: [{ window: "five_hour", utilization: 0.42, resetsAt: null, status: null }], windowsSeen: ["five_hour"], forecasts: {}, daily: [], totalSpentMicros: 0, coverage: "all" };
    const budgets = [{ policy: { id: "b1", scopeKind: "instance", scopeId: "x", windowKind: "calendar_month", limitMicros: 5_000_000, onLimit: "pause" }, status: { usedMicros: 1_000_000, limitMicros: 5_000_000, fractionUsed: 0.2, state: "ok" } }];
    const fetchMock = vi.fn(async (url: string) => {
      const body = url.includes("/status") ? status : url.startsWith("/api/funding-sources") ? [source] : url === "/api/budgets" ? budgets : [];
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const company = { id: "c1", name: "Co", mission: null, paused: false, agents: [] } as unknown as Company;
    const { container } = render(<Settings companies={[company]} companyId="c1" tab="funding" go={() => {}} onChanged={() => {}} />);
    await waitFor(() => expect(container.querySelectorAll(".source-card").length).toBe(1));
    expect(container.querySelector(".source-card")!.textContent).toContain("42%");
    expect((await screen.findAllByText(/^Caps/)).length).toBeGreaterThan(0);
    expect(screen.getByText("All companies")).toBeTruthy();
    expect(screen.getByText("These are the accounts your agents run on. Add one here, then choose it for an agent on the Agents page.")).toBeTruthy();
    expect(screen.queryByText(/Choose which of your accounts the CEO runs on/)).toBeNull();
    const urls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => /^\/api\/funding-sources\/f1\/status/.test(u))).toBe(true);
    expect(urls).toContain("/api/budgets");
  });
});

describe("Settings → Funding → Budgets load error", () => {
  it("shows the error with Retry instead of the spinner, and loads the projects after Retry", async () => {
    let ok = false;
    vi.stubGlobal("fetch", vi.fn(async () => (ok ? new Response("[]", { status: 200 }) : new Response(JSON.stringify({ error: "boom" }), { status: 500 }))));
    render(<ProjectBudgets company={{ id: "c1", name: "App Co", mission: null, paused: false, agents: [] }} />);
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't load the projects");
    expect(screen.queryByText("Loading projects")).toBeNull();
    ok = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/No projects yet/);
    expect(screen.queryByRole("alert")).toBeNull();
  });
})

// BOS-3377: a provider whose model has no price says so, and its tokens still show, instead of a bare $0.00 and a full bar.
describe("unpriced provider on the funding card", () => {
  const card = (status: unknown) => {
    const source = (status as { source: unknown }).source;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const body = url.includes("/status") ? status : url.startsWith("/api/funding-sources") ? [source] : [];
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }));
    return render(<FundingCards />);
  };
  const base = {
    credit: null,
    quota: [],
    windowsSeen: [],
    forecasts: {},
    daily: [{ day: "2026-12-02", runs: 3, tokens: { total: 10_000, input: 9000, output: 1000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 9000, outputTokens: 1000, costMicros: 0 }],
    byCompany: [],
    totalSpentMicros: 0,
    coverage: "boss_man_runs_only",
  };

  it("says 'no price known, cost not counted' for a source whose runs have no price, and shows its tokens", async () => {
    card({
      ...base,
      source: { id: "s1", name: "Ollama", kind: "subscription", provider: "ollama" },
      unpricedRuns: { runs: 3, models: ["ollama/brand-new-model"], tokens: 10_000 },
    });
    const line = await screen.findByText(/3 runs, no price known for ollama\/brand-new-model: cost not counted/);
    expect(line.textContent).toContain("10k tokens");
    // The tokens are still shown under the days and who-used-it, so an unused-looking card is not mistaken for no work.
    expect(screen.getByText("Last 7 days, tokens per day")).toBeTruthy();
  });

  it("shows an Ollama card's real spend and the price source when its runs are priced", async () => {
    card({
      ...base,
      source: { id: "s2", name: "Ollama Pro", kind: "subscription", provider: "ollama" },
      totalSpentMicros: 4_250_000,
      unpricedRuns: { runs: 0, models: [], tokens: 0 },
      whoUsedIt: { days: 7, totalTokens: { total: 10_000, input: 9000, output: 1000, cacheRead: 0, cacheWrite: 0 }, totalMicros: 4_250_000, agents: [{ id: "a", name: "Freddy", tokens: { total: 10_000, input: 9000, output: 1000, cacheRead: 0, cacheWrite: 0 }, costMicros: 4_250_000, share: 1, engagement: false }], projects: [] },
    });
    expect(await screen.findByText("$4.25")).toBeTruthy();
    expect(screen.getByText(/spent through Boss Man on Ollama Cloud/)).toBeTruthy();
    // Cite the live price source from the shared table, not a hand-copied date, so updating the table can't slip past this test.
    expect(screen.getByText(new RegExp(OLLAMA_PRICE_SOURCE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeTruthy();
    // "Who used it" names Freddy, the agent on the plan. BOS-4144: it is a fold now, so open it by its summary first.
    const whoUsedIt = screen.getByText("Who used it").closest("summary")!;
    fireEvent.click(whoUsedIt);
    expect(await screen.findByText("Freddy")).toBeTruthy();
    // Nothing unpriced, so no "cost not counted" line.
    expect(screen.queryByText(/cost not counted/)).toBeNull();
  });
});
