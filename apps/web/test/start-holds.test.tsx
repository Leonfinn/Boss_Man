// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPromise, type StartHold } from "@boss-man/shared";
import type { Company } from "../src/api";
import { StartBlockBar, type StartBlock } from "../src/components/StartBlock";
import { Setup } from "../src/pages/Setup";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const fence = (extra: Partial<StartHold> = {}): StartHold => ({ code: "fence", companyName: "App Co", ...extra });

describe("the red bar reads the shared holds (BOS-5074)", () => {
  const block = (holds: StartHold[], extra: Partial<StartBlock> = {}): StartBlock => ({ items: [], noFunding: [], holds, companyId: "c1", companyName: "App Co", ...extra });

  it("says why a fence hold stops agents, with a Choose button to the card (or the runner page when no card exists yet)", () => {
    const { rerender } = render(<StartBlockBar block={block([fence({ cardId: "d1" })])} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("Your agents can't start yet.");
    expect(bar.textContent).toContain("This machine can't provide the agent fence, the lock that keeps each agent to its own files. Nothing starts until you choose what to do.");
    expect(screen.getByRole("link", { name: "Choose" }).getAttribute("href")).toBe("#/decisions/d1");
    rerender(<StartBlockBar block={block([fence()])} />);
    expect(screen.getByRole("link", { name: "Choose" }).getAttribute("href")).toBe("#/settings/c1/runner");
  });

  it("uses the stopped words when the owner already chose to keep agents stopped", () => {
    render(<StartBlockBar block={block([fence({ variant: "stopped" })])} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("Your agents are stopped, as you chose.");
    expect(screen.getByRole("link", { name: "Change this" }).getAttribute("href")).toBe("#/settings/c1/runner");
  });

  it("names the safety check failure after 15 minutes, with the runner page button", () => {
    render(<StartBlockBar block={block([{ code: "unproven", variant: "stale", companyName: "App Co" }])} />);
    const bar = screen.getByTestId("start-block-bar");
    expect(bar.textContent).toContain("Boss Man can't confirm that agents can work safely on this machine.");
    expect(screen.getByRole("link", { name: "Open the runner page" }).getAttribute("href")).toBe("#/settings/c1/runner");
  });

  it("leaves the company-paused line off the Dashboard but shows it with Resume in Decisions", () => {
    const holds: StartHold[] = [{ code: "company_paused", companyName: "App Co" }];
    const { container, rerender } = render(<StartBlockBar block={block(holds)} page="dashboard" />);
    expect(container.textContent).toBe("");
    rerender(<StartBlockBar block={block(holds)} />);
    expect(screen.getByTestId("start-block-bar").textContent).toContain("App Co is paused, so nothing new starts.");
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
  });

  it("says nothing for all work stopped, which has its own banner on every page", () => {
    const { container } = render(<StartBlockBar block={block([{ code: "all_paused", companyName: "App Co" }])} />);
    expect(container.textContent).toBe("");
  });
});

describe("the wizard tick uses the shared holds (Soo's section C)", () => {
  const company = {
    id: "c1",
    name: "App Co",
    mission: "Ship it",
    paused: false,
    agents: [{ id: "ceo1", name: "CEO", role: "ceo", agentKind: "claude", paused: false }],
  } as unknown as Company;
  const project = { id: "p1", companyId: "c1", name: "Site", repoUrl: null };

  function mock(holds: StartHold[]) {
    stubFetchByUrl({
      "/api/setup-progress": { dismissed: false, step: 7, companyId: "c1" },
      "/api/companies/c1/projects": [project],
      "/api/companies/c1/setup-checklist": [],
      "/api/companies/c1/start-block": { items: [], noFunding: [], holds, companyId: "c1", companyName: "App Co", someCanStart: true },
    });
  }

  it("does not promise 'starts straight away' with a fence hold; it names the choice and links to it", async () => {
    mock([fence({ cardId: "d1" })]);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Give it to CEO. They can't start until you choose how agents may work on this machine.")).toBeTruthy();
    expect(screen.queryByText(/starts straight away/)).toBeNull();
    expect(screen.getByRole("link", { name: "Choose now" }).getAttribute("href")).toBe("#/decisions/d1");
  });

  it("says what happens when the owner kept agents stopped, and when nothing is in the way", async () => {
    mock([fence({ variant: "stopped" })]);
    const { unmount } = render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Give it to CEO. They can't start while agents are stopped on this machine.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Change this" }).getAttribute("href")).toBe("#/settings/c1/runner");
    unmount();
    cleanup();
    mock([]);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Give it to CEO now. They start within a minute or so, if they are free.")).toBeTruthy();
  });

  it("has the exact table C words for each case, on the wizard and the Board's new-task form", () => {
    const base = { assigneeId: "ceo1", assigneeName: "CEO", companyName: "App Co", companyId: "c1" };
    const w = (block: Parameters<typeof startPromise>[0]["block"]) => startPromise({ ...base, block, mode: "wizard" })?.text;
    const b = (block: Parameters<typeof startPromise>[0]["block"]) => startPromise({ ...base, block, mode: "board" })?.text;
    expect(w(null)).toBe("Give it to CEO.");
    expect(w({ items: [], holds: [] })).toBe("Give it to CEO now. They start within a minute or so, if they are free.");
    expect(b({ items: [], holds: [] })).toBe("The CEO starts within a minute or so, if they are free.");
    expect(w({ items: [], noFunding: ["ceo1"], holds: [] })).toBe("Give it to CEO. They start once an account is connected.");
    expect(w({ items: [], noFunding: [], holds: [{ code: "runner" }] })).toBe("Give it to CEO. They start once the runner is connected.");
    expect(w({ items: [], noFunding: ["ceo1"], holds: [{ code: "runner" }] })).toBe("Give it to CEO. They start once an account and the runner are connected.");
    expect(w({ items: [], holds: [fence({ variant: "stopped" })] })).toBe("Give it to CEO. They can't start while agents are stopped on this machine.");
    expect(w({ items: [], holds: [{ code: "all_paused" }] })).toBe("Give it to CEO. They start once you resume all work.");
    expect(w({ items: [], holds: [{ code: "company_paused", companyName: "App Co" }] })).toBe("Give it to CEO. They start once App Co is resumed.");
    expect(w({ items: [], holds: [{ code: "agent_paused", agentName: "CEO" }] })).toBe("Give it to CEO. They start once you press Start next to their name on the Agents page.");
    expect(w({ items: [], holds: [{ code: "update" }] })).toBe("Give it to CEO. They start when they can; the task says what it is waiting for.");
  });
});
