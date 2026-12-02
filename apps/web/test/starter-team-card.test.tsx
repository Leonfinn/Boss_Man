// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { StarterTeamCard } from "../src/pages/Setup";
import { starterRolesFor } from "@boss-man/shared";

// BOS-3258: the starter team is one card after the purpose. It lists the roles for the purpose, every one ticked, and
// the owner hires them all in one press; unticking a role leaves it out. A company with no purpose sees no card.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "Code Co", mission: "x", paused: false, purpose: "code", agents: [] };

function stub(roles: ReturnType<typeof starterRolesFor>, hired = false, posted?: string[][]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/starter-team") && init?.method === "POST") {
        posted?.push(JSON.parse(String(init.body)).roleIds);
        return new Response(JSON.stringify({ hired: ["Scrum Master"], skipped: [] }), { status: 200 });
      }
      if (url.endsWith("/starter-team")) return new Response(JSON.stringify({ purpose: roles.length ? "code" : null, roles, hired }), { status: 200 });
      return new Response("{}", { status: 200 });
    }),
  );
}

describe("starter team card (BOS-3258)", () => {
  it("lists the Code roles, ticked, and posts the ticked ids in one press", async () => {
    const roles = starterRolesFor("code");
    const posted: string[][] = [];
    stub(roles, false, posted);
    render(<StarterTeamCard company={company} purpose="code" onHired={() => {}} />);
    expect(await screen.findByText("Senior Developer")).toBeTruthy();
    expect(screen.getByText("Scrum Master")).toBeTruthy();
    expect(screen.getByText("Security Reviewer")).toBeTruthy();
    // untick Security Reviewer, then hire
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.every((b) => b.checked)).toBe(true);
    const securityBox = screen.getByText("Security Reviewer").closest("label")!.querySelector("input")!;
    fireEvent.click(securityBox);
    fireEvent.click(screen.getByRole("button", { name: "Hire the starter team" }));
    await waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0]).not.toContain("security-reviewer");
    expect(posted[0]).toContain("scrum-master");
    expect(posted[0]).toContain("senior-developer");
  });

  it("shows no card when the company has no purpose", () => {
    stub([]);
    const { container } = render(<StarterTeamCard company={company} purpose={null} onHired={() => {}} />);
    expect(container.textContent).toBe("");
  });

  it("says the team is set up once it has every role, and stops asking", async () => {
    stub(starterRolesFor("code"), true);
    render(<StarterTeamCard company={company} purpose="code" onHired={() => {}} />);
    expect(await screen.findByText(/Your starter team is set up/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hire the starter team" })).toBeNull();
  });
});
