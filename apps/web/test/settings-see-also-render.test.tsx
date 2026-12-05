// @vitest-environment jsdom
// BOS-3725 (from BOS-3696 C4): a Settings page that shares a subject with others draws a "See also" line linking to
// them, with a section link where only one section holds the subject, and a plain route for a screen that is not a
// Settings page. A page that shares nothing draws no line.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SeeAlso } from "../src/components/SeeAlso";
import { SETTINGS_SUBJECTS, type SettingsPageId } from "@boss-man/shared";

afterEach(cleanup);

const LABELS: Record<string, string> = {
  team: "Team and CEO",
  company: "Purpose and toggles",
  reviews: "Reviews",
  tools: "Tools and deploys",
  email: "Email",
  watchdog: "Watchdog",
  notifications: "Notifications",
  limits: "Limits and checks",
  funding: "Funding",
  secrets: "Secrets",
};
const labelOf = (id: SettingsPageId) => LABELS[id] ?? id;

describe("See also line", () => {
  it("draws nothing on a page that shares no subject", () => {
    render(<SeeAlso page="secrets" companyId="c1" labelOf={labelOf} />);
    expect(screen.queryByTestId("see-also")).toBeNull();
  });

  it("links Reviews to the other pages that hold how reviews work, with a section link and a screen", () => {
    render(<SeeAlso page="reviews" companyId="c1" labelOf={labelOf} />);
    const nav = screen.getByTestId("see-also");
    expect(nav.textContent).toContain("See also:");
    const hrefs = [...nav.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    // The CEO approvals section of Team, the toggles section of Purpose, and the Projects screen's override.
    expect(hrefs).toContain("#/settings/c1/team?at=ceo-approvals-h");
    expect(hrefs).toContain("#/settings/c1/company?at=purpose-toggles-h");
    expect(hrefs).toContain("#/projects");
    // A section link reads as "Page → Section".
    expect(screen.getByText("Team and CEO → What the CEO can do without asking")).toBeTruthy();
  });

  it("points Updates at the Deploy targets section of Tools and Main's CI on Email from Tools", () => {
    render(<SeeAlso page="email" companyId="c1" labelOf={labelOf} />);
    const a = screen.getByText("Tools and deploys → Deploy targets").closest("a");
    expect(a?.getAttribute("href")).toBe("#/settings/c1/tools?at=deploy-targets-h");
    cleanup();
    render(<SeeAlso page="tools" companyId="c1" labelOf={labelOf} />);
    const b = screen.getByText("Email → Main's CI").closest("a");
    expect(b?.getAttribute("href")).toBe("#/settings/c1/email?at=main-ci-h");
  });

  it("uses the page's current name, so a rename is one word in one place", () => {
    // If Team is renamed, the link text follows labelOf with no change here.
    render(<SeeAlso page="watchdog" companyId="c1" labelOf={(id) => (id === "team" ? "The Team" : labelOf(id))} />);
    expect(screen.getByText("The Team → Run time limit")).toBeTruthy();
  });

  it("has no company in the address when there is none to put in it", () => {
    render(<SeeAlso page="limits" companyId={undefined} labelOf={labelOf} />);
    const hrefs = [...screen.getByTestId("see-also").querySelectorAll("a")].map((a) => a.getAttribute("href"));
    // Without a company the menu address is used; the sections still ride on it.
    expect(hrefs.every((h) => h?.startsWith("#/settings") || h === "#/agents" || h === "#/board")).toBe(true);
  });

  it("every Settings page that holds part of a subject renders its line", () => {
    // The pages the list says hold a subject (Settings pages only; routes like Projects are not Settings pages).
    const pages = new Set<SettingsPageId>();
    for (const s of SETTINGS_SUBJECTS) for (const p of s.places) if ("page" in p) pages.add(p.page);
    expect(pages.size).toBeGreaterThan(3);
    for (const id of pages) {
      cleanup();
      render(<SeeAlso page={id} companyId="c1" labelOf={labelOf} />);
      const nav = screen.queryByTestId("see-also");
      expect(nav, `Settings page "${id}" holds part of a subject but shows no See also line`).not.toBeNull();
      expect(nav!.querySelectorAll("a").length, `Settings page "${id}" shows an empty See also line`).toBeGreaterThan(0);
    }
  });

  it("the Settings page renders the line for whichever page is open", () => {
    // Every page that holds part of a subject gets the line because Settings draws it once for `current.id`, not page by page.
    const src = readFileSync(resolve(process.cwd(), "src/pages/Settings.tsx"), "utf8");
    expect(src).toContain("<SeeAlso page={current.id}");
  });
});
