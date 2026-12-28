// @vitest-environment jsdom
// BOS-4987: saving a setup step must refresh the sidebar's "Setup: N of 7" straight away, so it agrees with the
// wizard's ticks instead of waiting for the 60-second poll. The wait is short enough that the poll cannot satisfy it.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
  document.body.innerHTML = "";
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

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
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? "GET";
        if (url === "/api/setup") return json({ needsSetup: false });
        if (url === "/api/me") return json({ username: "leon" });
        if (url === "/api/preferences") return json({ singleLetterKeys: true, pinnedPages: [], keyboardTipSeen: true });
        if (url === "/api/companies" && method === "GET") return json([company()]);
        if (url === "/api/companies/c1" && method === "PATCH") {
          purpose = (JSON.parse(String(init!.body)) as { purpose?: string }).purpose ?? purpose;
          return json(company());
        }
        if (url === "/api/setup-progress") return json({ dismissed: false, left: false, step: 1, companyId: "c1", work: "docs", firstMerge: null });
        if (url === "/api/companies/c1/setup-checklist") return json(checklist());
        if (url === "/api/companies/c1/projects") return json([project]);
        if (url === "/api/companies/c1/grants") return json([]);
        if (url === "/api/decisions") return json([]);
        if (url === "/api/decisions/advised") return json([]);
        if (url === "/api/decisions/with-team") return json([]);
        if (url === "/api/decisions/closed-notices") return json([]);
        if (url.startsWith("/api/decisions/tally")) return json({ open: 0, waiting: 0 });
        if (url === "/api/runs") return json([]);
        if (url === "/api/notifications") return json({ items: [], unread: 0 });
        if (url === "/api/maintenance") return json({ on: false });
        if (url === "/api/feedback/unprocessed") return json({});
        if (url === "/api/companies/c1/merge-queue") return json({ waitingCount: 0 });
        if (url === "/api/companies/c1/starter-team") return json({ purpose, roles: [], hired: false });
        if (url === "/api/hold") return json({ paused: false });
        if (url === "/api/kill-switch") return json({ paused: false });
        throw new Error(`no stub for ${method} ${url}`);
      }),
    );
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
