// BOS-2825, BOS-5088: pin the pure wording helpers for a refused credential or empty balance. They take no
// database, so this file imports only the service. Each card says what is wrong, the one next step (Rotate
// for the one token or key a company holds), and that this is a dead login rather than a usage limit.
import { describe, expect, it } from "vitest";
import { ANTHROPIC_NO_CREDIT, CLAUDE_TOKEN_PLACE, REFUSED_ANTHROPIC_KEY, REFUSED_CLAUDE } from "../src/services/loop-guards.js";

const who = "The CEO";
const CLOSING = "This card closes by itself once the account works again.";

describe("REFUSED_CLAUDE", () => {
  it("names the agent whose key was refused in a heading that ends with a full stop", () => {
    expect(REFUSED_CLAUDE(who).startsWith("The CEO can't work: Claude refused its token.\n\n")).toBe(true);
    expect(REFUSED_CLAUDE("Engineer").startsWith("Engineer can't work: Claude refused its token.\n\n")).toBe(true);
  });

  it("names the command that prints a new token and Rotate, not Add", () => {
    const text = REFUSED_CLAUDE(who);
    expect(text).toContain(CLAUDE_TOKEN_PLACE);
    expect(text).toContain("All stored secrets");
    expect(text).toContain("claude setup-token");
    expect(text).toContain("Rotate: new value");
    expect(text).toContain("press Rotate");
    expect(text).not.toContain("under Add");
    expect(text).not.toContain("choose which agents get it");
  });

  it("says waiting will not fix it", () => {
    expect(REFUSED_CLAUDE(who).toLowerCase()).toContain("waiting won't fix it");
  });

  it("says the card closes by itself once the account works again", () => {
    expect(REFUSED_CLAUDE(who)).toContain(CLOSING);
  });
});

describe("REFUSED_ANTHROPIC_KEY", () => {
  it("names the agent and the API key, then rotates the one the company holds", () => {
    expect(REFUSED_ANTHROPIC_KEY(who).startsWith("The CEO can't work: Anthropic refused its API key.\n\n")).toBe(true);
    expect(REFUSED_ANTHROPIC_KEY("Engineer").startsWith("Engineer can't work: Anthropic refused its API key.\n\n")).toBe(true);
    const text = REFUSED_ANTHROPIC_KEY(who);
    expect(text).toContain("platform.claude.com");
    expect(text).toContain("Create key");
    expect(text).toContain("All stored secrets");
    expect(text).toContain("Rotate: new value");
    expect(text).toContain("press Rotate");
    expect(text).toContain(CLOSING);
  });
});

describe("ANTHROPIC_NO_CREDIT", () => {
  it("sends the owner to Billing and says no new key is needed", () => {
    expect(ANTHROPIC_NO_CREDIT(who).startsWith("The CEO can't work: its Anthropic account has no credit left.\n\n")).toBe(true);
    const text = ANTHROPIC_NO_CREDIT(who);
    expect(text).toContain("platform.claude.com");
    expect(text).toContain("Billing");
    expect(text).toContain("You don't need a new key.");
    expect(text).toContain(CLOSING);
  });
});
