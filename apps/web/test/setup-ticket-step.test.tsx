// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Company, Project } from "../src/api";
import { clearAllDrafts } from "../src/drafts";
import { Setup } from "../src/pages/Setup";
import { stubFetchByUrl } from "./stub-fetch";

const company: Company = {
  id: "c1",
  name: "Harbour Studio",
  mission: "x",
  paused: false,
  agents: [{ id: "a1", name: "Priya", role: "ceo", companyId: "c1", agentKind: "claude", model: null, fundingSourceId: null, paused: false, starred: false, duty: null }],
};
const archived: Project = {
  id: "p0",
  companyId: "c1",
  name: "A old project",
  archivedAt: "2026-01-01T00:00:00.000Z",
  repoUrl: null,
  defaultBranch: "main",
  verifyCommand: null,
  deepVerifyCommand: null,
  landing: "merge",
  gitHost: null,
  gitApiBase: null,
  starred: false,
  ticketCostCapMicros: null,
  monthlyCapMicros: null,
};
const project: Project = { ...archived, id: "p1", name: "Studio 42", archivedAt: null };

function primaryButtons() {
  return [...document.querySelectorAll("button.primary")].map((b) => b.textContent?.trim());
}

function makeStub(opts: { ticketDone?: boolean } = {}) {
  let done = opts.ticketDone ?? false;
  const posts: Array<{ url: string; body: unknown }> = [];
  stubFetchByUrl({
    "/api/setup-progress": (_url, init) => (init?.method === "PUT" ? {} : { dismissed: false, step: 7, companyId: "c1" }),
    "/api/companies/c1/projects": [archived, project],
    "/api/companies/c1/setup-checklist": () => [{ id: "ticket", label: "Write a first ticket", done }],
    "/api/companies/c1/start-block": { items: [], noFunding: [] },
    "/api/projects/p1/tickets": (_url, init) => {
      posts.push({ url: "/api/projects/p1/tickets", body: JSON.parse(String(init?.body)) });
      done = true;
      return { id: "t1" };
    },
  });
  return { posts };
}

beforeEach(() => {
  localStorage.clear();
  clearAllDrafts();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("setup wizard first task step (BOS-5073)", () => {
  it("names the active project, explains the task and tick, and makes Skip for now the only main action when empty", async () => {
    makeStub();
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Studio 42")).toBeTruthy();
    expect(screen.getByText(/adds a task to the Board, in your project/)).toBeTruthy();
    expect(screen.getByText(/You can skip this and add tasks later from the Board/)).toBeTruthy();
    expect(screen.getByText(/leave this unticked, the task is added to the Board with nobody assigned/)).toBeTruthy();
    expect(screen.getByText(/Give it to Priya/)).toBeTruthy();
    expect(screen.queryByText(/A old project/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Add this task" })).toBeNull();
    expect(primaryButtons()).toEqual(["Skip for now"]);
  });

  it("makes Add this task the only main action while filled in, and sends the CEO only when ticked", async () => {
    const { posts } = makeStub();
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    const title = await screen.findByLabelText("Title");
    fireEvent.change(title, { target: { value: "Draft a proposal" } });
    expect(primaryButtons()).toEqual(["Add this task"]);
    expect(screen.getByRole("button", { name: "Add this task" })).toHaveProperty("disabled", false);

    fireEvent.click(screen.getByRole("checkbox", { name: /Give it to Priya/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add this task" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.url).toBe("/api/projects/p1/tickets");
    expect(posts[0]!.body).toEqual({ title: "Draft a proposal", body: null, assigneeAgentId: "a1" });

    await screen.findByRole("link", { name: "Open the task" });
    expect(primaryButtons()).toEqual(["Next: Before you go"]);
    expect(screen.getByText("Added to Studio 42.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Second task" } });
    fireEvent.click(screen.getByRole("button", { name: "Add this task" }));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]!.body).toEqual({ title: "Second task", body: null });
  });

  it("pressing Next with a filled-in task that was not added keeps the title, description and tick for Back", async () => {
    makeStub({ ticketDone: true });
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Keep this title" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Keep this description" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /Give it to Priya/ }));
    expect(primaryButtons()).toEqual(["Add this task"]);
    fireEvent.click(screen.getByRole("button", { name: "Next: Before you go" }));
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Before you go");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("First task");
    await waitFor(() => expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Keep this title"));
    await waitFor(() => expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("Keep this description"));
    expect((screen.getByRole("checkbox", { name: /Give it to Priya/ }) as HTMLInputElement).checked).toBe(true);
    expect(primaryButtons()).toEqual(["Add this task"]);
  });

  it("uses any CEO name and leaves out an assignee when the tick is off", async () => {
    const { posts } = makeStub();
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "No owner yet" } });
    fireEvent.click(screen.getByRole("button", { name: "Add this task" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body).toEqual({ title: "No owner yet", body: null });
  });
});
