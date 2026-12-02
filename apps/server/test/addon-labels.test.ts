// BOS-3297: ADDON_LABELS is the fixed map from each add-on to the name the owner reads (row 143 of the
// untested-helpers list). The add-on service beside it needs the database, but the labels are plain data.
import { describe, expect, it } from "vitest";
import { ADDON_LABELS, ADDONS, type Addon } from "../src/services/addons.js";

describe("ADDON_LABELS", () => {
  it("gives each add-on its owner-facing label (row 143)", () => {
    expect(ADDON_LABELS).toEqual({ tailscale: "Tailscale", ntfy: "ntfy", penpot: "Penpot" });
  });

  it("has exactly one label for every add-on in ADDONS, and no others", () => {
    expect(Object.keys(ADDON_LABELS).sort()).toEqual([...ADDONS].sort());
  });

  it("has a non-empty label for every add-on", () => {
    for (const addon of ADDONS) expect(ADDON_LABELS[addon].trim()).not.toBe("");
  });

  it("types every key as an Addon", () => {
    const keys = Object.keys(ADDON_LABELS) as Addon[];
    expect(keys.every((key) => ADDONS.includes(key))).toBe(true);
  });
});
