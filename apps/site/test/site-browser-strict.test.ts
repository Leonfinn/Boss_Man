// BOS-4146: which runs demand a browser (strict) and which skip when one is missing. This is the rule that let the site
// tests pass GitHub's "check" job before review (main's ci.yml installs no WebKit) while the merge gate, on the runner
// image that has WebKit, still fails on a missing engine rather than silently skipping.
import { describe, expect, it } from "vitest";
import { isStrict } from "./site-browser";

describe("isStrict (BOS-4146)", () => {
  it("is not strict for a plain developer run", () => {
    expect(isStrict({})).toBe(false);
  });

  it("is not strict on GitHub's CI alone, whose check job before review runs main's ci.yml with no WebKit", () => {
    expect(isStrict({ CI: "1" })).toBe(false);
  });

  it("is strict at the merge gate, where the runner image has WebKit", () => {
    expect(isStrict({ BOSSMAN_MERGE_CHECK: "1" })).toBe(true);
  });

  it("is strict when a run asks for a browser explicitly", () => {
    expect(isStrict({ BOSSMAN_REQUIRE_BROWSER: "1" })).toBe(true);
  });

  it("is strict when GitHub's check job opts the site tests in after this merge (BOSSMAN_REQUIRE_SITE_BROWSER)", () => {
    expect(isStrict({ BOSSMAN_REQUIRE_SITE_BROWSER: "1" })).toBe(true);
  });
});
