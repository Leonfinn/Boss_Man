// BOS-3259: the starter rules, template lines and starter lessons every company gets, and the ones only the Code
// purpose adds. The wording is generic: no Boss Man Co, agent names, ticket numbers or this repository's scripts.
import { describe, expect, it } from "vitest";
import { AGENT_TEMPLATES, CEO_TEMPLATE, templateInstructions } from "../src/agent-templates.js";
import { BUILT_IN_RULES } from "../src/built-in-rules.js";
import { DEFAULT_TOGGLES, presetToggles } from "../src/purpose.js";
import { STARTER_LESSONS, STARTER_RULES_ALL, STARTER_RULES_CODE, builtInRulesFor } from "../src/starter-rules.js";

/** Words that tie text to Boss Man Co or its repository, so they can't ship in text every company reads. */
export const OWN_NAMES = /Boss Man Co\b|HolidayHours|Stainbeck|\bBOS-\d+|\bDR-\d+|check-quick|check-all|check-guards|request_check script|scripts\/|\b(?:Kit|Penfold|Geoffrey|Brains|Florence|Rod|Rex|Jane|Freddy|Dougal|Zebedee|Soo|Bungle|Sooty|Morph|Zippy|Yaffle|Bagpuss|Moony|Brian)\b/;

describe("starter rules (BOS-3259)", () => {
  it("every company's built-in guidance carries the 4 safety rules and the 5 generic starter rules, and no code rules", () => {
    const rules = builtInRulesFor(DEFAULT_TOGGLES);
    expect(rules).toEqual([...BUILT_IN_RULES, ...STARTER_RULES_ALL]);
    expect(STARTER_RULES_ALL).toHaveLength(5);
    const text = rules.join("\n");
    expect(text).toMatch(/stopgap/i); // R7
    expect(text).toMatch(/waits-on link/); // R9
    expect(text).toMatch(/confirmed on <kind of host>, <date>/); // R11
    expect(text).toMatch(/proves it received the request, not that it worked/); // R12
    expect(text).toMatch(/at most 2 tickets in progress/); // N6
    // None of the code rules (R4 scratch copies, R5 branches, R6 gate faults, R8 checks, which include recording a check failure's cause).
    for (const code of STARTER_RULES_CODE) expect(rules).not.toContain(code);
    expect(text).not.toMatch(/worktree|merge gate|typecheck/);
  });

  it("a company with no purpose or a documents purpose reads the generic rules only; the code purpose adds the 4 code rules", () => {
    expect(builtInRulesFor(null)).toEqual(builtInRulesFor(DEFAULT_TOGGLES));
    expect(builtInRulesFor(undefined)).toEqual(builtInRulesFor(DEFAULT_TOGGLES));
    expect(builtInRulesFor(presetToggles("documents"))).toEqual([...BUILT_IN_RULES, ...STARTER_RULES_ALL]);
    expect(builtInRulesFor(presetToggles("homelab"))).toEqual([...BUILT_IN_RULES, ...STARTER_RULES_ALL]);
    expect(builtInRulesFor(presetToggles("media"))).toEqual([...BUILT_IN_RULES, ...STARTER_RULES_ALL]);
    const code = builtInRulesFor(presetToggles("code"));
    expect(code).toEqual([...BUILT_IN_RULES, ...STARTER_RULES_ALL, ...STARTER_RULES_CODE]);
    expect(STARTER_RULES_CODE).toHaveLength(4);
    // The owner can turn the code rules off on their own, whatever the purpose.
    expect(builtInRulesFor({ ...presetToggles("code"), codeRules: false })).toEqual([...BUILT_IN_RULES, ...STARTER_RULES_ALL]);
  });

  it("keeps the four safety rules first and every starter rule a bullet, so the prompt reads as one list", () => {
    const rules = builtInRulesFor(presetToggles("code"));
    expect(rules.slice(0, BUILT_IN_RULES.length)).toEqual([...BUILT_IN_RULES]);
    expect(rules.slice(1).every((l) => l.startsWith("- "))).toBe(true);
  });

  it("names no Boss Man Co, agent, ticket number or this repository's scripts", () => {
    for (const line of [...STARTER_RULES_ALL, ...STARTER_RULES_CODE, ...STARTER_LESSONS]) expect(line).not.toMatch(OWN_NAMES);
    for (const t of [...AGENT_TEMPLATES, CEO_TEMPLATE]) for (const line of t.codeLines ?? []) expect(line, t.id).not.toMatch(OWN_NAMES);
  });
});

describe("starter lessons (BOS-3259)", () => {
  it("are the 4 process lessons, each one line the lessons section accepts", () => {
    expect(STARTER_LESSONS).toHaveLength(4);
    for (const l of STARTER_LESSONS) {
      expect(l.length).toBeLessThanOrEqual(240); // LESSON_MAX in the server's wiki.ts
      expect(l).not.toContain("\n");
    }
    expect(STARTER_LESSONS.join(" ")).toMatch(/every screen, card, command and message/);
    expect(STARTER_LESSONS.join(" ")).toMatch(/own check ticket/);
    expect(STARTER_LESSONS.join(" ")).toMatch(/owner check/);
    expect(STARTER_LESSONS.join(" ")).toMatch(/fail by design/);
  });
});

describe("template lines (BOS-3259)", () => {
  const byId = (id: string) => AGENT_TEMPLATES.find((t) => t.id === id)!;

  it("I3: the reviewer roles do reviews before other work", () => {
    for (const id of ["senior-dev", "security-reviewer", "adversarial-reviewer", "senior-infra"]) expect(byId(id).instructions, id).toMatch(/Reviews come first/);
    // Not a line for the builders.
    for (const id of ["engineer", "qa", "writer"]) expect(byId(id).instructions, id).not.toMatch(/Reviews come first/);
  });

  it("I15: the senior developer proves the cause before a fix", () => {
    expect(byId("senior-dev").instructions).toMatch(/Prove the cause before a fix/);
    expect(byId("engineer").instructions).not.toMatch(/Prove the cause/);
  });

  it("I23: the CEO template carries the four working rules", () => {
    const t = CEO_TEMPLATE.instructions;
    expect(t).toMatch(/give the exact steps: the button path or the command/);
    expect(t).toMatch(/Read the whole permission card/);
    expect(t).toMatch(/only the next one is Ready/);
    expect(t).toMatch(/Never make an instruction change or an owner approval the acceptance criterion/);
  });

  it("I8 and I25 are code lines: only a company with code rules on gets them, at the end before the hand-off line", () => {
    const sec = byId("security-reviewer");
    const eng = byId("engineer");
    const sen = byId("senior-dev");
    expect(sec.codeLines?.join("\n")).toMatch(/rolling follow-up/);
    expect(eng.codeLines?.join("\n")).toMatch(/before and an after screenshot/);
    expect(sen.codeLines?.join("\n")).toMatch(/before and an after screenshot/);
    // Without code rules the text is the template's, unchanged.
    for (const t of [sec, eng, sen]) {
      expect(templateInstructions(t, null)).toBe(t.instructions);
      expect(templateInstructions(t, DEFAULT_TOGGLES)).toBe(t.instructions);
      expect(templateInstructions(t, presetToggles("documents"))).toBe(t.instructions);
    }
    const withCode = templateInstructions(sec, presetToggles("code"));
    expect(withCode).toContain(sec.codeLines![0]);
    const lines = withCode.split("\n");
    expect(lines.at(-1)).toMatch(/^Hand off to:/);
    expect(lines.at(-2)).toBe(sec.codeLines![0]);
    // A template with no code lines is the same either way.
    expect(templateInstructions(byId("researcher"), presetToggles("code"))).toBe(byId("researcher").instructions);
  });
});
