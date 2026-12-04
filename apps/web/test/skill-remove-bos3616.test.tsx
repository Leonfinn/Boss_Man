// @vitest-environment jsdom
// BOS-3616: the Skills screen's Remove action on a skill, with a confirm in its own words; a skill an agent holds goes to the
// server without a confirm and its plain refusal shows.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Skills } from "../src/pages/Skills";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const company: Company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, agents: [{ id: "a1", name: "Sooty", role: "worker", agentKind: "claude" } as Company["agents"][number]] };
const row = { id: "s1", name: "seo-audit", description: "Audits a site.", source: "link", sourceUrl: null, sourceRef: null, pack: null, packUrl: null, sizeBytes: 100, fileCount: 1, updatedAt: "2026-12-01T10:00:00Z", agents: [] as Array<{ id: string; name: string }> };
const detail = (agents: Array<{ id: string; name: string }>) => ({ ...row, agents, files: [{ path: "SKILL.md", size: 100, text: "---\nname: seo-audit\ndescription: Audits a site.\n---\n\nSteps.\n" }], requiresAddons: null, instructions: { path: "SKILL.md", body: "Steps.", empty: false, unreadable: false } });

describe("Remove a skill (BOS-3616)", () => {
  it("asks in the button's own words, then removes a skill nobody has", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    let gone = false;
    const fetchMock = stubFetchByUrl({
      "/api/companies/c1/skills/updates": {},
      "/api/companies/c1/skill-proposals": [],
      "/api/companies/c1/skills/elsewhere": [],
      "/api/companies/c1/skills/s1/history": [],
      "/api/companies/c1/skills": () => (gone ? [] : [row]),
      "/api/companies/c1/skills/s1": (_u: string, init?: RequestInit) => {
        if (init?.method === "DELETE") {
          gone = true;
          return new Response(null, { status: 204 });
        }
        return detail([]);
      },
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Skills company={company} />);
    fireEvent.click((await screen.findByText("seo-audit", { selector: "a span" })).closest("a")!);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]![0])).toMatch(/^Remove seo-audit from the library\?/);
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => String(u).endsWith("/skills/s1") && (i as RequestInit | undefined)?.method === "DELETE")).toBe(true));
    expect(await screen.findByText("No skills yet.")).toBeTruthy();
  });

  it("does not remove when the owner says no in the confirm", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const fetchMock = stubFetchByUrl({
      "/api/companies/c1/skills/updates": {},
      "/api/companies/c1/skill-proposals": [],
      "/api/companies/c1/skills/elsewhere": [],
      "/api/companies/c1/skills/s1/history": [],
      "/api/companies/c1/skills": [row],
      "/api/companies/c1/skills/s1": detail([]),
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Skills company={company} />);
    fireEvent.click((await screen.findByText("seo-audit", { selector: "a span" })).closest("a")!);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    expect(fetchMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === "DELETE")).toBe(false);
  });

  it("shows the server's plain reason, with no confirm, when an agent has the skill", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const reason = 'seo-audit can\'t be removed yet: Sooty still has it. Open the skill, untick that agent under "Who has it", save, then remove it.';
    const held = [{ id: "a1", name: "Sooty" }];
    vi.stubGlobal(
      "fetch",
      stubFetchByUrl({
        "/api/companies/c1/skills/updates": {},
        "/api/companies/c1/skill-proposals": [],
        "/api/companies/c1/skills/elsewhere": [],
        "/api/companies/c1/skills/s1/history": [],
      "/api/companies/c1/skills/elsewhere": [],
      "/api/companies/c1/skills/s1/history": [],
        "/api/companies/c1/skills": [{ ...row, agents: held }],
        "/api/companies/c1/skills/s1": (_u: string, init?: RequestInit) => (init?.method === "DELETE" ? new Response(JSON.stringify({ error: "skill", message: reason }), { status: 409, headers: { "content-type": "application/json" } }) : detail(held)),
      }),
    );
    render(<Skills company={company} />);
    fireEvent.click((await screen.findByText("seo-audit", { selector: "a span" })).closest("a")!);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    expect(await screen.findByText(reason)).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("offers no Remove on a built-in skill", async () => {
    const builtin = { ...row, source: "builtin" };
    vi.stubGlobal(
      "fetch",
      stubFetchByUrl({
        "/api/companies/c1/skills/updates": {},
        "/api/companies/c1/skill-proposals": [],
        "/api/companies/c1/skills/elsewhere": [],
        "/api/companies/c1/skills/s1/history": [],
      "/api/companies/c1/skills/elsewhere": [],
      "/api/companies/c1/skills/s1/history": [],
        "/api/companies/c1/skills": [builtin],
        "/api/companies/c1/skills/s1": { ...detail([]), source: "builtin" },
      }),
    );
    render(<Skills company={company} />);
    fireEvent.click((await screen.findByText("seo-audit", { selector: "a span" })).closest("a")!);
    await screen.findByText("Who has it");
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });
});
