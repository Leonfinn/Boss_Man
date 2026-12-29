// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { starterRolesFor, SECOND_READER_DUTY } from "@boss-man/shared";
import type { Company } from "../src/api";
import { Board } from "../src/pages/Board";
import { FirstScreenSetup, dismissFirstScreen, firstScreenDismissed, needsFirstScreen, starterTeamAlreadyHired } from "../src/pages/Setup";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-3864: a new company created with a purpose must see what pays for the CEO and then its starter team to approve
// before any project question, and a company that skips the purpose sees the purpose prompt first. Both screens offer
// a way onward, and a completed or skipped screen is remembered rather than returning on every visit.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const ceo = { id: "ceo-1", companyId: "c-first", name: "CEO", role: "ceo" as const, agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: "f1", paused: false, starred: false, duty: null };
const company: Company = { id: "c-first", name: "Code Co", mission: null, paused: false, purpose: "code", agents: [ceo] };
const unfunded: Company = { ...company, agents: [{ ...ceo, fundingSourceId: null }] };

function stub(roles: ReturnType<typeof starterRolesFor>, hired = false) {
  return stubFetchByUrl({
    "/api/companies/c-first/starter-team": (_url: string, init?: RequestInit) => (init?.method === "POST" ? { hired: ["Senior Developer"], skipped: [] } : { purpose: "code", roles, hired }),
    "/api/funding-sources": [{ id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic" }],
    "/api/companies/c-first/funding-sources": [{ id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic" }],
    "/api/agents/ceo-1": { ok: true },
    "/api/companies/c-first": { ok: true },
  });
}

describe("new-company first screen (BOS-3864)", () => {
  it("needs the first screen until the owner moves past it, whether or not a purpose was picked", () => {
    const withPurpose = { ...company, purpose: "code" as const };
    expect(needsFirstScreen([withPurpose], false, null)?.id).toBe("c-first");
    expect(needsFirstScreen([{ ...company, purpose: null, agents: [] }], false, null)?.id).toBe("c-first");
    expect(needsFirstScreen([withPurpose], true, null)).toBeNull();
    expect(needsFirstScreen([withPurpose], false, "c-first")).toBeNull();
    expect(needsFirstScreen([withPurpose, { ...withPurpose, id: "c2" }], false, null)).toBeNull();
  });

  it("BOS-3586 review: the first-screen CEO picker lists only accounts this company can use", async () => {
    const roles = starterRolesFor("code");
    const own = { id: "f1", name: "Our Claude", kind: "subscription", provider: "anthropic" };
    stubFetchByUrl({
      "/api/companies/c-first/funding-sources": [own],
      "/api/funding-sources": [own, { id: "other", name: "Other Co Claude", kind: "subscription", provider: "anthropic" }],
      "/api/companies/c-first/starter-team": { purpose: "code", roles, hired: false },
      "/api/agents/ceo-1": { ok: true },
      "/api/companies/c-first": { ok: true },
    });
    render(<FirstScreenSetup company={unfunded} onChanged={() => {}} onDone={() => {}} />);
    const select = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
    await waitFor(() => expect([...select.options].map((o) => o.textContent)).toEqual(["Choose an account", "Our Claude"]));
    expect([...select.options].some((o) => o.textContent?.includes("Other Co"))).toBe(false);
  });

  it("asks what pays for the CEO before the team when the purpose is set, then shows the team once chosen", async () => {
    stub(starterRolesFor("code"), false);
    const onChanged = vi.fn();
    render(<FirstScreenSetup company={unfunded} onChanged={onChanged} onDone={() => {}} />);
    expect(screen.getByRole("heading", { name: "What pays for the CEO" })).toBeTruthy();
    expect(screen.queryByText("Senior Developer")).toBeNull();
    const select = await screen.findByLabelText("The CEO runs on");
    await waitFor(() => expect((select as HTMLSelectElement).querySelectorAll("option").length).toBe(2));
    fireEvent.change(select, { target: { value: "f1" } });
    expect(await screen.findByRole("heading", { name: "Approve your starter team" })).toBeTruthy();
    expect(await screen.findByText("Senior Developer")).toBeTruthy();
    expect(onChanged).toHaveBeenCalled();
  });

  it("shows the starter team to approve when the purpose is set and the CEO is paid for, then offers the way onward", async () => {
    stub(starterRolesFor("code"));
    const onDone = vi.fn();
    render(<FirstScreenSetup company={company} onChanged={() => {}} onDone={onDone} />);
    expect(screen.getByRole("heading", { name: "Approve your starter team" })).toBeTruthy();
    expect(await screen.findByText("Senior Developer")).toBeTruthy();
    expect(screen.queryByText(/No projects yet/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Do this later" }));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(firstScreenDismissed("c-first")).toBe(true);
  });

  it("offers Continue once the starter team is hired", async () => {
    stub(starterRolesFor("code"), true);
    const onDone = vi.fn();
    render(<FirstScreenSetup company={company} onChanged={() => {}} onDone={onDone} />);
    expect(await screen.findByText(/Your starter team is set up/)).toBeTruthy();
    const go = await screen.findByRole("button", { name: "Continue to create your first project" });
    fireEvent.click(go);
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it("shows the purpose prompt first when the purpose was skipped, and Skip moves on and is remembered", async () => {
    stub([]);
    const onDone = vi.fn();
    render(<FirstScreenSetup company={{ ...company, purpose: null }} onChanged={() => {}} onDone={onDone} />);
    expect(screen.getByRole("heading", { name: "Pick what this company is for" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(needsFirstScreen([{ ...company, purpose: null, agents: [] }], false, null)).toBeNull();
  });

  it("does not show the first screen once the starter team is already hired", () => {
    const roles = starterRolesFor("code");
    const hiredAgents: Company["agents"] = [
      ceo,
      ...roles.map((r, i) => ({
        id: `a${i}`,
        companyId: "c-first",
        name: r.name,
        role: "worker" as const,
        agentKind: "claude",
        model: "claude-opus-4-5",
        fundingSourceId: "f1",
        paused: false,
        starred: false,
        duty: r.duty ?? null,
        template: r.template ?? null,
      })),
    ];
    // The wiki maintainer is only hired once unpaused; the paused one from company creation does not count.
    const withPausedWiki: Company = {
      ...company,
      agents: [...hiredAgents.filter((a) => a.template !== null || a.duty === SECOND_READER_DUTY), { ...hiredAgents[1]!, id: "paused-wiki", name: "Wiki Maintainer", template: null, duty: "wiki", paused: true }],
    };
    expect(starterTeamAlreadyHired(withPausedWiki)).toBe(false);
    const hired: Company = { ...company, agents: hiredAgents };
    expect(starterTeamAlreadyHired(hired)).toBe(true);
    expect(needsFirstScreen([hired], false, null)).toBeNull();
  });

  it("coming back after leaving does not reintroduce a skipped first screen", () => {
    expect(needsFirstScreen([company], false, null)?.id).toBe("c-first");
    dismissFirstScreen("c-first");
    expect(needsFirstScreen([company], false, null)).toBeNull();
    // A different company still gets its own first screen.
    expect(needsFirstScreen([{ ...company, id: "c-other" }], false, null)?.id).toBe("c-other");
  });

  it("BOS-4646: keeps the first screen open after Hire so the owner sees who was hired, not 'No projects yet'", async () => {
    const roles = starterRolesFor("code");
    const hiredAgents: Company["agents"] = [
      ceo,
      ...roles.map((r, i) => ({
        id: `a${i}`,
        companyId: "c-first",
        name: r.name,
        role: "worker" as const,
        agentKind: "claude",
        model: "claude-opus-4-5",
        fundingSourceId: "f1",
        paused: false,
        starred: false,
        duty: r.duty ?? null,
        template: r.template ?? null,
      })),
    ];
    let hired = false;
    stubFetchByUrl({
      "/api/companies/c-first/starter-team": (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          hired = true;
          return { hired: roles.map((r) => r.name), skipped: [] };
        }
        return { purpose: "code", roles, hired };
      },
      "/api/companies/c-first/projects": [],
      "/api/risk-tiers": [],
    });
    function Harness() {
      const [companies, setCompanies] = useState<Company[]>([company]);
      return <Board companies={companies} projectId={undefined} go={() => {}} onCompaniesChanged={() => setCompanies([{ ...company, agents: hiredAgents }])} />;
    }
    render(<Harness />);
    expect(await screen.findByText("Senior Developer")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hire the starter team" }));
    expect(await screen.findByText(/Hired Scrum Master/)).toBeTruthy();
    expect(screen.queryByText(/No projects yet/)).toBeNull();
    expect(screen.getByRole("button", { name: "Continue to create your first project" })).toBeTruthy();
  });

  it("BOS-4646: does not crash when the company list loads empty and then has one company", async () => {
    stubFetchByUrl({
      "/api/companies/c-first/starter-team": { purpose: "code", roles: starterRolesFor("code"), hired: false },
      "/api/companies/c-first/projects": [],
      "/api/risk-tiers": [],
    });
    const props = { projectId: undefined, go: () => {}, onCompaniesChanged: () => {} };
    const { rerender } = render(<Board companies={[]} {...props} />);
    expect(screen.getByText("Start your first company")).toBeTruthy();
    rerender(<Board companies={[company]} {...props} />);
    expect(await screen.findByRole("heading", { name: "Approve your starter team" })).toBeTruthy();
    expect(await screen.findByText("Senior Developer")).toBeTruthy();
  });
});
