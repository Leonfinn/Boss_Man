import { describe, expect, it } from "vitest";
import { AGENT_TEMPLATES } from "@boss-man/shared";
import { KEEP_AS_IS, templateChoices, templateInstructions } from "../src/services/import-role-templates.js";

// Row 145 of the untested-helpers list (BOS-3292): the three exports import-role-templates.ts
// leaves open. All read the fixed AGENT_TEMPLATES table; the rest of the file is tested elsewhere.

describe("templateChoices (BOS-3299)", () => {
  it("lists every agent template in table order, with just its id and title", () => {
    const choices = templateChoices();
    expect(choices).toHaveLength(AGENT_TEMPLATES.length);
    expect(choices).toEqual(AGENT_TEMPLATES.map((t) => ({ id: t.id, title: t.title })));
    for (const choice of choices) expect(Object.keys(choice).sort()).toEqual(["id", "title"]);
  });

  it("starts with the engineer template and holds no duplicate ids", () => {
    const choices = templateChoices();
    expect(choices[0]).toEqual({ id: "engineer", title: "Engineer" });
    expect(new Set(choices.map((c) => c.id)).size).toBe(choices.length);
  });
});

describe("templateInstructions (BOS-3299)", () => {
  it("returns the instructions belonging to each template id", () => {
    for (const t of AGENT_TEMPLATES) {
      expect(templateInstructions(t.id)).toBe(t.instructions);
      expect(templateInstructions(t.id)).toBeTruthy();
    }
  });

  it("returns null for an unknown id", () => {
    expect(templateInstructions("not-a-template")).toBeNull();
    expect(templateInstructions("")).toBeNull();
    expect(templateInstructions("ceo")).toBeNull();
    // KEEP_AS_IS is a choice, not a template, so it names no instructions.
    expect(templateInstructions(KEEP_AS_IS)).toBeNull();
  });
});

describe("KEEP_AS_IS (BOS-3299)", () => {
  it("is the owner's keep string, which is not a template id", () => {
    expect(KEEP_AS_IS).toBe("keep");
    expect(AGENT_TEMPLATES.some((t) => t.id === KEEP_AS_IS)).toBe(false);
  });
});
