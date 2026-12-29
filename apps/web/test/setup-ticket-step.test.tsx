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

function makeStub(opts: { ticketDone?: boolean; projects?: Project[]; fail?: string; company?: Company } = {}) {
  let done = opts.ticketDone ?? false;
  const co = opts.company ?? company;
  const posts: Array<{ url: string; body: unknown }> = [];
  stubFetchByUrl({
    "/api/setup-progress": (_url: string, init?: RequestInit) => (init?.method === "PUT" ? {} : { dismissed: false, step: 7, companyId: co.id }),
    [`/api/companies/${co.id}/projects`]: opts.projects ?? [archived, project],
    [`/api/companies/${co.id}/setup-checklist`]: () => [{ id: "ticket", label: "Write a first ticket", done }],
    [`/api/companies/${co.id}/start-block`]: { items: [], noFunding: [] },
    "/api/projects/p1/tickets": (_url: string, init?: RequestInit) => {
      posts.push({ url: "/api/projects/p1/tickets", body: JSON.parse(String(init?.body)) });
      if (opts.fail) return new Response(JSON.stringify({ message: opts.fail }), { status: 409, headers: { "content-type": "application/json" } });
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
    expect(await screen.findByText("If you leave this unticked, the task waits on the Board until you give it to someone.")).toBeTruthy();
    expect(await screen.findByText("Give it to Priya now. They start within a minute or so, if they are free.")).toBeTruthy();
    expect(screen.queryByText(/A old project/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Add this task" })).toBeNull();
    expect(primaryButtons()).toEqual(["Skip for now"]);

    fireEvent.click(screen.getByRole("checkbox", { name: /Give it to Priya/ }));
    expect(screen.getByText("Priya reads the task, plans it and gets it going.")).toBeTruthy();
    expect(screen.queryByText("If you leave this unticked, the task waits on the Board until you give it to someone.")).toBeNull();
  });

  it("makes Add this task the only main action while filled in, and sends the CEO only when ticked", async () => {
    const { posts } = makeStub();
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    const title = await screen.findByLabelText("Title");
    fireEvent.change(title, { target: { value: "Draft a proposal" } });
    expect(primaryButtons()).toEqual(["Add this task"]);
    expect(screen.getByRole("button", { name: "Add this task" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "Next without adding it" })).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: /Give it to Priya/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add this task" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.url).toBe("/api/projects/p1/tickets");
    expect(posts[0]!.body).toEqual({ title: "Draft a proposal", body: null, assigneeAgentId: "a1" });

    await screen.findByRole("link", { name: "Open the task" });
    expect(primaryButtons()).toEqual(["Next: Before you go"]);
    expect(screen.getByText("Added to Studio 42 and given to Priya.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Second task" } });
    expect(screen.queryByText("Added to Studio 42 and given to Priya.")).toBeNull();
    expect(primaryButtons()).toEqual(["Add this task"]);
    expect(screen.getByRole("button", { name: "Next without adding it" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add this task" }));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]!.body).toEqual({ title: "Second task", body: null });
    await waitFor(() => expect(screen.getByText("Added to Studio 42. Nobody has it yet: open it and choose who should do it.")).toBeTruthy());
  });

  it("pressing Next with a filled-in task that was not added keeps the title, description and tick for Back and says it was not added", async () => {
    makeStub({ ticketDone: true });
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Keep this title" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Keep this description" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /Give it to Priya/ }));
    expect(primaryButtons()).toEqual(["Add this task"]);
    expect(screen.queryByText(/You haven't added this task yet/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next without adding it" }));
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Before you go");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("First task");
    await waitFor(() => expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Keep this title"));
    await waitFor(() => expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("Keep this description"));
    expect((screen.getByRole("checkbox", { name: /Give it to Priya/ }) as HTMLInputElement).checked).toBe(true);
    expect(primaryButtons()).toEqual(["Add this task"]);
    expect(screen.getByText('You haven\'t added this task yet. Press "Add this task" to put it on the Board.')).toBeTruthy();
  });

  it("says what is missing when only a description is typed and keeps Add this task greyed out", async () => {
    makeStub();
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Description"), { target: { value: "A description with no title" } });
    expect(screen.getByText("Give the task a title first.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add this task" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Next without adding it" })).toBeTruthy();
    expect(primaryButtons()).toEqual(["Add this task"]);
    fireEvent.click(screen.getByRole("button", { name: "Next without adding it" }));
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));
    expect(await screen.findByText("You haven't added this task yet.")).toBeTruthy();
    expect(screen.queryByText(/Press "Add this task"/)).toBeNull();
  });

  it("gives the full added line with any CEO name and leaves out an assignee when the tick is off", async () => {
    const renamed: Company = { ...company, agents: [{ ...company.agents[0]!, name: "Maeve" }] };
    const { posts } = makeStub({ company: renamed });
    render(<Setup companies={[renamed]} go={() => {}} onChanged={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "No owner yet" } });
    fireEvent.click(screen.getByRole("button", { name: "Add this task" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body).toEqual({ title: "No owner yet", body: null });
    await waitFor(() => expect(screen.getByText("Added to Studio 42. Nobody has it yet: open it and choose who should do it.")).toBeTruthy());

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Give this one away" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /Give it to Maeve/ }));
    expect(screen.getByText("Maeve reads the task, plans it and gets it going.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add this task" }));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]!.body).toEqual({ title: "Give this one away", body: null, assigneeAgentId: "a1" });
    await waitFor(() => expect(screen.getByText("Added to Studio 42 and given to Maeve.")).toBeTruthy());
  });

  it("keeps the typed text and says so when adding fails, hiding the restored line", async () => {
    const { posts } = makeStub({ fail: "That project is archived." });
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Try this" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Still here" } });
    fireEvent.click(screen.getByRole("button", { name: "Next without adding it" }));
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));
    expect(await screen.findByText('You haven\'t added this task yet. Press "Add this task" to put it on the Board.')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add this task" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("The task wasn't added: That project is archived. What you typed is still here. Try again.");
    expect(screen.queryByText(/You haven't added this task yet/)).toBeNull();
    expect(screen.queryByRole("link", { name: "Open the task" })).toBeNull();
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Try this");
    expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("Still here");
    expect(primaryButtons()).toEqual(["Add this task"]);
  });

  it("hides the restored line while the task is being added", async () => {
    makeStub({ ticketDone: true });
    let release: ((response: Response) => void) | undefined;
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/projects/p1/tickets") && init?.method === "POST") return new Promise<Response>((resolve) => (release = resolve));
      return base(input, init);
    });
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Keep this title" } });
    fireEvent.click(screen.getByRole("button", { name: "Next without adding it" }));
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));
    expect(await screen.findByText(/You haven't added this task yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add this task" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Adding…" })).toHaveProperty("disabled", true));
    expect(screen.queryByText(/You haven't added this task yet/)).toBeNull();
    await waitFor(() => expect(release).toBeTypeOf("function"));
    release!(new Response(JSON.stringify({ id: "t1" }), { status: 200, headers: { "content-type": "application/json" } }));
    await screen.findByRole("link", { name: "Open the task" });
  });

  it("shows no message while projects load, only Back and Skip for now", async () => {
    makeStub();
    let resolveProjects: ((response: Response) => void) | undefined;
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/companies/c1/projects")) return new Promise<Response>((resolve) => (resolveProjects = resolve));
      return base(input, init);
    });
    try {
      render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
      expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("First task");
      await waitFor(() => expect(resolveProjects).toBeTypeOf("function"));
      expect(screen.queryByText(/A task needs a project/)).toBeNull();
      expect(screen.queryByLabelText("Title")).toBeNull();
      expect(primaryButtons()).toEqual(["Skip for now"]);
      expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
    } finally {
      // Settle the shared read so the next test does not join a pending request (shared-get.ts).
      resolveProjects?.(new Response(JSON.stringify([project]), { status: 200, headers: { "content-type": "application/json" } }));
    }
  });

  it("says when projects could not be loaded, with only Back and Skip for now", async () => {
    makeStub();
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/companies/c1/projects")) {
        return Promise.resolve(new Response(JSON.stringify({ message: "down" }), { status: 500, headers: { "content-type": "application/json" } }));
      }
      return base(input, init);
    });
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Boss Man couldn't load your projects. It tries again by itself in about a minute.")).toBeTruthy();
    expect(screen.queryByText(/A task needs a project/)).toBeNull();
    expect(screen.queryByLabelText("Title")).toBeNull();
    expect(primaryButtons()).toEqual(["Skip for now"]);
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
  });

  it("uses the CEO wording when the CEO has the default name and leaves the tick out with no CEO", async () => {
    const defaultCeo: Company = { ...company, agents: [{ ...company.agents[0]!, name: "CEO" }] };
    makeStub({ company: defaultCeo });
    render(<Setup companies={[defaultCeo]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Give it to the CEO now. They start within a minute or so, if they are free.")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /Give it to the CEO/ }));
    expect(screen.getByText("The CEO reads the task, plans it and gets it going.")).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();

    const noCeo: Company = { ...company, agents: [] };
    const { posts } = makeStub({ company: noCeo });
    render(<Setup companies={[noCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Nobody yet" } });
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/reads the task, plans it/)).toBeNull();
    expect(screen.queryByText(/If you leave this unticked/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add this task" }));
    await waitFor(() => expect(posts).toHaveLength(1));
  });

  it("names the project step by its title when there is no active project and offers Go to that step", async () => {
    makeStub({ projects: [archived] });
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText('A task needs a project to go in. Name one in the "What will your team work on?" step, then come back.')).toBeTruthy();
    expect(screen.queryByText(/step 2/)).toBeNull();
    expect(primaryButtons()).toEqual(["Go to that step"]);
    expect(screen.getByRole("button", { name: "Skip for now" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Go to that step" }));
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("What will your team work on?");
  });
});
