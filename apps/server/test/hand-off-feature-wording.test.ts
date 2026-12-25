// BOS-2938 (background lane): the pure helpers that decide whether work may join a released (baselined)
// feature and whether a follow-up inherits its closing ticket's feature, plus "is anything left" for a
// by-hand update. No database and no clock: every value is passed in.
import { describe, expect, it } from "vitest";
import { baselineRefusal, followUpInheritsLine, followUpJoinsFeature } from "../src/services/hand-offs.js";
import { anyLeft } from "../src/services/hand-steps-left.js";

describe("baselineRefusal (BOS-2682)", () => {
  const released = { id: "f1", title: "Roadmap", status: "released" };

  it("refuses a ticket joining a released feature when no exception reason is given", () => {
    const refusal = baselineRefusal(released, undefined);
    expect(refusal).toBe(
      'The feature "Roadmap" is released, so it is baselined: its promised work is delivered, and new work on it is filed as its own feature (create_feature) instead of a ticket that never lets it close. If this restores what the feature promised (a bug fix), pass exceptionReason (one line saying what is broken) and the ticket joins it.',
    );
  });

  it("treats an absent, empty or whitespace-only reason as no reason", () => {
    expect(baselineRefusal(released, null)).not.toBeNull();
    expect(baselineRefusal(released, "")).not.toBeNull();
    expect(baselineRefusal(released, "   \n\t ")).not.toBeNull();
  });

  it("lets a bug fix join a released feature when it says what is broken", () => {
    expect(baselineRefusal(released, "The roadmap drops the last milestone.")).toBeNull();
  });

  it("never refuses a feature that is not released, with or without a reason", () => {
    for (const status of ["idea", "considering", "planned", "in_progress", "declined"]) {
      expect(baselineRefusal({ id: "f2", title: "Later", status }, undefined)).toBeNull();
      expect(baselineRefusal({ id: "f2", title: "Later", status }, "Because.")).toBeNull();
    }
  });
});

describe("followUpJoinsFeature (BOS-2682)", () => {
  it("joins only an unreleased feature and only when the follow-up carries a criterion", () => {
    expect(followUpJoinsFeature({ status: "in_progress" }, ["check the export"])).toBe(true);
    expect(followUpJoinsFeature({ status: "planned" }, [{}])).toBe(true);
  });

  it("does not join a released feature, even carrying a criterion", () => {
    expect(followUpJoinsFeature({ status: "released" }, ["check the export"])).toBe(false);
  });

  it("does not join when nothing is carried, or there is no feature", () => {
    expect(followUpJoinsFeature({ status: "in_progress" }, [])).toBe(false);
    expect(followUpJoinsFeature(null, ["check the export"])).toBe(false);
    expect(followUpJoinsFeature(undefined, ["check the export"])).toBe(false);
  });
});

describe("followUpInheritsLine (BOS-2682)", () => {
  it("says why the follow-up is in the feature, by its title", () => {
    expect(followUpInheritsLine({ title: "Roadmap", status: "in_progress" })).toBe(
      '**Why it is in the feature "Roadmap":** it carries work the feature (not released yet) still promises, so it belongs to it.',
    );
  });
});

describe("anyLeft (BOS-2783)", () => {
  it("is true while any by-hand step is still to do", () => {
    expect(anyLeft({ deployer: true, launcher: false, runner: true })).toBe(true);
    expect(anyLeft({ deployer: true, launcher: false, runner: false })).toBe(true);
    expect(anyLeft({ deployer: false, launcher: false, runner: true })).toBe(true);
    expect(anyLeft({ deployer: false, launcher: true, runner: false })).toBe(true);
  });

  it("is false only when nothing is left", () => {
    expect(anyLeft({ deployer: false, launcher: false, runner: false })).toBe(false);
  });
});
