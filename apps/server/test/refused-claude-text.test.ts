// BOS-2825, BOS-5088: pin the pure wording helper for a refused Claude token. It takes no database,
// so this file imports only the service. The owner must be told what is wrong, where to paste a new
// token, and that this is a dead login rather than a usage limit to wait out.
import { describe, expect, it } from "vitest";
import { CLAUDE_TOKEN_PLACE, REFUSED_CLAUDE } from "../src/services/loop-guards.js";

const who = "The CEO";

describe("REFUSED_CLAUDE", () => {
  it("names the agent whose key was refused in the heading", () => {
    expect(REFUSED_CLAUDE(who).startsWith("The CEO can't work: Claude refused its token\n\n")).toBe(true);
    expect(REFUSED_CLAUDE("Engineer").startsWith("Engineer can't work: Claude refused its token\n\n")).toBe(true);
  });

  it("names where the new token goes and the command that prints it", () => {
    const text = REFUSED_CLAUDE(who);
    expect(text).toContain(CLAUDE_TOKEN_PLACE);
    expect(text).toContain("claude setup-token");
    expect(text).toContain("choose which agents get it and press Save");
  });

  it("says waiting will not fix it", () => {
    expect(REFUSED_CLAUDE(who).toLowerCase()).toContain("waiting won't fix it");
  });

  it("says the card closes by itself once the account works again", () => {
    expect(REFUSED_CLAUDE(who)).toContain("This card closes by itself once the account works again.");
  });
});
