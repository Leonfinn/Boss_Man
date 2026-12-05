// @vitest-environment jsdom
// BOS-3744: the per-project spend block reads as one section. On Settings → Funding → Budgets each project's name is the
// block's top heading, above "Pay-as-you-go spend", "On your subscriptions", "Spending limit" and "Costliest tasks",
// which are one heading level down (the name h3, the rest h4). The project page's Budget tab keeps its page header as
// the only project name.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { ProjectBudgets } from "../src/pages/settings/Funding";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const project = (id: string, name: string) => ({ id, companyId: "c1", name, repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null });
const spend = {
  monthMicros: 1_000_000,
  totalMicros: 2_000_000,
  ticketCostCapMicros: null,
  monthlyCapMicros: null,
  monthStart: "",
  plan: [],
  topTickets: [],
};

function stub() {
  const projects = [project("p1", "Development"), project("p2", "Website")];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/projects")) return json(projects);
      if (String(url).split("?")[0]?.endsWith("/spend")) return json(spend);
      return json([]);
    }),
  );
  return projects;
}

describe("Settings → Funding → Budgets project sections (BOS-3744)", () => {
  it("makes each project name the block's h3 heading above its h4 sub-headings, one block per project", async () => {
    stub();
    const { container } = render(<ProjectBudgets company={{ id: "c1", name: "Co", mission: null, paused: false, agents: [] } as Company} />);
    const name = await screen.findByRole("heading", { name: "Development", level: 3 });
    const block = name.closest(".project-spend-block") as HTMLElement;
    expect(block).toBeTruthy();
    // The block's own sub-headings are one level down and all under that block.
    expect(within(block).getByRole("heading", { name: "Pay-as-you-go spend" }).tagName).toBe("H4");
    expect(within(block).getByRole("heading", { name: "On your subscriptions" }).tagName).toBe("H4");
    expect(within(block).getByRole("heading", { name: "Spending limit" }).tagName).toBe("H4");
    // Every project gets its own section, and no project is left without a name heading.
    expect(container.querySelectorAll(".project-spend-block").length).toBe(2);
    expect(screen.getByRole("heading", { name: "Website", level: 3 })).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Development", "Website"]);
  });
});
