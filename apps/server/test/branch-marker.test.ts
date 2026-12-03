// BRANCH_MARKER alone (BOS-3189, row 119): the fixed pattern for the start of a branch step, from which Boss Man reads
// the company's slug and whether the step applies when its deploy target "exists" or "is missing" (company-facts.ts and
// steps.ts). The R18 lint itself has its own tests (owner-form-steps.test.ts, owner-form-steps-fields.test.ts).
import { describe, expect, it } from "vitest";
import { BRANCH_MARKER } from "../src/services/owner-form-steps.js";

const read = (text: string) => {
  const m = BRANCH_MARKER.exec(text);
  return m ? { slug: m[1], condition: m[2], matched: m[0], rest: text.replace(BRANCH_MARKER, "") } : null;
};

describe("BRANCH_MARKER: the start of a branch step", () => {
  it("reads the slug and 'exists' from an exists branch", () => {
    expect(read("[if company.acme.deployTarget exists] use the address we hold")).toEqual({
      slug: "acme",
      condition: "exists",
      matched: "[if company.acme.deployTarget exists] ",
      rest: "use the address we hold",
    });
  });

  it("reads the slug and 'is missing' from a missing branch", () => {
    expect(read("[if company.my-co.deployTarget is missing] add a deploy target")).toEqual({
      slug: "my-co",
      condition: "is missing",
      matched: "[if company.my-co.deployTarget is missing] ",
      rest: "add a deploy target",
    });
  });

  it("allows leading whitespace on the step", () => {
    const m = read("   [if company.acme.deployTarget exists] check it");
    expect(m?.slug).toBe("acme");
    expect(m?.condition).toBe("exists");
    expect(m?.rest).toBe("check it");
  });

  it("ignores case, as the same step is often typed in sentence case", () => {
    const m = read("[IF Company.Acme.DeployTarget IS MISSING] add it");
    expect(m?.slug).toBe("Acme");
    expect(m?.condition).toBe("IS MISSING");
    expect(m?.rest).toBe("add it");
  });

  it("stops the marker at its closing bracket, leaving the step's words", () => {
    expect(read("[if company.acme.deployTarget exists]then add it")?.rest).toBe("then add it");
  });

  it("does not match a condition other than exists / is missing", () => {
    expect(read("[if company.acme.deployTarget is there] add it")).toBeNull();
    expect(read("[if company.acme.deployTarget is gone] add it")).toBeNull();
    expect(read("[if company.acme.deployTarget exists or is missing] add it")).toBeNull();
  });

  it("does not match without the 'company.' prefix, the brackets, or the deployTarget form", () => {
    expect(read("[if acme.deployTarget exists] add it")).toBeNull();
    expect(read("if company.acme.deployTarget exists, add it")).toBeNull();
    expect(read("[if company.acme.website exists] add it")).toBeNull();
    expect(read("[if company.acme.deployTarget] add it")).toBeNull();
  });

  it("does not match a marker that starts later in the line", () => {
    expect(read("Then [if company.acme.deployTarget exists] add it")).toBeNull();
  });

  it("does not match an empty or overlong slug", () => {
    expect(read("[if company..deployTarget exists] add it")).toBeNull();
    expect(read(`[if company.${"a".repeat(41)}.deployTarget exists] add it`)).toBeNull();
  });

  it("leaves an ordinary step untouched", () => {
    expect(read("Open Settings → Tools and deploys and add a deploy target.")).toBeNull();
  });
});
