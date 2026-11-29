// BOS-2955 (background lane): installLabels turns the launcher's optional install label into the
// Docker labels it puts on what it makes. parseInstallLabel is tested in install-owned-names.test.ts;
// this file only covers installLabels itself. Made-up values only: no real host or install details.
import { describe, expect, it } from "vitest";
import { installLabels } from "../src/spec.js";

describe("installLabels (BOS-2955)", () => {
  it("is empty when no install label is set", () => {
    expect(installLabels({})).toEqual({});
    expect(installLabels({ installLabel: undefined })).toEqual({});
  });

  it("turns key=value into that one Docker label", () => {
    expect(installLabels({ installLabel: "com.example.install=acme" })).toEqual({ "com.example.install": "acme" });
  });

  it("keeps every '=' in the value, so the split happens on the first one only", () => {
    expect(installLabels({ installLabel: "com.example.install=team=blue" })).toEqual({ "com.example.install": "team=blue" });
  });

  it("is empty when the value has no '=' to split on", () => {
    expect(installLabels({ installLabel: "com.example.install" })).toEqual({});
  });
});
