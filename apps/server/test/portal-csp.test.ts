// BOS-3514 (row 204): PORTAL_CSP is the Content-Security-Policy sent with the public feedback portal.
// It is one fixed string; the Fastify routes beside it are not under test here. The portal is the only
// part of Boss Man meant for people other than the owner, so the test pins that the page is locked to
// this origin: no inline script or style, no other host, no framing, no plugins.
import { describe, expect, it } from "vitest";
import { PORTAL_CSP } from "../src/portal.js";

function directives(): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of PORTAL_CSP.split(";")) {
    const bits = part.trim().split(/\s+/).filter(Boolean);
    if (bits.length) map.set(bits[0]!, bits.slice(1));
  }
  return map;
}

describe("PORTAL_CSP", () => {
  it("pins every directive and its sources, in order (row 204)", () => {
    expect(PORTAL_CSP).toBe(
      "default-src 'self'; img-src 'self' data:; font-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    );
  });

  it("locks the page to this origin for scripts, styles, fonts and connections", () => {
    const d = directives();
    expect(d.get("default-src")).toEqual(["'self'"]);
    expect(d.get("script-src")).toEqual(["'self'"]);
    expect(d.get("style-src")).toEqual(["'self'"]);
    expect(d.get("font-src")).toEqual(["'self'"]);
    expect(d.get("connect-src")).toEqual(["'self'"]);
  });

  it("never allows inline or eval'd script or style", () => {
    expect(PORTAL_CSP).not.toContain("unsafe-inline");
    expect(PORTAL_CSP).not.toContain("unsafe-eval");
    expect(PORTAL_CSP).not.toContain("*");
  });

  it("refuses framing and plugins, and fixes the base and form targets", () => {
    const d = directives();
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
    expect(d.get("object-src")).toEqual(["'none'"]);
    expect(d.get("base-uri")).toEqual(["'none'"]);
    expect(d.get("form-action")).toEqual(["'self'"]);
  });

  it("allows images from this origin and data: only", () => {
    expect(directives().get("img-src")).toEqual(["'self'", "data:"]);
  });
});
