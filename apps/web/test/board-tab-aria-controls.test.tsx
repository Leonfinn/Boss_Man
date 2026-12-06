// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Board } from "../src/pages/Board";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const company: Company = { id: "c1", name: "App Co", ticketPrefix: "APP", mission: null, paused: false, agents: [{ id: "a1", name: "Developer" }] } as Company;

function stub() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/projects")) return json([{ id: "p1", companyId: "c1", name: "My App", repoUrl: null }]);
      if (url.includes("/board")) return json({ project: { id: "p1", companyId: "c1", name: "My App" }, doneTotal: 0, columns: [] });
      if (url.endsWith("/features")) return json({ settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] });
      return json([]);
    }),
  );
}
const open = (subpage?: string) => render(<Board companies={[company]} projectId="p1" subpage={subpage} go={() => {}} onCompaniesChanged={() => {}} />);

/** Every project tab's aria-controls must name an element that exists (axe: aria-valid-attr-value). The collapsed Filter button's aria-controls is exempt in axe (aria-expanded=false), so only the tabs are read. */
function danglingControls(): string[] {
  return [...document.querySelectorAll('[role="tab"][aria-controls]')].map((el) => el.getAttribute("aria-controls")!).filter((id) => !document.getElementById(id));
}

describe("Board project tabs: aria-controls (BOS-3627)", () => {
  it("on the Kanban tab no tab points at a panel that is not on the page", async () => {
    stub();
    open();
    const kanban = await screen.findByRole("tab", { name: "Kanban" });
    expect(kanban.getAttribute("aria-selected")).toBe("true");
    expect(kanban.hasAttribute("aria-controls")).toBe(false);
    expect(danglingControls()).toEqual([]);
  });

  it("on the Budget tab the selected tab points at the panel that is there", async () => {
    stub();
    open("budget");
    const budget = await screen.findByRole("tab", { name: "Budget" });
    expect(budget.getAttribute("aria-controls")).toBe("proj-panel");
    expect(document.getElementById("proj-panel")?.getAttribute("aria-labelledby")).toBe("proj-tab-budget");
    expect(danglingControls()).toEqual([]);
  });
});
