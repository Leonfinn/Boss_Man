import { describe, expect, it } from "vitest";
import { DEFAULT_GITHUB_CI, GITHUB_CI_LABELS, GITHUB_CI_MODES, fullCheckAtGate, gatesMerges, githubCiMode, githubCiNotUsedLine, runsBeforeReview } from "../src/github-ci.js";

// BOS-4370: the project's GitHub CI setting is the only control, with four values. Two questions are asked of it:
// does a merge wait on GitHub, and does a branch that changes CI or image files get GitHub's run before review.
describe("GitHub CI setting values (BOS-4370)", () => {
  it("a new project, a null and an unknown stored value all read as Off", () => {
    expect(DEFAULT_GITHUB_CI).toBe("off");
    for (const v of [null, undefined, "", "sometimes"]) expect(githubCiMode(v)).toBe("off");
  });

  it("only Every merge makes a merge wait on GitHub", () => {
    expect(GITHUB_CI_MODES.filter((m) => gatesMerges(m))).toEqual(["every_merge"]);
    expect(gatesMerges("sometimes")).toBe(false);
  });

  it("Every merge and Only before review of CI and image changes get GitHub's run before review; the others do not", () => {
    expect(GITHUB_CI_MODES.filter((m) => runsBeforeReview(m))).toEqual(["every_merge", "review_only"]);
    expect(runsBeforeReview(null)).toBe(false);
  });

  it("only Before a release only runs the full check at every merge", () => {
    expect(GITHUB_CI_MODES.filter((m) => fullCheckAtGate(m))).toEqual(["before_release"]);
  });

  it("every value has a label and help, and the help never names the removed company switch", () => {
    for (const m of GITHUB_CI_MODES) {
      expect(GITHUB_CI_LABELS[m].label.length).toBeGreaterThan(0);
      expect(GITHUB_CI_LABELS[m].help).not.toContain("Wait for GitHub CI before merging");
    }
  });

  it("the ticket line says nothing for Every merge and names the setting for the others", () => {
    expect(githubCiNotUsedLine("every_merge")).toBe("");
    for (const m of ["review_only", "before_release", "off"] as const) {
      expect(githubCiNotUsedLine(m)).toContain(`"${GITHUB_CI_LABELS[m].label}"`);
    }
  });
});
