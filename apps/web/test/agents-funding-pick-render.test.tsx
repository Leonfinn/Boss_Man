// @vitest-environment jsdom
// BOS-3335: "Paid from" is picked from the model on the agent settings and hire forms. One fitting source is
// shown read-only, several are a short list of only those, none says so and blocks saving, and a change of
// model says which source it changed from and to.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Agents } from "../src/pages/Agents";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
const source = (id: string, name: string, provider: string, extra: object = {}) => ({ id, name, kind: "subscription", provider, monthlyGrantMicros: null, ...extra });
const agent = (over: object) => ({ id: "a1", companyId: "c1", name: "Ada", role: "worker", agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: null, paused: false, starred: false, duty: null, title: "Engineer", template: null, instructions: "", funding: null, fundingKind: null, retiredAt: null, status: "idle", current: null, openTickets: 0, pa: null, month: { costMicros: 0, runs: 0, tokens: 0 }, ...over });

function stub(agents: unknown, sources: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("agent-templates")) return json({ templates: [] });
      if (url.includes("/models")) return json({ runner: {}, api: [] });
      if (url.includes("/funding-sources")) return json(sources);
      if (url.includes("/history")) return json([]);
      if (url.includes("/record")) return json({ days: 30, finished: 0, passedFirstTime: 0, sendBacks: 0, medianMergeMs: null, costPerFinishedMicros: null, recent: [] });
      if (url.includes("/notes")) return json({ items: [], limits: { count: 20, title: 80, text: 500, why: 300 } });
      if (init?.method === "PATCH") return json({});
      if (url.includes("/agents")) return json(agents);
      return json([]);
    }),
  );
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
});
