// skillAllowed: which built-in skills a company's purpose toggles let through. Fixture skills only,
// so adding a real built-in never changes these results.
import { describe, expect, it } from "vitest";
import { skillAllowed, type BuiltinSkill } from "../src/services/builtin-skills.js";

const skill = (when?: BuiltinSkill["when"]): BuiltinSkill => ({ name: "fixture", description: "d", files: [], ...(when ? { when } : {}) });

describe("skillAllowed", () => {
  it("lets an ungated skill through for every toggle shape", () => {
    expect(skillAllowed(skill())).toBe(true);
    expect(skillAllowed(skill(), null)).toBe(true);
    expect(skillAllowed(skill(), {})).toBe(true);
    expect(skillAllowed(skill(), { codeLessonSkills: false, homelabSkills: false })).toBe(true);
  });

  it("refuses a gated skill when toggles are missing, null or empty (those toggles default off)", () => {
    expect(skillAllowed(skill(["codeLessonSkills"]))).toBe(false);
    expect(skillAllowed(skill(["codeLessonSkills"]), null)).toBe(false);
    expect(skillAllowed(skill(["codeLessonSkills"]), {})).toBe(false);
  });

  it("lets a gated skill through when its toggle is on, and refuses it when explicitly off", () => {
    expect(skillAllowed(skill(["codeLessonSkills"]), { codeLessonSkills: true })).toBe(true);
    expect(skillAllowed(skill(["codeLessonSkills"]), { codeLessonSkills: false })).toBe(false);
  });

  it("ignores toggles the skill does not name", () => {
    expect(skillAllowed(skill(["codeLessonSkills"]), { homelabSkills: true })).toBe(false);
  });

  it("with several toggles, one on is enough", () => {
    const s = skill(["codeLessonSkills", "homelabSkills"]);
    expect(skillAllowed(s, { homelabSkills: true })).toBe(true);
    expect(skillAllowed(s, { codeLessonSkills: true })).toBe(true);
    expect(skillAllowed(s, { codeLessonSkills: false, homelabSkills: false })).toBe(false);
    expect(skillAllowed(s, {})).toBe(false);
  });

  it("an empty `when` list gates nothing in, since no toggle can be on", () => {
    expect(skillAllowed(skill([]), { codeLessonSkills: true })).toBe(false);
  });

  it("a toggle left unset falls back to its default, which is on for usabilityGateNoCode", () => {
    expect(skillAllowed(skill(["usabilityGateNoCode"]), {})).toBe(true);
    expect(skillAllowed(skill(["usabilityGateNoCode"]), null)).toBe(true);
    expect(skillAllowed(skill(["usabilityGateNoCode"]), { usabilityGateNoCode: false })).toBe(false);
  });
});
