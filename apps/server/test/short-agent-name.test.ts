import { describe, expect, it } from "vitest";
import { shortAgentName } from "../src/services/agent-setup.js";

// agent_setup matches a colleague by the part of the name before " - " (made-up names).
describe("shortAgentName", () => {
  it("cuts the role off a full name", () => {
    expect(shortAgentName("Kit - Permissions Developer")).toBe("Kit");
  });

  it("keeps a name with no role as it is", () => {
    expect(shortAgentName("Kit")).toBe("Kit");
  });

  it("cuts at the first separator only", () => {
    expect(shortAgentName("Kit - Senior Dev - Night")).toBe("Kit");
  });

  it("trims spaces around what is left", () => {
    expect(shortAgentName("  Kit  - Developer")).toBe("Kit");
  });

  it("does not cut a hyphen without spaces around it", () => {
    expect(shortAgentName("Anne-Marie - Developer")).toBe("Anne-Marie");
    expect(shortAgentName("Kit-Developer")).toBe("Kit-Developer");
  });

  it("gives an empty string for an empty name", () => {
    expect(shortAgentName("")).toBe("");
  });
});
