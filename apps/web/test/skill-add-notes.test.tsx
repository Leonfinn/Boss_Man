// @vitest-environment jsdom
// BOS-3613: adding a skill says which skills of a link were left out for having no instructions, and what an added
// skill leans on outside its folder, in the "Added …" line the owner already reads.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Company } from "../src/api";
import { Skills } from "../src/pages/Skills";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(cleanup);

const company: Company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, agents: [] };

describe("adding a skill (BOS-3613)", () => {
  it("shows what was left out and what to check, in the Added line", async () => {
    let added = false;
    const fetchMock = stubFetchByUrl({
      "/api/companies/c1/skills": (_url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? [
              { id: "s1", name: "full", sourceRef: "abc", notes: ["Left out: blank/SKILL.md has a name and description but no instructions after them, so the skill would do nothing when loaded.", "Check full before agents use it: it needs an outside account or key (GOOGLE_API_KEY)."] },
              { id: "s2", name: "again", sourceRef: "abc" },
            ]
          : added
            ? [{ id: "s1", name: "full", description: "d", source: "link", sourceUrl: null, sourceRef: "abc", pack: "o/r", packUrl: null, sizeBytes: 10, fileCount: 1, updatedAt: "2026-12-04T10:00:00Z", agents: [] }]
            : [],
      "/api/companies/c1/skills/*": [],
      "/api/companies/c1/skill-proposals": [],
    });
    render(<Skills company={company} />);
    fireEvent.change(await screen.findByLabelText("GitHub link to a repository, a folder or a SKILL.md"), { target: { value: "https://github.com/o/r/tree/main/skills" } });
    added = true;
    fireEvent.click(await screen.findByRole("button", { name: "Add" }));
    const banner = await screen.findByText(/^Added full, again\./);
    expect(banner.textContent).toBe(
      "Added full, again. Left out: blank/SKILL.md has a name and description but no instructions after them, so the skill would do nothing when loaded. Check full before agents use it: it needs an outside account or key (GOOGLE_API_KEY). Choose who has it below.",
    );
    expect(fetchMock.mock.calls.some(([u, i]) => String(u) === "/api/companies/c1/skills" && i?.method === "POST")).toBe(true);
  });
});
