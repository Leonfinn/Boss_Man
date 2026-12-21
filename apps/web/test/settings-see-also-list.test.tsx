// BOS-3725 (from BOS-3696 C4): the shared "See also" list must name only Settings pages and sections the app really
// has. This reads the list in packages/shared and the app's own SETTINGS_PAGES (page ids) plus the settings source
// files (each section is a <Section id="…">), so a rename or a removed section that the list still mentions fails
// here rather than shipping a link to nowhere.
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SETTINGS_SUBJECTS, type SettingsPageId } from "@boss-man/shared";
import { SETTINGS_PAGES } from "../src/pages/Settings";

const isSettingsPlace = (p: unknown): p is { page: SettingsPageId; section?: string } => typeof p === "object" && p !== null && "page" in p;

const appPageIds = new Set<string>(SETTINGS_PAGES.map((p) => p.id as string));

/** Every `<Section id="…">` the settings pages render, gathered from the settings source once. */
const settingsDir = resolve(process.cwd(), "src/pages");
const sectionSource = readdirSync(resolve(settingsDir, "settings"))
  .filter((f) => f.endsWith(".tsx"))
  .map((f) => readFileSync(resolve(settingsDir, "settings", f), "utf8"))
  .concat(readFileSync(resolve(settingsDir, "Settings.tsx"), "utf8"))
  .join("\n");
const sectionIds = new Set([...sectionSource.matchAll(/Section\s+id="([^"]+)"/g)].map((m) => m[1]!));

describe("the See also list names only real Settings pages and sections (BOS-3725)", () => {
  it("gathered the app's sections and pages (so an empty match cannot pass silently)", () => {
    expect(sectionIds.size).toBeGreaterThan(5);
    expect(appPageIds.size).toBeGreaterThan(10);
  });

  it("every Settings page the list names exists in the app", () => {
    const named = new Set<string>();
    for (const s of SETTINGS_SUBJECTS) for (const p of s.places as ReadonlyArray<unknown>) if (isSettingsPlace(p)) named.add(p.page);
    for (const page of named) expect(appPageIds.has(page), `the list names a Settings page the app has no route for: ${page}`).toBe(true);
  });

  it("every section the list links to is a real section of the app", () => {
    for (const s of SETTINGS_SUBJECTS) {
      for (const p of s.places as ReadonlyArray<unknown>) {
        if (!isSettingsPlace(p) || !p.section) continue;
        expect(sectionIds.has(p.section), `the list names ${p.page} → ${p.section}, but no settings page renders a <Section id="${p.section}">`).toBe(true);
      }
    }
  });
});
