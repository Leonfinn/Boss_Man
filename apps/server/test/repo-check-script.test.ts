// BOS-3326 (row 158 of the untested-helpers list): the repo scripts a project with no check of its own falls back
// to, per scope. projectCheckCommand beside the map reads the database, so only the map is pinned here.
import { describe, expect, it } from "vitest";
import { REPO_CHECK_SCRIPT } from "../src/services/check-request.js";

describe("REPO_CHECK_SCRIPT (BOS-3262)", () => {
  it("maps quick to scripts/check-quick.sh", () => {
    expect(REPO_CHECK_SCRIPT.quick).toBe("scripts/check-quick.sh");
  });

  it("maps full to scripts/check-all.sh", () => {
    expect(REPO_CHECK_SCRIPT.full).toBe("scripts/check-all.sh");
  });

  it("has exactly the two scopes and they use different scripts", () => {
    expect(Object.keys(REPO_CHECK_SCRIPT).sort()).toEqual(["full", "quick"]);
    expect(REPO_CHECK_SCRIPT.quick).not.toBe(REPO_CHECK_SCRIPT.full);
  });
});
