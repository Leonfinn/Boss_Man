// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Ticket } from "../src/pages/Ticket";

Element.prototype.scrollIntoView = () => {};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const at = new Date().toISOString();
const base = { id: "t1", title: "Ship it", risk: "low", projectId: "p1", project: "App", companyId: "c1", assignee: "Engineer", assigneeAgentId: "a1", createdAt: at, lastActivityAt: at, monitorAttempts: 0, monitorMax: 5, body: "d", acceptanceCriteria: [] };

/** Render the ticket page; `onMove` answers POST /api/tickets/t1/state. */
async function show(ticket: Record<string, unknown>, onMove: () => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/tickets/t1/state" && init?.method === "POST") return onMove();
      if (url === "/api/tickets/t1") return json(ticket);
      if (url.includes("/links")) return json({ waitsOn: [], blocks: [], blockedBy: [] });
      if (url.includes("/features")) return json({ features: [] });
      if (url.endsWith("/artifacts") || url.endsWith("/reviews") || url.includes("/runs") || url.includes("risk") || url.includes("objectives")) return json([]);
      if (url.includes("/messages")) return json({ live: null, items: [] });
      return json({});
    }),
  );
  render(<Ticket id="t1" companies={[company]} />);
  // The Work panel starts folded at jsdom's window width; open it so the Status menu is on screen.
  const reveal = await screen.findByRole("button", { name: "Show" });
  fireEvent.click(reveal);
  await screen.findByLabelText("Change status");
}

/** The menu's options, by label: whether each is offered (not disabled). */
const menu = () => {
  const select = screen.getByLabelText("Change status") as HTMLSelectElement;
  return Object.fromEntries([...select.options].map((o) => [o.textContent, o.disabled]));
};

describe("the Status menu leaves out moves the server refuses (BOS-3158)", () => {
  it("greys Blocked on a merged task, but keeps Watching (when it is not already in it)", async () => {
    // A merged task still in Blocked (before the sweep moves it): Blocked is greyed for the rule, Watching is offered.
    await show({ ...base, systemState: "blocked", mergeCommit: "abc1234", acceptanceCriteria: [{ text: "A week of real use", after: "merge" }] }, () => json({}));
    expect(menu()["Blocked"]).toBe(true);
    expect(menu()["Watching"]).toBe(false);
  });

  it("greys Watching on a task that is not merged with checks to report, and keeps Blocked", async () => {
    await show({ ...base, systemState: "review" }, () => json({}));
    expect(menu()["Watching"]).toBe(true);
    expect(menu()["Blocked"]).toBe(false);
  });

  it("greys Blocked on a check ticket whose build merged (stored as Watching)", async () => {
    await show({ ...base, systemState: "watching" }, () => json({}));
    expect(menu()["Watching"]).toBe(true); // greyed because it is the current state
    expect(menu()["Blocked"]).toBe(true);
  });

  it("says why the greyed move is greyed, in plain words", async () => {
    await show({ ...base, systemState: "review" }, () => json({}));
    const note = screen.getByTestId("refused-moves");
    expect(note.textContent).toContain("Watching is greyed out");
    expect(note.textContent).not.toMatch(/DR-\d+/);
  });
});

describe("a refused move shows beside the menu in plain words (BOS-3158)", () => {
  it("strips the internal record number and puts the line by the Status menu", async () => {
    const refusal = "Watching is only for merged work with after-merge checks still to report, or a check of a merged build; this ticket is neither (DR-080).";
    await show({ ...base, systemState: "in_progress" }, () => json({ error: "invalid_state", message: refusal }, 422));
    fireEvent.change(screen.getByLabelText("Change status"), { target: { value: "blocked" } });
    fireEvent.click(await screen.findByRole("button", { name: "Block" }));
    const line = await screen.findByTestId("move-refusal");
    expect(line.textContent).toContain("Watching is only for merged work");
    expect(line.textContent).not.toMatch(/DR-\d+/);
    // It sits in the Status row, beside the menu.
    const row = screen.getByLabelText("Change status").closest("dd")!;
    await waitFor(() => expect(row.contains(line)).toBe(true));
  });
});
