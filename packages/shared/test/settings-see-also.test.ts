import { describe, expect, it } from "vitest";
import { SETTINGS_SUBJECTS, seeAlsoFor, settingsPagesIn, subjectsFor, type SeeAlsoEntry, type SettingsPageId } from "../src/settings-see-also.js";

// BOS-3725 (from BOS-3696 C4): one list of Settings pages that share a subject, so each shows a "See also" line
// naming the others. These tests read the list, not the screens; the web render test draws the line.

const isSettings = (p: SeeAlsoEntry): p is SeeAlsoEntry & { page: SettingsPageId } => "page" in p;

describe("settings see also", () => {
  it("links the four pages that hold how reviews work to each other", () => {
    // Reviews, Team's CEO approvals, Purpose's toggles (review switches and merge train), and Projects' override.
    expect(settingsPagesIn("Reviews").sort()).toEqual(["company", "reviews", "team"]);
    const onReviews = seeAlsoFor("reviews").filter(isSettings).map((e) => e.page);
    expect(onReviews).toContain("team");
    expect(onReviews).toContain("company");
    // The per-project override is a screen, not a Settings page, so it is linked by route.
    expect(seeAlsoFor("reviews").some((e) => "route" in e && e.route === "projects")).toBe(true);
  });

  it("never lists the page itself, or another section of it", () => {
    const onLimits = seeAlsoFor("limits");
    expect(onLimits.some((e) => "page" in e && e.page === "limits")).toBe(false);
  });

  it("gathers one entry per place, with every subject it shares", () => {
    // Team appears under both Stalled runs and alerts (run time limit, nudges); each section is its own entry.
    const team = seeAlsoFor("watchdog").filter((e) => "page" in e && e.page === "team");
    expect(team.map((e) => (e as { section?: string }).section).sort()).toEqual(["nudge-cap-h", "run-time-limit-h"]);
    expect(team.every((e) => e.subjects.includes("Stalled runs and alerts"))).toBe(true);
  });

  it("a page that shares nothing returns an empty line", () => {
    expect(seeAlsoFor("secrets")).toEqual([]);
    expect(subjectsFor("secrets")).toEqual([]);
  });

  it("names the section on a page where only one section holds the subject", () => {
    // Main's CI is one section of the Email page; Updates points at it by section, not the whole page.
    const onUpdates = seeAlsoFor("email");
    expect(onUpdates).toEqual([{ page: "tools", section: "deploy-targets-h", sectionLabel: "Deploy targets", subjects: ["Updates"] }]);
  });

  it("every place names a real row of the list, and every subject has at least two places", () => {
    for (const s of SETTINGS_SUBJECTS) {
      expect(s.places.length).toBeGreaterThanOrEqual(2);
      for (const p of s.places) expect("page" in p || "route" in p).toBe(true);
    }
  });

  it("names a Funding section by what that page renders, not its old id word (BOS-3712)", () => {
    // The Money subject points at Funding's budgets-h section, whose heading Funding.tsx renders as "Caps per project".
    const funding = (SETTINGS_SUBJECTS.find((s) => s.subject === "Money")!).places.find((p) => "page" in p && p.page === "funding");
    expect(funding).toMatchObject({ section: "budgets-h", sectionLabel: "Caps per project" });
  });
});
