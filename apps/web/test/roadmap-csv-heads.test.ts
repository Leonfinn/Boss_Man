// BOS-3500 row 194: the Roadmap download's feature and milestone column headings.
import { describe, expect, it } from "vitest";
import { FEATURES_CSV_HEAD, MILESTONES_CSV_HEAD } from "../src/pages/Roadmap";

describe("Roadmap CSV headers (row 194)", () => {
  it("pins the feature export's columns in order", () => {
    expect(FEATURES_CSV_HEAD).toEqual([
      "company",
      "column",
      "rank",
      "feature",
      "status",
      "objective",
      "milestones",
      "tasks_done",
      "tasks_total",
      "released",
      "on_portal",
    ]);
  });

  it("pins the milestone export's columns in order", () => {
    expect(MILESTONES_CSV_HEAD).toEqual([
      "company",
      "objective",
      "milestone",
      "target_date",
      "status",
      "tasks_done",
      "tasks_total",
      "points_left",
      "expected_finish",
      "days_late",
    ]);
  });

  it("keeps each header distinct with no repeated column", () => {
    expect(FEATURES_CSV_HEAD).not.toEqual(MILESTONES_CSV_HEAD);
    expect(new Set(FEATURES_CSV_HEAD).size).toBe(FEATURES_CSV_HEAD.length);
    expect(new Set(MILESTONES_CSV_HEAD).size).toBe(MILESTONES_CSV_HEAD.length);
  });
});
