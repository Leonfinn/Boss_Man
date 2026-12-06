// @vitest-environment jsdom
// BOS-3802: the Features page's loss of focus from the 6 Dec walk (BOS-3797). Enter on a keyboard-focused "Edit title
// and description" swaps the button for a form; focus must land in the form's first field, not fall to the top of the
// page. A press is two events (keydown, then the click the browser makes from it), and jsdom does not move focus for a
// click, so the test presses the key and clicks as the browser does. "Create task" sits inside the form it submits and
// opens nothing, so a visit must not take focus for it (BOS-3802 review). The Demand bar's role is checked in the same
// file; the empty chip's contrast is measured in Chromium by features-chips-contrast-render.test.tsx.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Features } from "../src/pages/Features";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const feature = (over: Record<string, unknown> = {}) => ({
  id: "f1", companyId: "c1", areaId: null, parentId: null, title: "Dark mode", description: "A dark theme for night reading.", status: "in_progress", effort: null, driverScores: {},
  milestoneId: null, objectiveId: null, horizon: null, rank: null, portalVisible: false, keepOffPortal: false, publicSummary: null, publicTitle: null, showPublicly: false,
  createdAt: "2026-10-19T09:00:00Z", updatedAt: "2026-10-19T09:00:00Z", releasedAt: null, demand: 3, insightCount: 0, customerCount: 0, value: 0, demandPart: 0, priority: 0,
  lastMovedAt: null, tickets: { total: 0, done: 0, items: [] },
  ...over,
});

function stub() {
  return stubFetchByUrl({
    "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 5, features: [feature()] },
    "/api/companies/c1/feedback-settings": { demandWeight: 1, ceoTriage: false, portalEnabled: true, portalToken: null, portalTitle: null, portalIntro: null, hasLogo: false, drivers: [], areas: [] },
    "/api/companies/c1/objectives": [],
    "/api/companies/c1/projects": [{ id: "p1", companyId: "c1", name: "Boss Man", starred: false }],
    "/api/features/f1": {
      feature: feature(),
      drivers: [],
      settings: { demandWeight: 1 },
      maxDemand: 5,
      subfeatures: [],
      insights: [],
      tickets: [{ id: "t1", title: "Made-up task", state: "backlog", outcome: null, assignee: null }],
    },
  });
}

/** What the browser does after Enter on a button that opens a form: the click that swaps it for the form, and then
 * focus moving from the removed button to the body (the walk's fault, modelled so the code under test has to correct it). */
const pressEnter = (button: HTMLElement) => {
  button.focus();
  fireEvent.keyDown(button, { key: "Enter", code: "Enter" });
  fireEvent.click(button);
  (document.activeElement as HTMLElement | null)?.blur();
};

describe("Features page: forms take focus on their first field (BOS-3802)", () => {
  it("Enter on Edit title and description focuses the title box, not the top of the page", async () => {
    stub();
    render(<Features companies={[company]} companyId="c1" featureId="f1" go={() => {}} />);
    const open = await screen.findByRole("button", { name: "Edit title and description" });
    pressEnter(open);
    const title = await screen.findByRole("textbox", { name: "Title" });
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(document.activeElement).not.toBe(document.body);
  });

  it("a visit does not take focus for the Create task form, which is open already", async () => {
    stub();
    render(<Features companies={[company]} companyId="c1" featureId="f1" go={() => {}} />);
    // Create task is a submit button inside the form it describes, so it does not swap itself for a form. Auto-focusing
    // its box scrolled every visit down to Delivery, so the form takes no focus of its own.
    const box = await screen.findByRole("textbox", { name: "New task" });
    expect(box).toBeTruthy();
    expect(document.activeElement).not.toBe(box);
  });
});

describe("Features list: Demand bar name (BOS-3802)", () => {
  it("names the bar as an image, not a bare span", async () => {
    stub();
    const { container } = render(<Features companies={[company]} companyId="c1" featureId={undefined} go={() => {}} />);
    await screen.findByRole("link", { name: "Dark mode" });
    const bar = container.querySelector(".bar") as HTMLElement;
    expect(bar.getAttribute("aria-label")).toBe("Demand 3");
    // axe aria-prohibited-attr: an aria-label on a plain span (the generic role) is not allowed.
    expect(bar.getAttribute("role")).toBe("img");
  });
});
