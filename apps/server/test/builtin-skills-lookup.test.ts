// BOS-2939: the two lookups over the built-ins Boss Man ships. `builtinSkill` finds one by exactly
// its name (or null), and `builtinSkillsForTemplate` names the built-ins a hire on a template gets
// by default, in the order they are declared and only for an exact template match.
import { describe, expect, it } from "vitest";
import { BUILTIN_SKILL_NAMES, BUILTIN_SKILLS, builtinSkill, builtinSkillsForTemplate, skillTemplates } from "../src/services/builtin-skills.js";

describe("builtinSkill (BOS-2939)", () => {
  it("finds every built-in by its exact name, as the same object from BUILTIN_SKILLS", () => {
    for (const skill of BUILTIN_SKILLS) {
      expect(builtinSkill(skill.name)).toBe(skill);
    }
  });

  it("gives the same object for a name that appears once, and it carries the skill's files", () => {
    const skill = BUILTIN_SKILLS[0]!;
    const found = builtinSkill(skill.name);
    expect(found).toBe(skill);
    expect(found!.files.map((f) => f.path)).toContain("SKILL.md");
  });

  it("returns null for a name no built-in has", () => {
    expect(builtinSkill("no-such-skill")).toBeNull();
    expect(builtinSkill("")).toBeNull();
    expect(builtinSkill("   ")).toBeNull();
  });

  it("matches the whole name only: no prefix, suffix, case or spacing fuzz", () => {
    const name = BUILTIN_SKILLS[0]!.name;
    expect(builtinSkill(name.slice(0, -1))).toBeNull();
    expect(builtinSkill(`${name}-extra`)).toBeNull();
    expect(builtinSkill(` ${name}`)).toBeNull();
    expect(builtinSkill(name.toUpperCase() === name ? name.toLowerCase() : name.toUpperCase())).toBeNull();
  });

  it("does not treat a prototype name as a built-in", () => {
    expect(builtinSkill("toString")).toBeNull();
    expect(builtinSkill("constructor")).toBeNull();
  });
});

describe("builtinSkillsForTemplate (BOS-2939)", () => {
  it("names the built-ins declared for the product-manager template, in declaration order", () => {
    // BOS-3259: the product manager also holds two of the starter lesson skills (every company's), so its list is
    // the three product-manager skills first, then those, in declaration order. A gated skill never shows without toggles.
    const expected = BUILTIN_SKILLS.filter((s) => skillTemplates(s).includes("product-manager") && !s.when).map((s) => s.name);
    expect(expected.slice(0, 3)).toEqual(["pm-align-work-to-features", "pm-roadmap-and-portal", "pm-milestones"]);
    expect(builtinSkillsForTemplate("product-manager")).toEqual(expected);
  });

  it("returns every name it gives as something builtinSkill can find", () => {
    for (const name of builtinSkillsForTemplate("product-manager")) {
      expect(builtinSkill(name)).not.toBeNull();
    }
  });

  it("returns only names from BUILTIN_SKILL_NAMES", () => {
    for (const name of builtinSkillsForTemplate("product-manager")) {
      expect(BUILTIN_SKILL_NAMES).toContain(name);
    }
  });

  it("returns an empty list when there is no template", () => {
    expect(builtinSkillsForTemplate(null)).toEqual([]);
    expect(builtinSkillsForTemplate(undefined)).toEqual([]);
    expect(builtinSkillsForTemplate("")).toEqual([]);
  });

  it("returns an empty list for a template with no built-ins, and for anything that is not a template", () => {
    // BOS-3494: an engineer now gets the ungated outcome-first-design by default; its code skills stay gated.
    expect(builtinSkillsForTemplate("engineer")).toEqual(["outcome-first-design"]);
    expect(builtinSkillsForTemplate("writer")).toEqual([]);
    expect(builtinSkillsForTemplate("no-such-template")).toEqual([]);
    expect(builtinSkillsForTemplate("product-manager-extra")).toEqual([]);
    expect(builtinSkillsForTemplate("PRODUCT-MANAGER")).toEqual([]);
  });

  it("never treats a skill whose template is absent as belonging to the empty template", () => {
    const untemplated = BUILTIN_SKILLS.filter((s) => !skillTemplates(s).length).map((s) => s.name);
    const fromEmptyTemplate = builtinSkillsForTemplate("");
    for (const name of untemplated) expect(fromEmptyTemplate).not.toContain(name);
  });
});
