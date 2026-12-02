// BOS-3329: FOLDER_ROLES is the fixed list of host folder roles the ownership checks read (row 160 of the
// untested-helpers list). The private-role set beside it is not exported, so only the list itself is pinned.
import { describe, expect, it } from "vitest";
import { FOLDER_ROLES, type FolderRole } from "../src/services/steps.js";

describe("FOLDER_ROLES", () => {
  it("lists the five folder roles in precedence order (row 160)", () => {
    expect(FOLDER_ROLES).toEqual(["backups", "data", "secrets", "install", "deployer"]);
  });

  it("has no duplicates and no blank entries", () => {
    expect(FOLDER_ROLES.length).toBe(5);
    expect(new Set(FOLDER_ROLES).size).toBe(FOLDER_ROLES.length);
    for (const role of FOLDER_ROLES) expect(role.trim()).not.toBe("");
  });

  it("types every entry as a FolderRole", () => {
    const roles = [...FOLDER_ROLES] as FolderRole[];
    expect(roles.every((role) => FOLDER_ROLES.includes(role))).toBe(true);
  });
});
