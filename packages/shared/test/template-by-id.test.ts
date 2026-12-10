import { describe, expect, it } from "vitest";
import { AGENT_TEMPLATES } from "../src/agent-templates.js";
import { templateById } from "../src/recommended-setup.js";

// templateById finds a hire template by its id, or gives undefined; an empty or missing id never matches.
describe("templateById", () => {
  it("finds every listed template by its own id", () => {
    expect(AGENT_TEMPLATES.length).toBeGreaterThan(0);
    for (const t of AGENT_TEMPLATES) expect(templateById(t.id)).toBe(t);
  });

  it("gives undefined for an id no template has", () => {
    expect(templateById("no-such-template")).toBeUndefined();
  });

  it("gives undefined for a missing or empty id", () => {
    expect(templateById(undefined)).toBeUndefined();
    expect(templateById(null)).toBeUndefined();
    expect(templateById("")).toBeUndefined();
  });

  it("matches the id exactly: case and spaces count", () => {
    const id = AGENT_TEMPLATES[0]!.id;
    expect(templateById(id.toUpperCase() === id ? id.toLowerCase() : id.toUpperCase())).toBeUndefined();
    expect(templateById(` ${id} `)).toBeUndefined();
  });
});
