// BOS-3514 (row 202): SETTINGS_SECTIONS is the fixed list of Settings page names, in the order the
// pages list them, that the read-only company-settings view reports under. NOT_COVERED names the page
// groups that view does not read, with the reason each is left out. Both are plain data; the reader
// beside them (readCompanySettings) takes a database and is not under test here.
import { describe, expect, it } from "vitest";
import { NOT_COVERED, SETTINGS_SECTIONS, type SettingsSection } from "../src/services/company-settings-read.js";

const EXPECTED_SECTIONS = [
  "Funding",
  "Secrets",
  "Tools and deploys",
  "Reviews",
  "Team and CEO",
  "Watchdog",
  "Permissions",
  "Purpose and toggles",
  "This server: network guard extra addresses",
  "Feedback portal",
  "Weekly summary",
  "Wiki meaning search",
] as const;

describe("SETTINGS_SECTIONS", () => {
  it("names the twelve Settings sections in the order the pages list them (row 202)", () => {
    const sections: readonly SettingsSection[] = SETTINGS_SECTIONS;
    expect(sections).toEqual(EXPECTED_SECTIONS);
  });

  it("has twelve unique, non-empty names with no surrounding spaces", () => {
    expect(SETTINGS_SECTIONS).toHaveLength(12);
    expect(new Set(SETTINGS_SECTIONS).size).toBe(SETTINGS_SECTIONS.length);
    for (const section of SETTINGS_SECTIONS) {
      expect(section).toBe(section.trim());
      expect(section).not.toBe("");
    }
  });

  it("keeps the owner's ends fixed: Funding first, Wiki meaning search last", () => {
    expect(SETTINGS_SECTIONS[0]).toBe("Funding");
    expect(SETTINGS_SECTIONS[SETTINGS_SECTIONS.length - 1]).toBe("Wiki meaning search");
  });
});

describe("NOT_COVERED", () => {
  it("names the two page groups the read-only view does not cover, each with a plain reason", () => {
    const entries = Object.entries(NOT_COVERED);
    expect(entries.map(([key]) => key)).toEqual([
      "Updates, Limits and checks, Email, Devices and privacy, Account, Notifications",
      "Runner",
    ]);
    for (const [, why] of entries) {
      expect(why).toBe(why.trim());
      expect(why.length).toBeGreaterThan(10);
    }
  });

  it("never repeats a section that is covered", () => {
    for (const key of Object.keys(NOT_COVERED)) {
      expect(SETTINGS_SECTIONS as readonly string[]).not.toContain(key);
    }
  });
});
