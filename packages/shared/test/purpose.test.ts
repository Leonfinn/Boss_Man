import { describe, expect, it } from "vitest";
import { AGENT_TEMPLATES } from "../src/agent-templates.js";
import { DEFAULT_TOGGLES, PURPOSES, PURPOSE_IDS, PURPOSE_PRESETS, presetToggles, purposeLabel, REVIEW_WORDING, reviewWording, starterRolesFor, toggleChanges } from "../src/purpose.js";

describe("review wording by purpose (BOS-3261)", () => {
  it("names the ordinary review for each purpose, and leaves 'not set' to the old wording", () => {
    expect(PURPOSE_IDS.map((p) => reviewWording(p)?.name)).toEqual(["Code review", "Document review", "Operations change review", "Media review"]);
    expect(reviewWording(null)).toBeNull();
    expect(reviewWording(undefined)).toBeNull();
    expect(reviewWording("documents")?.focus).not.toMatch(/test/i);
  });

  it("presets the no-repo review on for Documents, Homelab and Media and off for Code", () => {
    expect(PURPOSE_IDS.map((p) => PURPOSE_PRESETS[p].documentsCloseWithoutRepo)).toEqual([false, true, true, true]);
    expect(DEFAULT_TOGGLES.documentsCloseWithoutRepo).toBe(false);
  });
});

// BOS-3256: the purpose preset table and the "what will change" diff. The table is the BOS-3229 spec's B items,
// one column per purpose; a company with no purpose keeps every toggle at today's behaviour.
describe("company purpose presets (BOS-3256)", () => {
  it("has a label and a preset for each of the four purposes", () => {
    expect(PURPOSE_IDS).toEqual(["code", "documents", "homelab", "media"]);
    for (const id of PURPOSE_IDS) {
      expect(PURPOSES.find((p) => p.id === id)?.label).toBeTruthy();
      expect(PURPOSE_PRESETS[id]).toBeTruthy();
    }
    expect(purposeLabel(null)).toBe("Not set");
    expect(purposeLabel("code")).toBe("Code on git");
  });

  it("fills the setup-code-steps toggle on for Code only, and the hire roles from the spec", () => {
    expect(PURPOSE_PRESETS.code.setupCodeSteps).toBe(true);
    for (const id of ["documents", "homelab", "media"] as const) expect(PURPOSE_PRESETS[id].setupCodeSteps).toBe(false);
    expect(PURPOSE_PRESETS.code.hireRolesFirst).toEqual(["Senior Developer", "QA", "Security Reviewer", "Release Manager"]);
    expect(PURPOSE_PRESETS.documents.hireRolesFirst).toEqual(["Writer", "Researcher"]);
    expect(PURPOSE_PRESETS.homelab.hireRolesFirst).toEqual(["Senior Infrastructure Engineer"]);
    expect(PURPOSE_PRESETS.media.hireRolesFirst).toEqual(["Designer", "Writer"]);
  });

  it("names real Hire form templates in every preset, so no role it leads with is dropped", () => {
    // The Hire form matches a role by its exact template title (Agents.tsx); a title that isn't there vanishes
    // from the "For this company's purpose" list, leaving Homelab with nothing.
    const titles = new Set(AGENT_TEMPLATES.map((t) => t.title));
    for (const id of PURPOSE_IDS) for (const title of PURPOSE_PRESETS[id].hireRolesFirst) expect(titles, `${id} leads with ${title}`).toContain(title);
  });

  it("keeps today's behaviour in the defaults, so an unset purpose changes nothing", () => {
    // Today the setup guide shows the code steps and the usability gate applies to no-code features; the rest are off.
    expect(DEFAULT_TOGGLES).toMatchObject({ setupCodeSteps: true, usabilityGateNoCode: true, codeRules: false, mergeTrain: false });
    expect(DEFAULT_TOGGLES.hireRolesFirst).toEqual([]);
  });

  it("hands out a copy of the preset, so changing one never changes the table", () => {
    const a = presetToggles("code");
    a.hireRolesFirst.push("Someone");
    expect(PURPOSE_PRESETS.code.hireRolesFirst).not.toContain("Someone");
  });

  it("lists only the toggles a purpose would change from the company as it is now", () => {
    const changes = toggleChanges(DEFAULT_TOGGLES, presetToggles("documents"));
    const names = changes.map((c) => c.toggle);
    expect(names).toContain("setupCodeSteps");
    expect(names).toContain("documentsCloseWithoutRepo");
    expect(names).not.toContain("codeRules");
    // Nothing changes comparing a preset with itself.
    expect(toggleChanges(presetToggles("homelab"), presetToggles("homelab"))).toEqual([]);
  });
});

// BOS-3258: the starter team a new company is offered after its purpose. The four base roles plus the purpose's own
// extra roles from the spec's B table row "Starter team adds".
describe("starter team roles (BOS-3258)", () => {
  it("names real hire templates, so no role on the card points at a missing template", () => {
    const ids = new Set(AGENT_TEMPLATES.map((t) => t.id));
    for (const id of PURPOSE_IDS) for (const r of starterRolesFor(id)) if (r.template) expect(ids, `${id}'s ${r.name}`).toContain(r.template);
  });

  it("lists the four base roles for every purpose, plus the purpose's extras from the spec", () => {
    for (const id of PURPOSE_IDS) {
      const names = starterRolesFor(id).map((r) => r.name);
      expect(names).toEqual(expect.arrayContaining(["Scrum Master", "Product Manager", "Wiki Maintainer"]));
    }
    expect(starterRolesFor("documents").map((r) => r.name)).toContain("Writer");
    expect(starterRolesFor("homelab").map((r) => r.name)).toContain("Infrastructure Engineer");
    expect(starterRolesFor("media").map((r) => r.name)).toEqual(expect.arrayContaining(["Designer", "Writer"]));
    expect(starterRolesFor("code").map((r) => r.name)).toEqual(expect.arrayContaining(["Senior Developer", "Security Reviewer"]));
  });

  it("makes the Code second reader the Senior Developer and lists it once; other purposes keep a plain second reader", () => {
    const code = starterRolesFor("code");
    expect(code.filter((r) => r.secondReader).map((r) => r.name)).toEqual(["Senior Developer"]);
    expect(code.filter((r) => r.name === "Senior Developer").length).toBe(1);
    expect(code.some((r) => r.name === "Second reviewer")).toBe(false);
    for (const id of ["documents", "homelab", "media"] as const) {
      expect(starterRolesFor(id).filter((r) => r.secondReader).map((r) => r.name)).toEqual(["Second reviewer"]);
    }
  });

  it("gives the plain second reader the purpose's own review focus, so it reads that work as the purpose asks", () => {
    for (const id of ["documents", "homelab", "media"] as const) {
      const reader = starterRolesFor(id).find((r) => r.secondReader);
      expect(reader?.instructions, `${id}'s second reader`).toContain(REVIEW_WORDING[id].focus);
    }
  });
});
