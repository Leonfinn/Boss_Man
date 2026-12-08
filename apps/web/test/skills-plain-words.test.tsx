// @vitest-environment jsdom
// BOS-3649: the Skills page's line about skills that can't load names the program the agents run in, rather than
// the internal word "harness". A skill is only shown that line when every agent that has it runs in a program
// that can't load skills, so the page is given a real one: a Codex agent holds the skill (Codex loads no skills).
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Skills } from "../src/pages/Skills";
import { stubFetchByUrl } from "./stub-fetch";
import { waitMs } from "./load-scaled-wait";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company = {
  id: "c1",
  name: "Boss Man Co",
  mission: null,
  paused: false,
  agents: [{ id: "a1", name: "Sooty", role: "worker", agentKind: "codex" }],
} as unknown as Company;

const row = {
  id: "s1",
  name: "seo-audit",
  description: "Audits a site.",
  source: "written",
  sourceUrl: null,
  sourceRef: null,
  pack: null,
  packUrl: null,
  sizeBytes: 100,
  fileCount: 1,
  hasInstructions: true,
  updatedAt: "2026-12-01T10:00:00Z",
  agents: [{ id: "a1", name: "Sooty" }],
};

const detail = {
  ...row,
  files: [{ path: "SKILL.md", size: 100, text: "---\nname: seo-audit\ndescription: Audits a site.\n---\n\nSteps.\n" }],
  requiresAddons: null,
  instructions: { path: "SKILL.md", body: "Steps.", empty: false, unreadable: false },
};

describe("Skills page: the cannot-load line (BOS-3649)", () => {
  it("names the agent program in the tag's title, not 'harness'", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetchByUrl({
        "/api/companies/c1/skills/updates": {},
        "/api/companies/c1/skill-proposals": [],
        "/api/companies/c1/skills/elsewhere*": [],
        "/api/companies/c1/skills": [row],
        "/api/companies/c1/skills/s1": detail,
      }),
    );
    render(<Skills company={company} />);
    // The tag only shows when every agent holding the skill runs a program that can't load skills.
    const tag = await screen.findByTitle(/agent program that can't load skills/, {}, { timeout: waitMs() });
    expect(tag.title).toBe("Everyone who has it runs in an agent program that can't load skills, so it does nothing.");
    expect(tag.title.toLowerCase()).not.toContain("harness");
    expect(tag.textContent).toBe("Only agents that can't load skills");
  });
});
