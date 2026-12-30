// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Features } from "../src/pages/Features";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-3632: a feature being built is always in Now, whatever column was pinned. The Roadmap column control on the
// feature page says so and cannot pick another column while its status is In progress; a planned feature can still be
// placed in any column, and the stored pin is not written by the display rule.
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const feature = (over: Record<string, unknown> = {}) => ({
  id: "f1", companyId: "c1", areaId: null, parentId: null, title: "Dark mode", description: null, status: "in_progress", effort: null, driverScores: {},
  milestoneId: null, objectiveId: null, horizon: "next", rank: null, portalVisible: false, keepOffPortal: false, publicSummary: null, publicTitle: null,
  showPublicly: false, createdAt: "2026-10-19T09:00:00Z", updatedAt: "2026-10-19T09:00:00Z", releasedAt: null, demand: 0, insightCount: 0, customerCount: 0,
  value: 0, demandPart: 0, priority: 0, tickets: { total: 0, done: 0, items: [] }, portal: { onPortal: false, reason: "needs public summary" },
  ...over,
});

function stub(initial: Record<string, unknown>) {
  let row: Record<string, unknown> = feature(initial);
  const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
  stubFetchByUrl({
    "/api/companies/c1/features": () => ({ settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [row] }),
    "/api/companies/c1/feedback-settings": { demandWeight: 1, ceoTriage: false, portalEnabled: true, portalToken: null, portalTitle: null, portalIntro: null, hasLogo: false, drivers: [], areas: [] },
    "/api/companies/c1/objectives": [],
    "/api/companies/c1/projects": [],
    "/api/features/f1": (url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push({ url, body });
        row = { ...row, ...body };
        return row;
      }
      return { feature: row, drivers: [], settings: { demandWeight: 1 }, maxDemand: 0, subfeatures: [], insights: [], tickets: [] };
    },
  });
  return { patches };
}

describe("Features page: Roadmap column for a feature being built (BOS-3632)", () => {
  it("shows Now, disables the other columns, and explains why the status locks the column", async () => {
    const s = stub({ status: "in_progress", horizon: "next" });
    render(<Features companies={[company]} companyId="c1" featureId="f1" go={() => {}} />);
    const select = (await screen.findByLabelText("Roadmap column")) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.value).toBe("now");
    const note = screen.getByText("This feature's status is In progress, so it stays in Now. To use another column, change its status first.");
    expect(note.id).toBe("f-column-note");
    expect(select.getAttribute("aria-describedby")).toBe("f-column-note");
    // Showing Now did not write the stored pin.
    expect(s.patches).toEqual([]);
  });

  it("lets a planned feature be placed in a column and offers its stored pin", async () => {
    const s = stub({ status: "planned", horizon: "next" });
    render(<Features companies={[company]} companyId="c1" featureId="f1" go={() => {}} />);
    const select = (await screen.findByLabelText("Roadmap column")) as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    expect(select.value).toBe("next");
    expect(screen.queryByText("This feature's status is In progress, so it stays in Now. To use another column, change its status first.")).toBeNull();
    fireEvent.change(select, { target: { value: "later" } });
    await waitFor(() => expect(s.patches).toEqual([{ url: "/api/features/f1", body: { horizon: "later" } }]));
  });

  it("enables the column control once the status is changed away from In progress", async () => {
    const s = stub({ status: "in_progress", horizon: "next" });
    render(<Features companies={[company]} companyId="c1" featureId="f1" go={() => {}} />);
    await screen.findByLabelText("Roadmap column");
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "planned" } });
    await waitFor(() => expect((screen.getByLabelText("Roadmap column") as HTMLSelectElement).disabled).toBe(false));
    expect((screen.getByLabelText("Roadmap column") as HTMLSelectElement).value).toBe("next");
    expect(screen.queryByText("This feature's status is In progress, so it stays in Now. To use another column, change its status first.")).toBeNull();
    expect(s.patches).toEqual([{ url: "/api/features/f1", body: { status: "planned" } }]);
  });
});
