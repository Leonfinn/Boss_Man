// BOS-3046 (background lane): the launcher's two pure install-identity helpers. otherInstall says
// whether a container is stamped by a different install; legacyActive says whether this launcher
// may claim the old (unstacked) container names. Made-up values only: no real host, install or
// project details.
import { describe, expect, it } from "vitest";
import { legacyActive, otherInstall } from "../src/spec.js";

const LABEL = "com.example.install";

describe("otherInstall (BOS-2904, BOS-3015)", () => {
  it("is false when this launcher has no install label to compare with", () => {
    expect(otherInstall({ [LABEL]: "acme" }, {})).toBe(false);
    expect(otherInstall({ [LABEL]: "acme" }, { installLabel: undefined })).toBe(false);
    expect(otherInstall({ [LABEL]: "acme" }, { installLabel: "" })).toBe(false);
    expect(otherInstall({ [LABEL]: "acme" }, { installLabel: LABEL })).toBe(false);
    expect(otherInstall({ [LABEL]: "acme" }, { installLabel: "=acme" })).toBe(false);
  });

  it("is false when the container has no labels, or none for this install's key", () => {
    const cfg = { installLabel: `${LABEL}=acme` };
    expect(otherInstall(undefined, cfg)).toBe(false);
    expect(otherInstall(null, cfg)).toBe(false);
    expect(otherInstall({}, cfg)).toBe(false);
    expect(otherInstall({ "com.example.other": "acme" }, cfg)).toBe(false);
    expect(otherInstall({ "boss-man.company": "app-co" }, cfg)).toBe(false);
  });

  it("is false when the container carries this install's own label value", () => {
    expect(otherInstall({ [LABEL]: "acme" }, { installLabel: `${LABEL}=acme` })).toBe(false);
  });

  it("is true when the container carries another install's value", () => {
    const cfg = { installLabel: `${LABEL}=acme` };
    expect(otherInstall({ [LABEL]: "other" }, cfg)).toBe(true);
    expect(otherInstall({ [LABEL]: "" }, cfg)).toBe(true);
    expect(otherInstall({ [LABEL]: "acme2" }, cfg)).toBe(true);
  });

  it("compares a value containing '=' as a whole", () => {
    const cfg = { installLabel: `${LABEL}=team=blue` };
    expect(otherInstall({ [LABEL]: "team=blue" }, cfg)).toBe(false);
    expect(otherInstall({ [LABEL]: "team" }, cfg)).toBe(true);
    expect(otherInstall({ [LABEL]: "blue" }, cfg)).toBe(true);
    expect(otherInstall({ [LABEL]: "team=blue=green" }, cfg)).toBe(true);
  });

  it("looks only at this install's key, so other labels never decide it", () => {
    const cfg = { installLabel: `${LABEL}=acme` };
    expect(otherInstall({ [LABEL]: "acme", "com.example.stack": "other" }, cfg)).toBe(false);
    expect(otherInstall({ "com.example.stack": "other" }, cfg)).toBe(false);
  });
});

describe("legacyActive (BOS-2904)", () => {
  it("is false when no stack is set, even with an install label", () => {
    expect(legacyActive({})).toBe(false);
    expect(legacyActive({ installLabel: `${LABEL}=acme` })).toBe(false);
    expect(legacyActive({ stack: undefined, installLabel: `${LABEL}=acme` })).toBe(false);
  });

  it("is true when the stack is the name the install label gives", () => {
    expect(legacyActive({ stack: "acme", installLabel: `${LABEL}=acme` })).toBe(true);
  });

  it("is true for a project that is rewritten into a stack name", () => {
    expect(legacyActive({ stack: "ab34fafd", installLabel: `${LABEL}=a-b` })).toBe(true);
    expect(legacyActive({ stack: "othertwo710135", installLabel: `${LABEL}=other_two` })).toBe(true);
    expect(legacyActive({ stack: "teamblue6e10f4", installLabel: `${LABEL}=team-blue` })).toBe(true);
  });

  it("is false when the stack is an explicit one the install label does not give", () => {
    expect(legacyActive({ stack: "staging", installLabel: `${LABEL}=acme` })).toBe(false);
    expect(legacyActive({ stack: "a-b", installLabel: `${LABEL}=a-b` })).toBe(false);
  });

  it("is false for the default project, whose install label gives no stack", () => {
    expect(legacyActive({ stack: "acme", installLabel: `${LABEL}=boss-man` })).toBe(false);
    expect(legacyActive({ stack: "boss-man", installLabel: `${LABEL}=boss-man` })).toBe(false);
  });

  it("is false when there is no install label, even with a named stack", () => {
    expect(legacyActive({ stack: "acme" })).toBe(false);
    expect(legacyActive({ stack: "acme", installLabel: undefined })).toBe(false);
    expect(legacyActive({ stack: "acme", installLabel: LABEL })).toBe(false);
  });

  it("lowercases the project, as the install name does", () => {
    expect(legacyActive({ stack: "acme", installLabel: `${LABEL}=ACME` })).toBe(true);
  });
});
