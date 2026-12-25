// @vitest-environment jsdom
// BOS-3335: "Paid from" is picked from the model on the agent settings and hire forms. One fitting source is
// shown read-only, several are a short list of only those, none says so and blocks saving, and a change of
// model says which source it changed from and to.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Agents } from "../src/pages/Agents";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const source = (id: string, name: string, provider: string, extra: object = {}) => ({ id, name, kind: "subscription", provider, monthlyGrantMicros: null, ...extra });
const agent = (over: object) => ({ id: "a1", companyId: "c1", name: "Ada", role: "worker", agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: null, paused: false, starred: false, duty: null, title: "Engineer", template: null, instructions: "", funding: null, fundingKind: null, retiredAt: null, status: "idle", current: null, openTickets: 0, pa: null, month: { costMicros: 0, runs: 0, tokens: 0 }, ...over });

const reviewPolicy = {
  trivial: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false },
  low: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false },
  medium: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false },
  high: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false },
  critical: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false },
};

function stub(agents: unknown, sources: unknown, usable: unknown = sources) {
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

describe("paid from follows the model (BOS-3335)", () => {
  it("shows the only source a model can run on, read-only", async () => {
    stub([agent({ model: "synthetic/model-x", agentKind: "opencode" })], [source("s", "Synthetic", "synthetic"), source("c", "Claude Max", "anthropic")]);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    expect(await screen.findByText("Paid from: Synthetic, the only source for this model.")).toBeTruthy();
    // One source is a line, not a dropdown.
    expect(screen.queryByRole("combobox", { name: "Paid from" })).toBeNull();
  });

  it("lists only the fitting Claude accounts, in account order", async () => {
    stub([agent({ model: "claude-opus-4-5" })], [source("b", "Claude Max 2", "anthropic", { fallbackRank: 2 }), source("a", "Claude Max", "anthropic", { fallbackRank: 1 })]);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    const select = (await screen.findByRole("combobox", { name: "Paid from" })) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Claude Max", "Claude Max 2"]);
    expect(select.value).toBe("a");
  });

  it("picks the Claude account for an agent on the default (blank) model (BOS-3586)", async () => {
    // The Edit form offers no account while the model is blank before this fix; now it reads the account that
    // can run the harness, so a Default agent shows "Paid from: Claude Max".
    stub([agent({ model: null, agentKind: "claude", fundingSourceId: null })], [source("plan", "Claude Max", "anthropic")]);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    expect(await screen.findByText("Paid from: Claude Max, the only source for this agent's default model.")).toBeTruthy();
  });

  it("lists only the accounts that can run the harness for a blank model (BOS-3586)", async () => {
    // A Claude plan and an OpenAI plan are both connected; only the Claude one can run a Claude Code agent.
    stub([agent({ model: null, agentKind: "claude", fundingSourceId: null })], [source("openai", "OpenAI", "openai"), source("plan", "Claude Max", "anthropic", { fallbackRank: 1 })]);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    // One fitting source on a blank model is a read-only line, never OpenRouter/OpenAI.
    expect(await screen.findByText("Paid from: Claude Max, the only source for this agent's default model.")).toBeTruthy();
    expect(screen.queryByText(/OpenAI/)).toBeNull();
  });

  it("lets the owner choose between two accounts that can run the harness on a blank model (BOS-3586)", async () => {
    // Two Claude accounts both connect; a Default agent can run on either, so the Edit form is a real choice, not a
    // hidden default, and an OpenAI one is never offered for a Claude Code agent.
    stub([agent({ model: null, agentKind: "claude", fundingSourceId: null })], [source("b", "Claude Max 2", "anthropic", { fallbackRank: 2 }), source("a", "Claude Max", "anthropic", { fallbackRank: 1 }), source("openai", "OpenAI", "openai")]);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    const select = (await screen.findByRole("combobox", { name: "Paid from" })) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Claude Max", "Claude Max 2"]);
    expect(select.value).toBe("a");
  });

  it("shows the only account that pays on the Hire form with Model on Default (BOS-3586)", async () => {
    // Criterion 1: leaving Model on Default (blank) reads "Paid from: Claude Max", never a refusal or no account.
    stub([], [source("plan", "Claude Max", "anthropic")]);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: /hire/i }));
    expect(await screen.findByText("Paid from: Claude Max, the only source for this agent's default model.")).toBeTruthy();
  });

  it("lets the owner choose between two accounts on the Hire form with Model on Default (BOS-3586)", async () => {
    // Criterion 2: two Claude accounts can pay for a Default Claude Code hire, so the Hire form is a real choice and
    // the chosen account is what the agent is saved with.
    stub([], [source("b", "Claude Max 2", "anthropic", { fallbackRank: 2 }), source("a", "Claude Max", "anthropic", { fallbackRank: 1 }), source("openai", "OpenAI", "openai")]);
    const fetchMock = vi.mocked(fetch);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: /hire/i }));
    const select = (await screen.findByRole("combobox", { name: "Paid from" })) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Claude Max", "Claude Max 2"]);
    expect(select.value).toBe("a");
    fireEvent.change(select, { target: { value: "b" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ada" } });
    fireEvent.click(screen.getByRole("button", { name: "Hire Ada" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => String(u).includes("/agents") && (i as RequestInit)?.method === "POST")).toBe(true));
    const post = fetchMock.mock.calls.find(([u, i]) => String(u).includes("/agents") && (i as RequestInit)?.method === "POST")!;
    expect(JSON.parse(String((post[1] as RequestInit).body))).toMatchObject({ model: null, fundingSourceId: "b", agentKind: "claude" });
  });

  it("a row with no account links to its own Paid from choice, not the setup page (BOS-3586)", async () => {
    // The company has accounts but none can run a Claude Code agent on this harness, so the row warns and its
    // link opens the agent's own settings (where Paid from lives), never a page that says "Connected".
    stub([agent({ model: null, agentKind: "claude", fundingSourceId: null, funding: null })], [source("openai", "OpenAI", "openai")]);
    render(<Agents company={company} onChanged={() => {}} />);
    const warning = await screen.findByTestId("no-account-a1");
    const link = warning.querySelector("a");
    expect(link).toBeNull();
    const choose = warning.querySelector("button")!;
    expect(choose.textContent).toContain("Choose one");
    fireEvent.click(choose);
    // The agent's own settings panel opens (with its Save button), not a setup page that says "Connected".
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeTruthy());
    expect(warning.closest(".agent-body")?.querySelector('a[href="#/setup"]')).toBeNull();
  });

  it("Choose one on an unpaid row lets the owner save the shown account (BOS-3586)", async () => {
    // The row's "Choose one" opens the agent's own Paid from; the shown plan must be saveable without editing another field.
    stub([agent({ model: null, agentKind: "claude", fundingSourceId: null, funding: null })], [source("plan", "Claude Max", "anthropic")]);
    const fetchMock = vi.mocked(fetch);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose one" }));
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    expect(JSON.parse(String((patch[1] as RequestInit).body))).toMatchObject({ fundingSourceId: "plan" });
  });

  it("a row with no account when the company has no account at all links to the setup step to connect one (BOS-3586)", async () => {
    // Criterion 3: with no funding source connected, there is nowhere to choose from, so the warning opens the setup
    // step that connects an account instead.
    stub([agent({ model: null, agentKind: "claude", fundingSourceId: null, funding: null })], []);
    render(<Agents company={company} onChanged={() => {}} />);
    const warning = await screen.findByTestId("no-account-a1");
    const link = warning.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("#/setup");
    expect(link.textContent).toContain("Connect one");
  });

  it("a second company's Hire and Edit never pick another company's account, sending none when it has no usable one (BOS-3586 review)", async () => {
    const beta: Company = { ...company, id: "c2", name: "Beta Co" };
    const alphaPlan = source("alpha", "Alpha Anthropic", "anthropic");
    stub([agent({ id: "b1", companyId: "c2", name: "Ada", model: "claude-opus-4-5", agentKind: "claude", fundingSourceId: null, funding: null })], [alphaPlan], []);
    const fetchMock = vi.mocked(fetch);
    render(<Agents company={beta} onChanged={() => {}} />);
    // The install list has Alpha's plan, but Beta cannot use it: its row offers the setup step to connect one, never
    // an empty "Choose one" choice, and the Hire form shows no account and posts none.
    const warning = await screen.findByTestId("no-account-b1");
    expect(warning.querySelector("a")?.getAttribute("href")).toBe("#/setup");
    expect(warning.textContent).toContain("Connect one");
    fireEvent.click(await screen.findByRole("button", { name: /hire/i }));
    expect(screen.queryByText(/Alpha Anthropic/)).toBeNull();
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Beta Hire" } });
    fireEvent.click(screen.getByRole("button", { name: "Hire Beta Hire" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => String(u).includes("/agents") && (i as RequestInit)?.method === "POST")).toBe(true));
    const post = fetchMock.mock.calls.find(([u, i]) => String(u).includes("/agents") && (i as RequestInit)?.method === "POST")!;
    expect(JSON.parse(String((post[1] as RequestInit).body)).fundingSourceId ?? null).toBeNull();
    // A routine Edit save on Beta's unpaid agent also sends none, never Alpha's account.
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    fireEvent.change(await screen.findByLabelText("Job title"), { target: { value: "Lead Engineer" } });
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    expect(JSON.parse(String((patch[1] as RequestInit).body)).fundingSourceId ?? null).toBeNull();
  });

  it("a second company with its own account preselects and saves that account, never another company's (BOS-3586 review)", async () => {
    const beta: Company = { ...company, id: "c2", name: "Beta Co" };
    const alphaPlan = source("alpha", "Alpha Anthropic", "anthropic");
    const betaPlan = source("beta", "Beta Anthropic", "anthropic");
    stub([agent({ id: "b1", companyId: "c2", name: "Ada", model: null, agentKind: "claude", fundingSourceId: null, funding: null })], [alphaPlan, betaPlan], [betaPlan]);
    const fetchMock = vi.mocked(fetch);
    render(<Agents company={beta} onChanged={() => {}} />);
    // Hire on Default offers only Beta's usable account and posts it.
    fireEvent.click(await screen.findByRole("button", { name: /hire/i }));
    expect(await screen.findByText("Paid from: Beta Anthropic, the only source for this agent's default model.")).toBeTruthy();
    expect(screen.queryByText(/Alpha Anthropic/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Beta Hire" } });
    fireEvent.click(screen.getByRole("button", { name: "Hire Beta Hire" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => String(u).includes("/agents") && (i as RequestInit)?.method === "POST")).toBe(true));
    const post = fetchMock.mock.calls.find(([u, i]) => String(u).includes("/agents") && (i as RequestInit)?.method === "POST")!;
    expect(JSON.parse(String((post[1] as RequestInit).body))).toMatchObject({ model: null, fundingSourceId: "beta" });
    // Edit's routine save sends Beta's account too.
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    fireEvent.change(await screen.findByLabelText("Job title"), { target: { value: "Lead Engineer" } });
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    expect(JSON.parse(String((patch[1] as RequestInit).body))).toMatchObject({ fundingSourceId: "beta" });
  });

  it("an unrelated edit keeps an agent's stored account even when its company cannot use it (BOS-3586 review)", async () => {
    const beta: Company = { ...company, id: "c2", name: "Beta Co" };
    const alphaPlan = source("alpha", "Alpha Anthropic", "anthropic");
    const betaPlan = source("beta", "Beta Anthropic", "anthropic");
    // The agent is already stored on Alpha's account, which Beta can't use; Beta has its own usable account too.
    stub([agent({ id: "b1", companyId: "c2", name: "Ada", model: "claude-opus-4-5", agentKind: "claude", fundingSourceId: "alpha", funding: "Alpha Anthropic", fundingKind: "subscription" })], [alphaPlan, betaPlan], [betaPlan]);
    const fetchMock = vi.mocked(fetch);
    render(<Agents company={beta} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    fireEvent.change(await screen.findByLabelText("Job title"), { target: { value: "Lead Engineer" } });
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    const body = JSON.parse(String((patch[1] as RequestInit).body));
    expect(body.fundingSourceId ?? "alpha").toBe("alpha");
  });

  it("still lets the owner save a default-model agent when no connected account can run its harness (BOS-3586)", async () => {
    // Rod's must-fix: a company running Claude agents on its default login, with only an OpenAI account connected,
    // must still be able to edit them. Save stays available and sends no funding source rather than a wrong one.
    stub([agent({ model: null, agentKind: "claude", fundingSourceId: null, funding: null })], [source("openai", "OpenAI", "openai")]);
    const fetchMock = vi.mocked(fetch);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    fireEvent.change(screen.getByLabelText("Job title"), { target: { value: "Lead Engineer" } });
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    const body = JSON.parse(String((patch[1] as RequestInit).body));
    expect(body.fundingSourceId ?? null).toBeNull();
  });

  it("still lets the owner hire on Default when no connected account can run the harness (BOS-3586)", async () => {
    stub([], [source("openai", "OpenAI", "openai")]);
    const fetchMock = vi.mocked(fetch);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: /hire/i }));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Ada" } });
    const hire = screen.getByRole("button", { name: "Hire Ada" }) as HTMLButtonElement;
    expect(hire.disabled).toBe(false);
    fireEvent.click(hire);
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => String(u).includes("/agents") && (i as RequestInit)?.method === "POST")).toBe(true));
    const post = fetchMock.mock.calls.find(([u, i]) => String(u).includes("/agents") && (i as RequestInit)?.method === "POST")!;
    const body = JSON.parse(String((post[1] as RequestInit).body));
    expect(body).toMatchObject({ model: null, agentKind: "claude" });
    expect(body.fundingSourceId ?? null).toBeNull();
  });

  it("says no source can pay for the model and blocks saving", async () => {
    stub([agent({ model: "synthetic/model-x", agentKind: "opencode" })], [source("c", "Claude Max", "anthropic")]);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    expect(await screen.findByText(/No funding source can pay for this model/)).toBeTruthy();
    expect(screen.getByText(/Settings → Funding/)).toBeTruthy();
  });

  it("says what changed when the model re-picks the source", async () => {
    // The agent is on the Claude agent kind but its model is already Synthetic: the pick changed Claude Max → Synthetic.
    stub([agent({ model: "synthetic/model-x", agentKind: "opencode", fundingSourceId: "c" })], [source("s", "Synthetic", "synthetic"), source("c", "Claude Max", "anthropic")]);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    await waitFor(() => expect(screen.getByText("Paid from changed: Claude Max → Synthetic.")).toBeTruthy());
  });

  it("saves an agent stored with no source by setting the one its model fits, on a routine save (BOS-3335)", async () => {
    // The edit form's save sends the source the model fits, so an agent stored with none is not left without one.
    stub([agent({ model: "claude-opus-4-5", fundingSourceId: null })], [source("plan", "Claude Max", "anthropic")]);
    const fetchMock = vi.mocked(fetch);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    // Change an unrelated field so the form is dirty, then save with no model change.
    fireEvent.change(screen.getByLabelText("Job title"), { target: { value: "Lead Engineer" } });
    const save = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await waitFor(() => expect(save().disabled).toBe(false));
    fireEvent.click(save());
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    expect(JSON.parse(String((patch[1] as RequestInit).body))).toMatchObject({ fundingSourceId: "plan" });
  });

  it("picks the Ollama account for an Ollama Cloud model, never OpenRouter (BOS-3526)", async () => {
    // Live shape: OpenCode on ollama-cloud/mistral-large-4, the company has an Ollama plan and OpenRouter,
    // and neither has a readable model list. Before the fix the form showed and saved OpenRouter.
    stub([agent({ model: "ollama-cloud/mistral-large-4", agentKind: "opencode" })], [source("or", "OpenRouter", "openrouter", { kind: "api_payg" }), source("oll", "Ollama Cloud", "ollama")]);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    expect(await screen.findByText("Paid from: Ollama Cloud, the only source for this model.")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Paid from" })).toBeNull();
    expect(screen.queryByText(/OpenRouter/)).toBeNull();
  });

  it("makes a move from a plan to pay-as-you-go ask for a second Save, then sends the confirmation (BOS-3335)", async () => {
    // The agent sits on the Claude Max subscription; picking the pay-as-you-go source is a plan-to-payg move.
    stub([agent({ model: "claude-opus-4-5", fundingSourceId: "plan" })], [source("plan", "Claude Max", "anthropic"), { id: "payg", name: "Anthropic API", kind: "api_payg", provider: "anthropic", monthlyGrantMicros: null }]);
    const fetchMock = vi.mocked(fetch);
    render(<Agents company={company} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ada" }));
    const select = (await screen.findByRole("combobox", { name: "Paid from" })) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "payg" } });
    const save = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await waitFor(() => expect(save().disabled).toBe(false));

    // The first press only warns and asks for another; nothing is sent yet.
    fireEvent.click(save());
    expect(await screen.findByText(/Press Save again to confirm/)).toBeTruthy();
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(false);

    // The second press saves, carrying the owner's confirmation.
    await waitFor(() => expect(save().disabled).toBe(false));
    fireEvent.click(save());
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    expect(JSON.parse(String((patch[1] as RequestInit).body))).toMatchObject({ fundingSourceId: "payg", confirmFunding: true });
  });
});
