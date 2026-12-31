import { describe, expect, it } from "vitest";
import { AGENT_TEMPLATES, REVIEWS_FIRST } from "../src/agent-templates.js";
import { effectiveToggles, effectiveValues, purposeChangesFrom, PURPOSE_TOGGLES } from "../src/purpose.js";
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
describe("the real state of each toggle (BOS-3941)", () => {
  // A company that never picked a purpose but runs a merge train (the owner's screenshot, 7 Dec).
  const unset = effectiveToggles({ purpose: null, stored: null, mergeTrainOn: true });

  it("shows the merge train On when the server-wide switch is on, whatever is stored, with purpose set or not", () => {
    expect(unset.mergeTrain).toMatchObject({ value: true, source: "merge-train-setting", editable: false });
    expect(unset.mergeTrain.where).toContain("Settings → Server and runner → Limits and checks");
    // The stored Off from the Code preset must not hide a train that is on.
    expect(effectiveToggles({ purpose: "code", stored: presetToggles("code"), mergeTrainOn: true }).mergeTrain.value).toBe(true);
    expect(effectiveToggles({ purpose: "code", stored: { ...presetToggles("code"), mergeTrain: true }, mergeTrainOn: false }).mergeTrain.value).toBe(false);
  });

  it("with no purpose, each box shows what the behaviour really does, not the stored table", () => {
    expect(unset.setupCodeSteps).toMatchObject({ value: true, source: "built-in", editable: false });
    expect(unset.documentsCloseWithoutRepo.value).toBe(false);
    // Boss Man applies the usability gate to no-code tickets only once a purpose is set, so the box reads Off (DEFAULT_TOGGLES says On).
    expect(DEFAULT_TOGGLES.usabilityGateNoCode).toBe(true);
    expect(unset.usabilityGateNoCode).toMatchObject({ value: false, source: "built-in" });
    expect(unset.hireRolesFirst.value).toEqual([]);
    expect(unset.codeRules.value).toBe(false);
    for (const k of PURPOSE_TOGGLES.filter((x) => x !== "mergeTrain")) expect(unset[k].editable).toBe(false);
  });

  it.each(PURPOSE_TOGGLES)("every toggle: %s shows the value its behaviour reads, with a purpose set or not", (k) => {
    // What each behaviour reads with no purpose, from the server code: the code steps show; the other three purpose-gated
    // behaviours (no-repo review, usability gate, hire roles) are off; the starter rules and skills read the stored value (off);
    // the merge train is the live switch.
    const noPurpose: Record<string, boolean | string[]> = { setupCodeSteps: true, hireRolesFirst: [], documentsCloseWithoutRepo: false, usabilityGateNoCode: false, codeRules: false, codeLessonSkills: false, homelabSkills: false, mergeTrain: true };
    expect(effectiveToggles({ purpose: null, stored: null, mergeTrainOn: true })[k].value).toEqual(noPurpose[k]);
    if (k === "mergeTrain") expect(effectiveToggles({ purpose: null, stored: null, mergeTrainOn: false })[k].value).toBe(false);
    // With a purpose set, the stored value is what is read (the merge train excepted).
    const stored = presetToggles("homelab");
    const expected = k === "mergeTrain" ? false : stored[k];
    expect(effectiveToggles({ purpose: "homelab", stored, mergeTrainOn: false })[k].value).toEqual(expected);
  });

  it("BOS-5137: ignores legacy stored values for the removed toggles", () => {
    const legacy = { ...presetToggles("documents"), decisionRecords: true, infraReviewOffered: true } as unknown as Record<string, boolean | string[]>;
    const states = effectiveToggles({ purpose: "documents", stored: legacy as never, mergeTrainOn: false });
    for (const old of ["decisionRecords", "infraReviewOffered"]) {
      expect(PURPOSE_TOGGLES).not.toContain(old);
      expect(states).not.toHaveProperty(old);
      expect(toggleChanges(legacy, presetToggles("documents")).map((c) => c.toggle)).not.toContain(old);
    }
  });

  it("with a purpose set, the boxes show the stored values and can be changed", () => {
    const s = effectiveToggles({ purpose: "documents", stored: { ...presetToggles("documents"), codeRules: true }, mergeTrainOn: false });
    expect(s.codeRules).toMatchObject({ value: true, source: "stored", editable: true });
    expect(s.setupCodeSteps.value).toBe(false);
    expect(s.hireRolesFirst.value).toEqual(["Writer", "Researcher"]);
  });

  it("lists a purpose's changes from the real state, and leaves the merge train out", () => {
    const { changes, kept } = purposeChangesFrom(unset, presetToggles("code"));
    const names = changes.map((c) => c.toggle);
    // Not set → Code really turns the usability gate On, and the preset's merge train Off is never offered.
    expect(names).toContain("usabilityGateNoCode");
    expect(changes.find((c) => c.toggle === "usabilityGateNoCode")).toMatchObject({ from: false, to: true });
    expect(names).not.toContain("mergeTrain");
    expect(kept).toEqual([expect.objectContaining({ toggle: "mergeTrain", value: true })]);
    expect(effectiveValues(unset).mergeTrain).toBe(true);
  });
});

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

  it("BOS-5127 (I3): gives the plain second reader the reviews-first line the other reviewers get", () => {
    for (const id of ["documents", "homelab", "media"] as const) {
      const reader = starterRolesFor(id).find((r) => r.secondReader);
      expect(reader?.instructions, `${id}'s second reader`).toContain(REVIEWS_FIRST);
      expect(reader?.instructions, `${id}'s second reader`).toMatch(/Reviews come first/);
    }
  });
});
