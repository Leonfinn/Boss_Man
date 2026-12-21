// @vitest-environment jsdom
// BOS-4302: archiving existed only at the bottom of a project's board → Config tab, so the owner of a finished project
// found no way to close it in Settings → Projects, which lists Unarchive for archived projects but had no Archive.
// The same ArchiveProject section now sits in each active card's "Edit settings" panel. This checks the button is
// there once the card is opened, that it sends the archive request and reloads the list, and that the server's refusal
// (open tasks) is shown inline rather than swallowed.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { ProjectsPage } from "../src/pages/Settings";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const project = (id: string, name: string, extra: object = {}) => ({ id, companyId: "c1", name, repoUrl: null, defaultBranch: "main", landing: "merge", gitHost: null, gitApiBase: null, verifyCommand: null, deepVerifyCommand: null, ticketCostCapMicros: null, reviewPolicy: null, createdAt: "", starred: false, monthlyCapMicros: null, archivedAt: null, ...extra });

function stub(list: ReturnType<typeof project>[], onPatch?: (body: unknown) => Response | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      if (url.startsWith("/api/projects/") && init?.method === "PATCH") {
        const refused = onPatch?.(JSON.parse(String(init.body)));
        if (refused) return refused;
        return json({});
      }
      if (url === "/api/companies/c1/projects") return json(list);
      if (url === "/api/companies/c1/projects-summary") return json({ projects: [] });
      if (url.endsWith("/check-presets")) return json({ detected: [], standard: [], none: { id: "none", label: "Nothing", command: null, plain: "", needs: [] }, tools: null, error: null });
      return json({});
    }),
  );
}

describe("Archive on a Settings → Projects card (BOS-4302)", () => {
  it("offers Archive once the card is open, hidden while it is collapsed", async () => {
    stub([project("p1", "Website")]);
    render(<ProjectsPage companies={[company]} companyId="c1" go={() => {}} />);
    await screen.findByText("Projects (1)");
    // Collapsed: the section is not drawn at all, so the page stays as short as it was.
    expect(screen.queryByRole("button", { name: "Archive Website" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit settings" }));
    const heading = await screen.findByRole("heading", { name: "Archive this project" });
    expect(heading.closest("[hidden]")).toBeNull();
    expect(screen.getByRole("button", { name: "Archive Website" })).toBeTruthy();
  });

  it("sends archived: true and reloads the lists", async () => {
    const list = [project("p1", "Website")];
    const bodies: unknown[] = [];
    stub(list, (body) => {
      bodies.push(body);
      return null;
    });
    render(<ProjectsPage companies={[company]} companyId="c1" go={() => {}} />);
    await screen.findByText("Projects (1)");
    fireEvent.click(screen.getByRole("button", { name: "Edit settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Archive Website" }));
    await waitFor(() => expect(bodies).toEqual([{ archived: true }]));
    expect(await screen.findByText("Archived.")).toBeTruthy();
  });

  it("shows the server's refusal inline when the project still has open tasks", async () => {
    stub([project("p1", "Website")], () => new Response(JSON.stringify({ error: "open_tickets", message: "This project has 2 open tasks. Finish or cancel them before archiving." }), { status: 409, headers: { "content-type": "application/json" } }));
    render(<ProjectsPage companies={[company]} companyId="c1" go={() => {}} />);
    await screen.findByText("Projects (1)");
    fireEvent.click(screen.getByRole("button", { name: "Edit settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Archive Website" }));
    expect(await screen.findByText("This project has 2 open tasks. Finish or cancel them before archiving.")).toBeTruthy();
  });
});
