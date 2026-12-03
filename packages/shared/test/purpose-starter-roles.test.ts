import { describe, expect, it } from "vitest";
import { PURPOSE_IDS, PURPOSE_STARTER_ROLES, SECOND_READER_DUTY, STARTER_TEAM_BASE, type Purpose } from "../src/purpose.js";

// BOS-3318: the fixed starter-team tables behind the setup guide's starter-team card (BOS-3258).
// starterRolesFor is covered in purpose.test.ts; these tests pin only the three tables it is built from.
describe("starter team tables (BOS-3318)", () => {
  it("offers the four base roles first, in order, with unique ids", () => {
    expect(STARTER_TEAM_BASE.map((r) => r.id)).toEqual(["scrum-master", "product-manager", "second-reader", "wiki-maintainer"]);
    expect(STARTER_TEAM_BASE.map((r) => r.name)).toEqual(["Scrum Master", "Product Manager", "Second reviewer", "Wiki Maintainer"]);
    expect(new Set(STARTER_TEAM_BASE.map((r) => r.id)).size).toBe(STARTER_TEAM_BASE.length);
  });

  it("has the base second reader carry SECOND_READER_DUTY", () => {
    expect(SECOND_READER_DUTY).toBe("second_reader");
    const reader = STARTER_TEAM_BASE.find((r) => r.secondReader);
    expect(reader?.id).toBe("second-reader");
    expect(reader?.duty).toBe(SECOND_READER_DUTY);
    // the sentinel duty is how the card finds the plain reader already hired, so only that role carries it
    expect(STARTER_TEAM_BASE.filter((r) => r.duty === SECOND_READER_DUTY)).toEqual([reader]);
  });

  it("adds each purpose's extra roles without repeating or dropping a base role", () => {
    expect(Object.keys(PURPOSE_STARTER_ROLES).sort()).toEqual([...PURPOSE_IDS].sort());
    const baseIds = new Set(STARTER_TEAM_BASE.map((r) => r.id));
    for (const purpose of PURPOSE_IDS) {
      const extras = PURPOSE_STARTER_ROLES[purpose];
      expect(extras.length, `${purpose} adds at least one extra role`).toBeGreaterThan(0);
      expect(new Set(extras.map((r) => r.id)).size, `${purpose} has unique role ids`).toBe(extras.length);
      // extras are additive: a purpose never shadows a base role, so every purpose keeps at least the base four.
      for (const r of extras) expect(baseIds.has(r.id), `${purpose}'s ${r.name} repeats a base role`).toBe(false);
    }
  });

  it("pins the extra roles each purpose brings on top of the base four", () => {
    const ids = (p: Purpose) => PURPOSE_STARTER_ROLES[p].map((r) => r.id);
    const templates = (p: Purpose) => PURPOSE_STARTER_ROLES[p].map((r) => r.template);
    expect(ids("code")).toEqual(["senior-developer", "security-reviewer"]);
    expect(templates("code")).toEqual(["senior-dev", "security-reviewer"]);
    expect(ids("documents")).toEqual(["writer"]);
    expect(templates("documents")).toEqual(["writer"]);
    expect(ids("homelab")).toEqual(["infra-engineer"]);
    expect(templates("homelab")).toEqual(["senior-infra"]);
    expect(ids("media")).toEqual(["designer", "writer"]);
    expect(templates("media")).toEqual(["designer", "writer"]);
  });

  it("makes Code's second reader the Senior Developer, replacing the plain second reader", () => {
    // The card's list from the tables: the base roles, with Code's plain second reader swapped for its
    // Senior Developer, then the purpose's extras. This is the one purpose that does the swap.
    const team = (p: Purpose) => [
      ...STARTER_TEAM_BASE.filter((r) => !(p === "code" && r.id === "second-reader")),
      ...PURPOSE_STARTER_ROLES[p],
    ];
    const code = team("code");
    expect(code.some((r) => r.id === "second-reader")).toBe(false);
    expect(code.map((r) => r.id)).toContain("senior-developer");
    for (const purpose of PURPOSE_IDS) {
      if (purpose === "code") continue;
      expect(team(purpose).map((r) => r.id), `${purpose} keeps the plain second reader`).toContain("second-reader");
    }
    // Every purpose's card still offers at least four roles.
    for (const purpose of PURPOSE_IDS) expect(team(purpose).length, `${purpose} offers at least four roles`).toBeGreaterThanOrEqual(4);
  });
});
