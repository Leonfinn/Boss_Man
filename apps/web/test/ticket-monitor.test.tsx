// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Ticket } from "../src/pages/Ticket";
import { stubFetchByUrl } from "./stub-fetch";

Element.prototype.scrollIntoView = () => {};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

describe("Check again", () => {
  it("shows the countdown and note, and Edit saves the new time and note", async () => {
    const at = new Date(Date.now() + 50 * 60_000 + 30_000).toISOString();
    const ticket = { id: "t1", title: "Ship it", systemState: "in_progress", risk: "medium", repoUrl: null, defaultBranch: "main", landing: "merge", projectId: "p1", project: "App", companyId: "c1", assignee: "Engineer", assigneeAgentId: "a1", createdAt: at, lastActivityAt: at, monitorAt: at, monitorNote: "CI on the PR", monitorAttempts: 1, monitorMax: 5 };
    const puts: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/tickets/t1/monitor" && init?.method === "PUT") {
          puts.push(JSON.parse(init.body as string));
          return json({});
        }
        if (url === "/api/tickets/t1") return json(ticket);
        if (url.includes("/links")) return json({ waitsOn: [], blocks: [], blockedBy: [] });
        if (url.includes("/features")) return json({ features: [] });
        if (url.endsWith("/artifacts") || url.endsWith("/reviews") || url.includes("/runs") || url.includes("risk") || url.includes("objectives")) return json([]);
        if (url.includes("/messages")) return json({ live: null, items: [] });
        return json({});
      }),
    );
    render(<Ticket id="t1" companies={[company]} />);
    expect(await screen.findByText(/In 51m · .* · check 2 of 5/)).toBeTruthy();
    expect(screen.getByText("CI on the PR")).toBeTruthy();
    const row = within(screen.getByText("CI on the PR").closest("dd")!);
    fireEvent.click(row.getByText("Edit"));
    fireEvent.change(screen.getByLabelText("Check again at"), { target: { value: "2030-01-02T09:30" } });
    fireEvent.change(screen.getByLabelText("What to re-check"), { target: { value: "The deploy" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ at: new Date("2030-01-02T09:30").toISOString(), note: "The deploy" });
  });

  // BOS-3434: the row is drawn only when it has something in it; a blocked ticket with no booked check showed the
  // label "Check again" beside nothing.
  const bare = (systemState: string) => {
    const at = new Date().toISOString();
    const ticket = { id: "t1", title: "Ship it", systemState, risk: "low", projectId: "p1", project: "App", companyId: "c1", assignee: "Engineer", assigneeAgentId: "a1", createdAt: at, lastActivityAt: at, monitorAt: null, monitorNote: null, monitorAttempts: 0, monitorMax: 5, body: "Words", acceptanceCriteria: [] };
    stubFetchByUrl({
      "/api/tickets/t1": ticket,
      "/api/tickets/t1/links": { waitsOn: [], blocks: [], blockedBy: [] },
      "/api/tickets/t1/messages": { live: null, items: [] },
      "/api/tickets/t1/*": [],
      "/api/companies/c1/*": [],
      "/api/risk-tiers": [],
    });
    localStorage.setItem("bossman.ticket.workCollapsed", "0");
    render(<Ticket id="t1" companies={[company]} />);
  };

  it("leaves the row out on a blocked ticket with no booked check", async () => {
    bare("blocked");
    expect(await screen.findByText("Project")).toBeTruthy();
    expect(screen.queryByText("Check again")).toBeNull();
    expect(screen.queryByText("Schedule a check")).toBeNull();
  });

  it("still offers Schedule a check on an assigned in-progress ticket", async () => {
    bare("in_progress");
    expect(await screen.findByText("Schedule a check")).toBeTruthy();
    expect(screen.getByText("Check again").tagName).toBe("DT");
  });
});
