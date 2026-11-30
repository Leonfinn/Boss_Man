// BOS-3100 (background lane): legacyOwn decides whether an old (unstacked) container belongs to
// this install, so only that install replaces it. Made-up values only: no real host, install or
// project details.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COMPANY_LABEL, LABEL, legacyOwn, NETGUARD_LABEL, STACK_LABEL } from "../src/spec.js";

const KEY = "com.example.install";
const own = { installLabel: `${KEY}=acme` };

const runnerLabels = (over: Record<string, string> = {}) => ({ [LABEL]: "1", [COMPANY_LABEL]: "app-co", ...over });
const guardLabels = (over: Record<string, string> = {}) => ({ [NETGUARD_LABEL]: "1", [COMPANY_LABEL]: "app-co", ...over });

describe("legacyOwn (BOS-2904, BOS-3015)", () => {
  it("is false when this launcher has no install label to identify itself with", () => {
    expect(legacyOwn(runnerLabels(), "runner", "app-co", {})).toBe(false);
    expect(legacyOwn(runnerLabels(), "runner", "app-co", { installLabel: "" })).toBe(false);
    expect(legacyOwn(runnerLabels(), "runner", "app-co", { installLabel: KEY })).toBe(false);
    expect(legacyOwn(runnerLabels(), "runner", "app-co", { installLabel: "=acme" })).toBe(false);
  });

  it("is false when the container has no labels at all", () => {
    expect(legacyOwn(undefined, "runner", "app-co", own)).toBe(false);
    expect(legacyOwn(null, "runner", "app-co", own)).toBe(false);
    expect(legacyOwn({}, "runner", "app-co", own)).toBe(false);
  });

  it("needs this kind's own Boss Man label set to exactly \"1\"", () => {
    expect(legacyOwn(runnerLabels({ [KEY]: "acme" }), "runner", "app-co", own)).toBe(true);
    expect(legacyOwn(guardLabels({ [KEY]: "acme" }), "netguard", "app-co", own)).toBe(true);
    expect(legacyOwn(runnerLabels({ [KEY]: "acme" }), "netguard", "app-co", own)).toBe(false);
    expect(legacyOwn(guardLabels({ [KEY]: "acme" }), "runner", "app-co", own)).toBe(false);
    expect(legacyOwn(runnerLabels({ [KEY]: "acme", [LABEL]: "true" }), "runner", "app-co", own)).toBe(false);
    expect(legacyOwn(runnerLabels({ [KEY]: "acme", [LABEL]: "" }), "runner", "app-co", own)).toBe(false);
  });

  it("needs this company's label, and only this company's", () => {
    expect(legacyOwn(runnerLabels({ [KEY]: "acme", [COMPANY_LABEL]: "other-co" }), "runner", "app-co", own)).toBe(false);
    const noCompany = runnerLabels({ [KEY]: "acme" });
    delete (noCompany as Record<string, string>)[COMPANY_LABEL];
    expect(legacyOwn(noCompany, "runner", "app-co", own)).toBe(false);
    expect(legacyOwn(runnerLabels({ [KEY]: "acme" }), "runner", "other-co", own)).toBe(false);
  });

  it("refuses a container that already carries a stack label, whatever it says", () => {
    expect(legacyOwn(runnerLabels({ [KEY]: "acme", [STACK_LABEL]: "staging" }), "runner", "app-co", own)).toBe(false);
    expect(legacyOwn(runnerLabels({ [KEY]: "acme", [STACK_LABEL]: "acme" }), "runner", "app-co", own)).toBe(false);
    expect(legacyOwn(runnerLabels({ [KEY]: "acme", [STACK_LABEL]: "" }), "runner", "app-co", own)).toBe(false);
    expect(legacyOwn(guardLabels({ [KEY]: "acme", [STACK_LABEL]: "acme" }), "netguard", "app-co", own)).toBe(false);
  });

  it("is true when the container carries this install's own label value", () => {
    expect(legacyOwn(runnerLabels({ [KEY]: "acme" }), "runner", "app-co", own)).toBe(true);
    expect(legacyOwn(guardLabels({ [KEY]: "acme" }), "netguard", "app-co", own)).toBe(true);
  });

  it("compares a value containing '=' as a whole", () => {
    const blue = { installLabel: `${KEY}=team=blue` };
    expect(legacyOwn(runnerLabels({ [KEY]: "team=blue" }), "runner", "app-co", blue)).toBe(true);
    expect(legacyOwn(runnerLabels({ [KEY]: "team" }), "runner", "app-co", blue)).toBe(false);
    expect(legacyOwn(runnerLabels({ [KEY]: "blue" }), "runner", "app-co", blue)).toBe(false);
    expect(legacyOwn(runnerLabels({ [KEY]: "team=blue=green" }), "runner", "app-co", blue)).toBe(false);
  });

  it("never claims a container stamped for another install, even if this install's folder is mounted", () => {
    const cfg = { ...own, dataRoot: "/srv/data" };
    const mine = [{ Source: path.join("/srv/data", "companies", "app-co") }];
    expect(legacyOwn(runnerLabels({ [KEY]: "other" }), "runner", "app-co", cfg, mine)).toBe(false);
  });

  it("a labeled container need not mount anything at all", () => {
    const labeled = runnerLabels({ [KEY]: "acme" });
    expect(legacyOwn(labeled, "runner", "app-co", own)).toBe(true);
    expect(legacyOwn(labeled, "runner", "app-co", own, [])).toBe(true);
    expect(legacyOwn(labeled, "runner", "app-co", own, null)).toBe(true);
  });

  it("without an install label on the container, needs this install's own company folder", () => {
    const cfg = { ...own, dataRoot: "/srv/data" };
    const dir = path.join("/srv/data", "companies", "app-co");
    expect(legacyOwn(runnerLabels(), "runner", "app-co", cfg, [{ Source: dir }])).toBe(true);
    expect(legacyOwn(runnerLabels(), "runner", "app-co", cfg, [{ Source: path.join(dir, "workspaces") }])).toBe(true);
    expect(legacyOwn(runnerLabels(), "runner", "app-co", cfg, [{ Source: path.join("/srv/data", "companies", "other-co") }])).toBe(false);
    expect(legacyOwn(runnerLabels(), "runner", "app-co", cfg, [{ Source: `${dir}-other` }])).toBe(false);
    expect(legacyOwn(runnerLabels(), "runner", "app-co", cfg, [])).toBe(false);
    expect(legacyOwn(runnerLabels(), "runner", "app-co", cfg, null)).toBe(false);
  });

  it("picks the matching mount out of several, ignoring the rest", () => {
    const cfg = { ...own, dataRoot: "/srv/data" };
    const dir = path.join("/srv/data", "companies", "app-co");
    const mounts = [{ Source: "/var/lib/docker/volumes/acme" }, { Source: undefined }, {}, { Source: path.join(dir, "runner-data") }];
    expect(legacyOwn(runnerLabels(), "runner", "app-co", cfg, mounts)).toBe(true);
  });

  it("cannot judge an unlabeled container without a data folder", () => {
    const mounts = [{ Source: path.join("/srv/data", "companies", "app-co") }];
    expect(legacyOwn(runnerLabels(), "runner", "app-co", own, mounts)).toBe(false);
    expect(legacyOwn(runnerLabels(), "runner", "app-co", { ...own, dataRoot: "" }, mounts)).toBe(false);
  });

  it("matches the folder at the Docker host's path when the data folder is a named volume", () => {
    const cfg = { ...own, dataRoot: "/inside/data", hostDataRoot: "/host/data" };
    const onHost = path.join("/host/data", "companies", "app-co");
    expect(legacyOwn(runnerLabels(), "runner", "app-co", cfg, [{ Source: onHost }])).toBe(true);
    expect(legacyOwn(runnerLabels(), "runner", "app-co", cfg, [{ Source: path.join("/inside/data", "companies", "app-co") }])).toBe(false);
  });

  it("uses the company slug in the folder it looks for", () => {
    const cfg = { ...own, dataRoot: "/srv/data" };
    expect(legacyOwn(runnerLabels({ [COMPANY_LABEL]: "blue-co" }), "runner", "blue-co", cfg, [{ Source: path.join("/srv/data", "companies", "blue-co") }])).toBe(true);
    expect(legacyOwn(runnerLabels({ [COMPANY_LABEL]: "blue-co" }), "runner", "blue-co", cfg, [{ Source: path.join("/srv/data", "companies", "app-co") }])).toBe(false);
  });
});
