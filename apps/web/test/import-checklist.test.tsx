// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImportChecklist } from "../src/components/ImportChecklist";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const step = (id: string, done: boolean, lines: string[] = []) => ({ id, title: `Step ${id}`, path: `Settings → ${id}`, done, lines });

function stub(list: unknown) {
  const fetch = vi.fn(async () => (list === null ? json({ error: "not_found" }, 404) : json(list)));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("Finish moving in (BOS-3269)", () => {
  it("shows the five steps in order with their paths and done ticks", async () => {
    stub({ name: "Moving Co", total: 5, done: 2, steps: [step("secrets", true, ["Gitea token (as GITEA_TOKEN)"]), step("funding", true), step("unpause", false, ["Builder", "Fixer"]), step("network", false), step("tickets", false, ["OLD-1: Parked blocked"])] });
    render(<ImportChecklist companyId="c2" />);
    expect(await screen.findByTestId("import-checklist")).toBeTruthy();
    expect(screen.getByText(/Finish moving in: Moving Co/)).toBeTruthy();
    expect(screen.getByText(/2 of 5 done/)).toBeTruthy();
    for (const id of ["secrets", "funding", "unpause", "network", "tickets"]) expect(screen.getByTestId(`import-step-${id}`)).toBeTruthy();
    expect(screen.getByTestId("import-step-secrets").dataset.done).toBe("true");
    expect(screen.getByTestId("import-step-unpause").dataset.done).toBe("false");
    // Paths and the named secret lines are shown; the list never shows a value.
    expect(screen.getByText(/Settings → secrets/)).toBeTruthy();
    expect(screen.getByText("Gitea token (as GITEA_TOKEN)")).toBeTruthy();
    expect(screen.getByText("OLD-1: Parked blocked")).toBeTruthy();
  });

  it("leaves the dashboard once every step is done", async () => {
    stub({ name: "Moving Co", total: 5, done: 5, steps: [step("secrets", true), step("funding", true), step("unpause", true), step("network", true), step("tickets", true)] });
    render(<ImportChecklist companyId="c2" />);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(screen.queryByTestId("import-checklist")).toBeNull();
  });

  it("shows nothing for a company that wasn't imported (404)", async () => {
    stub(null);
    render(<ImportChecklist companyId="c1" />);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(screen.queryByTestId("import-checklist")).toBeNull();
  });
});
