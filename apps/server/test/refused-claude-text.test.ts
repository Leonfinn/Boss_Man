// BOS-2825, BOS-5088: pin the pure wording helpers for a refused credential or empty balance. They take no
// database, so this file imports only the service. Each card says what is wrong, the one next step (Rotate
// for the one token or key a company holds), and that this is a dead login rather than a usage limit.
import { describe, expect, it } from "vitest";
import { ANTHROPIC_NO_CREDIT, CLAUDE_TOKEN_PLACE, OTHER_ACCOUNT_PROBLEM, PROVIDER_NO_CREDIT, REFUSED_ANTHROPIC_KEY, REFUSED_CLAUDE, REFUSED_PROVIDER_KEY } from "../src/services/loop-guards.js";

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

describe("REFUSED_PROVIDER_KEY", () => {
  it("names the provider, sends the owner to its website and then to Rotate", () => {
    for (const [provider, label] of [["OpenAI", "OpenAI"], ["OpenRouter", "OpenRouter"], ["Ollama", "Ollama"], ["Synthetic", "Synthetic"]] as const) {
      const text = REFUSED_PROVIDER_KEY(who, provider);
      expect(text.startsWith(`The CEO can't work: ${label} refused its API key.\n\n`)).toBe(true);
      expect(text).toContain(`Sign in on ${provider}'s website and create a new API key.`);
      expect(text).toContain("Settings → Secrets");
      expect(text).toContain("All stored secrets");
      expect(text).toContain(`Open the old ${provider} key`);
      expect(text).toContain("Rotate: new value");
      expect(text).toContain(CLOSING);
    }
    expect(REFUSED_PROVIDER_KEY("Engineer", "OpenRouter").startsWith("Engineer can't work: OpenRouter refused its API key.\n\n")).toBe(true);
  });
});

describe("PROVIDER_NO_CREDIT", () => {
  it("sends the owner to the provider's billing page and says no new key is needed", () => {
    const text = PROVIDER_NO_CREDIT(who, "OpenAI");
    expect(text.startsWith("The CEO can't work: its OpenAI account has no credit left.\n\n")).toBe(true);
    expect(text).toContain("Sign in on OpenAI's website, open the billing page and buy some credit.");
    expect(text).toContain("You don't need a new key.");
    expect(text).toContain(CLOSING);
  });
});

describe("OTHER_ACCOUNT_PROBLEM", () => {
  it("names the account and shows the start of the error, without sending the owner to make a key first", () => {
    const text = OTHER_ACCOUNT_PROBLEM(who, "your AI account", "identity verification required");
    expect(text.startsWith("The CEO can't work: there is a problem with its AI account.\n\n")).toBe(true);
    expect(text).toContain("Boss Man can't fix this one, and it may not clear by itself.");
    expect(text).toContain("Sign in to your AI account on its provider's website");
    expect(text).toContain('The error was: "identity verification required"');
    expect(text).toContain(CLOSING);
  });
});
