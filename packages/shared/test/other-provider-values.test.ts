import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OTHER_PROVIDER_INTRO, OTHER_PROVIDER_STEPS, OTHER_PROVIDER_VALUES } from "../src/funding.js";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), "utf8");

describe("the other API providers' values (BOS-5078)", () => {
  const names = OTHER_PROVIDER_VALUES.flatMap((group) => group.values.map((v) => v.name));

  it("names the variables the runner reads for Amazon Bedrock, Microsoft Foundry and an LLM gateway", () => {
    expect(names).toEqual([
      "CLAUDE_CODE_USE_BEDROCK",
      "AWS_REGION",
      "AWS_BEARER_TOKEN_BEDROCK",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_FOUNDRY_RESOURCE",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_AUTH_TOKEN",
    ]);
    const runner = read("apps/runner/src/claude-auth.ts");
    for (const name of names) expect(runner, `${name} is read by the runner`).toContain(name);
  });

  it("matches the Funding help, and points the owner to Settings → Secrets and Funding", () => {
    const help = read("apps/web/src/pages/settings/Funding.tsx");
    for (const name of names) expect(help, `${name} is named in the Funding help`).toContain(name);
    expect(OTHER_PROVIDER_INTRO).toBe("These need more than one value, so you set them up in Settings instead of here.");
    expect(OTHER_PROVIDER_STEPS).toEqual([
      "Go to Settings → Secrets, choose Other under Add, and add each value below under exactly this name.",
      "Go to Settings → Funding and add a funding source for the provider.",
      'Come back to the "What pays for the CEO" step and choose it.',
    ]);
  });
});
