import { describe, expect, it } from "vitest";
import { NOT_YET_CHECKED, RUNNER_BLIND_REVIEW_LINE, RUNNER_BLIND_WAYS } from "../src/acceptance.js";

// Row 210 of the BOS-3516 helper sweep: the "not yet checked" verdict word and the two runner-blind ways.
// The verdict readers in the same file are covered elsewhere; these three fixed words were not.

describe("NOT_YET_CHECKED", () => {
  it("is the fixed phrase that replaces an early pass on an after-merge criterion", () => {
    expect(NOT_YET_CHECKED).toBe("not yet checked");
  });

  it("holds no pass or fail word of its own", () => {
    expect(NOT_YET_CHECKED).not.toMatch(/\b(pass|passed|fail|failed|ok|done|yes|green)\b/i);
  });
});

describe("RUNNER_BLIND_REVIEW_LINE", () => {
  it("is the reviewer line, pinned word for word", () => {
    expect(RUNNER_BLIND_REVIEW_LINE).toBe(
      "Refuse a criterion the agent has no way to observe from the runner (docker ps, container or host logs, an owner-only panel) unless it has a fact clause, a page clause or an owner card standing in (BOS-2864).",
    );
  });

  it("names what the runner cannot see and all three ways out", () => {
    for (const part of ["docker ps", "host logs", "owner-only panel", "fact clause", "page clause", "owner card"]) {
      expect(RUNNER_BLIND_REVIEW_LINE).toContain(part);
    }
    expect(RUNNER_BLIND_REVIEW_LINE).not.toContain("\n");
  });
});

describe("RUNNER_BLIND_WAYS", () => {
  it("offers the three ways out", () => {
    expect(RUNNER_BLIND_WAYS).toContain("Rewrite it as a test that runs before merge");
    expect(RUNNER_BLIND_WAYS).toContain('a fact clause "(fact: ...)"');
    expect(RUNNER_BLIND_WAYS).toContain('a page clause "(page: https://example.com/path shows \\"words\\")"');
    expect(RUNNER_BLIND_WAYS).toContain("an owner card stands in");
  });

  it("is a single sentence with no line break", () => {
    expect(RUNNER_BLIND_WAYS).not.toContain("\n");
    expect(RUNNER_BLIND_WAYS.trim()).toBe(RUNNER_BLIND_WAYS);
  });
});
