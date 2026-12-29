// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WATCHDOG } from "@boss-man/shared";
import type { Agent, Company } from "../src/api";
import { Watchdog } from "../src/pages/Settings";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const agent = (id: string, name: string, over: Partial<Agent> = {}): Agent => ({ id, companyId: "c1", name, role: "worker", agentKind: "claude", model: null, fundingSourceId: null, paused: false, starred: false, duty: null, ...over });
const company: Company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, agents: [agent("ceo", "CEO", { role: "ceo" }), agent("sm", "Scrum Master"), agent("wiki", "Wiki Maintainer", { duty: "wiki" })] };
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const status = (over: Record<string, unknown> = {}) => ({ settings: DEFAULT_WATCHDOG, scrumMaster: null, lastSweepAt: null, trippedAt: null, trippedReason: null, openFlags: 0, ...over });

function stub(first: unknown, backtest?: unknown) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return json(url.includes("backtest") ? backtest : first);
    }),
  );
  return calls;
}

describe("watchdog settings (BOS-58)", () => {
  it("shows a loader while loading and an alert when the load fails (BOS-2152)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "server down" }), { status: 500, headers: { "content-type": "application/json" } })));
    render(<Watchdog company={company} />);
    // The loader's words appear after a second; its role=status mark is mounted at once.
    expect(screen.getByRole("status")).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("is off by default; picking a Scrum Master and switching on sends the limits too", async () => {
    // BOS-762 made it on for a new company; this test covers a company that has it switched off.
    const calls = stub(status({ settings: { ...DEFAULT_WATCHDOG, enabled: false } }));
    render(<Watchdog company={company} />);
    expect(await screen.findByText("Off.")).toBeTruthy();
    // The CEO and agents with another standing job can't be the Scrum Master.
    const options = [...(screen.getByLabelText("Scrum Master") as HTMLSelectElement).options].map((o) => o.textContent);
    expect(options).toEqual(["Nobody", "Scrum Master"]);
    fireEvent.change(screen.getByLabelText("Scrum Master"), { target: { value: "sm" } });
    fireEvent.change(screen.getByLabelText("No movement in progress"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch on" }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toBeTruthy());
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ url: "/api/companies/c1/watchdog", body: { enabled: true, scrumMasterAgentId: "sm", inProgressHours: 3, reviewHours: 2, blockedHours: 8 } });
  });

  it("switches on, and back on after a trip, with nobody picked as Scrum Master (BOS-5038)", async () => {
    for (const [over, name] of [[{}, "Switch on"], [{ trippedAt: "2026-10-26T10:00:00Z", trippedReason: "it reached its hourly limit" }, "Switch back on"]] as const) {
      const calls = stub(status({ settings: { ...DEFAULT_WATCHDOG, enabled: false }, ...over }));
      render(<Watchdog company={company} />);
      const button = (await screen.findByRole("button", { name })) as HTMLButtonElement;
      expect((screen.getByLabelText("Scrum Master") as HTMLSelectElement).value).toBe("");
      expect(button.disabled).toBe(false);
      fireEvent.click(button);
      await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toBeTruthy());
      expect(calls.find((c) => c.method === "PATCH")!.body).toMatchObject({ enabled: true, scrumMasterAgentId: null });
      cleanup();
    }
  });

  it("checks the numbers before saving and names the bad box in plain words (BOS-2163)", async () => {
    const calls = stub(status({ settings: { ...DEFAULT_WATCHDOG, enabled: false } }));
    render(<Watchdog company={company} />);
    await screen.findByText("Off.");
    fireEvent.change(screen.getByLabelText("Scrum Master"), { target: { value: "sm" } });
    fireEvent.change(screen.getByLabelText("Unassigned work"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("Review loop after more than"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText(/Most Scrum Master runs per hour/), { target: { value: "2.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch on" }));
    expect(await screen.findByText('"Unassigned work" must be from 1 to 1440 minutes.')).toBeTruthy();
    expect(screen.getByText('Type a number for "Review loop after more than".')).toBeTruthy();
    expect(screen.getByText(/must be a whole number, from 1 to 30 runs/)).toBeTruthy();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect((screen.getByLabelText("Unassigned work") as HTMLInputElement).getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(screen.getByLabelText("Unassigned work"), { target: { value: "20" } });
    expect(screen.queryByText('"Unassigned work" must be from 1 to 1440 minutes.')).toBeNull();
  });

  it("maps a server 422 back to the box label", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(init?.method ?? "GET");
        if (init?.method === "PATCH") return new Response(JSON.stringify({ error: "watchdog", message: "alertMinutes: Number must be greater than or equal to 5" }), { status: 422, headers: { "content-type": "application/json" } });
        return json(status());
      }),
    );
    render(<Watchdog company={company} />);
    await screen.findByText(/On\./);
    fireEvent.click(screen.getByRole("button", { name: "Switch off" }));
    expect(await screen.findByText(/"Move an alert up a level after" must be a whole number from 5 to 1440 minutes/)).toBeTruthy();
  });

  it("ticks record only in Settings and PATCHes just that setting (BOS-166)", async () => {
    const calls = stub(status({ settings: { ...DEFAULT_WATCHDOG, enabled: true }, scrumMaster: { id: "sm", name: "Scrum Master", paused: false } }));
    render(<Watchdog company={company} />);
    const box = (await screen.findByLabelText(/record only/i)) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toBeTruthy());
    expect(calls.find((c) => c.method === "PATCH")!.body).toMatchObject({ recordOnly: true });
  });

  it("shows when it tripped its cap, and offers to switch it back on", async () => {
    stub(status({ settings: { ...DEFAULT_WATCHDOG, enabled: false }, scrumMaster: { id: "sm", name: "Scrum Master", paused: false }, trippedAt: "2026-10-26T10:00:00Z", trippedReason: "it would have woken the Scrum Master more than 4 times in an hour" }));
    render(<Watchdog company={company} />);
    expect(await screen.findByText(/Switched itself off .*more than 4 times in an hour/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch back on" })).toBeTruthy();
  });

  it("tests the rules on past days and lists what it would have flagged", async () => {
    stub(status({ settings: { ...DEFAULT_WATCHDOG, enabled: true }, scrumMaster: { id: "sm", name: "Scrum Master", paused: false }, lastSweepAt: "2026-10-26T10:00:00Z", openFlags: 2 }), {
      from: "2026-10-12T00:00:00Z",
      to: "2026-10-26T00:00:00Z",
      flags: [{ ticketId: "t1", ref: "BOS-26", title: "Design the filter bar", rule: "unassigned", firstAt: "2026-10-25T12:00:00Z", handOffs: 1, verdict: "cleared later" }],
      scrumMasterWakes: 1,
      busiestHourWakes: 1,
      wouldTripCap: false,
      caveats: ["History is approximate."],
    });
    render(<Watchdog company={company} />);
    expect(await screen.findByText(/On\. Last check .* 2 open issues\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Run the test" }));
    expect(await screen.findByText(/Over the past 48 hours it would have raised 1 flag and woken the Scrum Master 1 time/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "BOS-26" })).toBeTruthy();
    expect(screen.getAllByText("nobody is assigned").length).toBe(2);
    expect(screen.getByText("History is approximate.")).toBeTruthy();
  });

  it("shows a failed test request under the button and stays usable", async () => {
    const first = status({ settings: { ...DEFAULT_WATCHDOG, enabled: true }, scrumMaster: { id: "sm", name: "Scrum Master", paused: false } });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("backtest") ? new Response(JSON.stringify({ error: "The test failed" }), { status: 500, headers: { "content-type": "application/json" } }) : json(first))));
    render(<Watchdog company={company} />);
    await screen.findByText(/On\./);
    fireEvent.click(screen.getByRole("button", { name: "Run the test" }));
    expect((await screen.findAllByRole("alert")).length).toBeGreaterThan(0);
    expect((screen.getByRole("button", { name: "Run the test" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("tests over 7 days, counts per problem, and hides the ones that cleared by themselves", async () => {
    const flag = (id: string, rule: string, verdict: string) => ({ ticketId: id, ref: `BOS-${id}`, title: `Ticket ${id}`, rule, firstAt: "2026-10-25T12:00:00Z", handOffs: 1, verdict });
    const calls = stub(status({ settings: { ...DEFAULT_WATCHDOG, enabled: true }, scrumMaster: { id: "sm", name: "Scrum Master", paused: false } }), {
      from: "2026-10-19T00:00:00Z",
      to: "2026-10-26T00:00:00Z",
      flags: [flag("1", "unassigned", "cleared within 30 min"), flag("2", "unassigned", "cleared later"), flag("3", "unassigned", "cleared within 30 min"), flag("4", "stale_in_progress", "still open")],
      scrumMasterWakes: 2,
      busiestHourWakes: 1,
      wouldTripCap: false,
      caveats: [],
    });
    render(<Watchdog company={company} />);
    await screen.findByText(/On\./);
    fireEvent.change(screen.getByLabelText("Test the rules against"), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: "Run the test" }));
    expect(await screen.findByText(/Over the past 7 days it would have raised 4 flags/)).toBeTruthy();
    expect(calls.some((c) => c.url.endsWith("/watchdog/backtest?days=7"))).toBe(true);
    const items = [...screen.getByRole("list", { name: "Flags by problem" }).querySelectorAll("li")].map((li) => li.textContent);
    expect(items[0]).toMatch(/nobody is assigned.*: 3 flags, 2 cleared by themselves within 30 minutes/);
    expect(items[1]).toMatch(/: 1 flag, 0 cleared/);
    expect(screen.getAllByRole("link")).toHaveLength(4);
    fireEvent.click(screen.getByLabelText("Hide ones that cleared by themselves"));
    expect(screen.getAllByRole("link").map((a) => a.textContent)).toEqual(["BOS-2", "BOS-4"]);
    // The counts above don't change.
    expect(screen.getByRole("list", { name: "Flags by problem" }).querySelectorAll("li")[0]!.textContent).toMatch(/3 flags, 2 cleared/);
  });
});
