import { describe, expect, it } from "vitest";
import { OWNER_MENU, OWNER_SECTIONS, OWNER_TABS } from "../src/owner-controls.js";

// Row 198 of the BOS-3501 helper sweep: the side menu, the per-screen tabs and the section headings a
// card's path is checked against (rules R8/R13). OWNER_CONTROLS and OWNER_FIELDS are the button and
// field lists; owner-control-list.test.ts keeps those in step with the web app.

const FIXED_MENU = [
  "Dashboard",
  "Decisions",
  "Notifications",
  "Chat",
  "Projects",
  "Roadmap",
  "Features",
  "Feedback",
  "Dependencies",
  "Merge queue",
  "Wiki",
  "Agents",
  "Skills",
  "Engagements",
  "Runs",
  "Scrum Master log",
  "Workflow report",
  "Settings",
];

const FIXED_SETTINGS_TABS = [
  "Funding",
  "Secrets",
  "Account",
  "Notifications",
  "Tools and deploys",
  "Reviews",
  "Team and CEO",
  "Watchdog",
  "Work outside tickets",
  "Permissions",
  "Updates",
  "Limits and checks",
  "Runner",
  "Email",
  "This server",
  "Devices and privacy",
  "Import and export",
  "Purpose and toggles",
  "Delete a company",
];

const assertPlainList = (name: string, list: readonly string[]) => {
  expect(Array.isArray(list), name).toBe(true);
  expect(list.length, name).toBeGreaterThan(0);
  expect(new Set(list).size, name).toBe(list.length);
  for (const entry of list) {
    expect(typeof entry, name).toBe("string");
    expect(entry, name).toBe(entry.trim());
    expect(entry.length, name).toBeGreaterThan(0);
  }
};

describe("OWNER_MENU", () => {
  it("pins the side menu in order", () => {
    expect(OWNER_MENU).toEqual(FIXED_MENU);
  });

  it("has no duplicate or blank entries", () => {
    assertPlainList("OWNER_MENU", OWNER_MENU);
  });
});

describe("OWNER_TABS", () => {
  it("names exactly the screens that have tabs", () => {
    expect(Object.keys(OWNER_TABS).sort()).toEqual(["Board", "Settings"]);
  });

  it("pins the Settings tabs in order", () => {
    expect(OWNER_TABS.Settings).toEqual(FIXED_SETTINGS_TABS);
  });

  it("pins the Board tabs in order", () => {
    expect(OWNER_TABS.Board).toEqual(["Kanban", "Budget", "Config"]);
  });

  it("has no duplicate or blank tab on either screen", () => {
    assertPlainList("Settings tabs", OWNER_TABS.Settings);
    assertPlainList("Board tabs", OWNER_TABS.Board);
  });
});

describe("OWNER_SECTIONS", () => {
  const screens = Object.keys(OWNER_SECTIONS);

  it("files every section list under a real tab, or the Projects page and its row form (BOS-3680)", () => {
    const tabs = new Set<string>([...OWNER_TABS.Settings, ...OWNER_TABS.Board, "Projects", "Projects → Edit settings"]);
    for (const screen of screens) expect(tabs.has(screen), screen).toBe(true);
  });

  it("gives every listed screen a non-empty list of unique, plain headings", () => {
    for (const screen of screens) {
      const sections = OWNER_SECTIONS[screen as keyof typeof OWNER_SECTIONS];
      assertPlainList(screen, sections);
    }
  });

  it("has a heading for the Settings tabs that show one", () => {
    for (const tab of ["Funding", "Secrets", "Tools and deploys", "Reviews", "Team and CEO", "Watchdog", "Work outside tickets", "Permissions", "Updates"]) {
      expect(screens, tab).toContain(tab);
    }
  });
});
