// @vitest-environment jsdom
// BOS-4987: saving a setup step must refresh the sidebar's "Setup: N of 7" straight away, so it agrees with the
// wizard's ticks instead of waiting for the 60-second poll. The wait is short enough that the poll cannot satisfy it.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
  document.body.innerHTML = "";
});

describe("BOS-4987: sidebar setup count follows a saved wizard step", () => {
  it("shows the new setup count after a step saves a purpose, before the 60 s poll", { timeout: 180_000 }, async () => {
    let purpose: string | null = null;
    const project = { id: "p1", companyId: "c1", name: "Research", repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null };
    const company = () => ({ id: "c1", name: "Docs Co", mission: null, purpose, purposeToggles: null, paused: false, maxRunMinutes: 720, agents: [{ id: "a1", companyId: "c1", name: "CEO", role: "ceo", agentKind: "claude", model: null, fundingSourceId: null, paused: false, starred: false, duty: null }], projects: [project] });
    const checklist = () => {
      const done = !!purpose;
      return [
        { id: "company", label: "Say what the company is for", done },
        { id: "project", label: "Choose what you work on", done: true },
        { id: "runner", label: "Start the runner", done: false },
        { id: "credential", label: "Connect an account to run on", done: false },
        { id: "funding", label: "Choose what pays for the CEO", done: false },
        { id: "ticket", label: "Write a first ticket", done: false },
        { id: "merged", label: "First task finished", done: false },
      ];
    };
    stubFetchByUrl({
      "/api/setup": { needsSetup: false },
      "/api/me": { username: "leon" },
      "/api/preferences": { singleLetterKeys: true, pinnedPages: [], keyboardTipSeen: true },
      "/api/companies": () => [company()],
      // The step's save. Only a PATCH is expected here, so anything else is refused rather than answered.
      "/api/companies/c1": (url: string, init?: RequestInit) => {
        if (init?.method !== "PATCH") throw new Error(`no stub for ${init?.method ?? "GET"} ${url}`);
        purpose = (JSON.parse(String(init.body)) as { purpose?: string }).purpose ?? purpose;
        return company();
      },
      "/api/setup-progress": { dismissed: false, left: false, step: 1, companyId: "c1", work: "docs", firstMerge: null },
      "/api/companies/c1/setup-checklist": () => checklist(),
      "/api/companies/c1/projects": [project],
      "/api/companies/c1/grants": [],
      "/api/decisions": [],
      "/api/decisions/advised": [],
      "/api/decisions/with-team": [],
      "/api/decisions/closed-notices": [],
      "/api/decisions/tally": { open: 0, waiting: 0 },
      "/api/runs": [],
      "/api/notifications": { items: [], unread: 0 },
      "/api/maintenance": { on: false },
      "/api/feedback/unprocessed": {},
      "/api/companies/c1/merge-queue": { waitingCount: 0 },
      "/api/companies/c1/starter-team": () => ({ purpose, roles: [], hired: false }),
      "/api/hold": { paused: false },
      "/api/kill-switch": { paused: false },
    });
    window.location.hash = "#/setup";
    render(<App />);
    await screen.findByRole("navigation", { name: "Main" }, { timeout: 90_000 });
    await waitFor(() => expect(document.querySelector(".side-setup")?.textContent).toBe("Setup: 1 of 7"), { timeout: 60_000 });
    // Step 2 (saved step numbers: 1 is the work/project step) offers the purpose cards; picking Documents saves it.
    fireEvent.click(await screen.findByLabelText("Documents and wiki", { exact: false }, { timeout: 60_000 }));
    // 10 s is far below the 60 s sidebar poll, so only the save's immediate refresh satisfies this.
    await waitFor(() => expect(document.querySelector(".side-setup")?.textContent).toBe("Setup: 2 of 7"), { timeout: 10_000 });
  });
});
