// @vitest-environment jsdom
// BOS-5077: with a connected runner and no Claude Code, the setup first-task step says why (with a button that
// retries) instead of saying a task for a Claude agent starts straight away; with Claude Code ready it says it starts.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { TicketActivity } from "../src/components/TicketActivity";
import { Setup } from "../src/pages/Setup";
import { stubFetchByUrl } from "./stub-fetch";

Element.prototype.scrollIntoView = () => {};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = {
  id: "c1",
  name: "App Co",
  mission: "x",
  paused: false,
  agents: [{ id: "ceo1", companyId: "c1", name: "CEO", role: "ceo", agentKind: "claude", model: null, fundingSourceId: "f1", paused: false, starred: false, duty: null }],
};
const project = { id: "p1", companyId: "c1", name: "Site", repoUrl: "https://github.com/a/b.git", defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: "github" };
const reason = "Claude Code isn't installed on this runner yet (the install stopped with an error). Boss Man is trying again.";
const missingBlock = {
  items: [{ id: "claudeCode", label: "Claude Code on this runner", reason, kind: "error", nextTryAt: "2026-12-28T21:00:00.000Z" }],
  noFunding: [],
  noClaude: ["ceo1"],
  blockedNames: ["the CEO"],
  ceoBlocked: true,
  someCanStart: true,
  claudePack: { reason, trying: true, gaveUp: false, kind: "error", nextTryAt: "2026-12-28T21:00:00.000Z" },
};
const installedBlock = { items: [], noFunding: [], noClaude: [], blockedNames: [], ceoBlocked: false, someCanStart: true, claudePack: null };

function stub(block: unknown, onRetry?: () => void) {
  return stubFetchByUrl({
    "/api/setup-progress": { dismissed: false, step: 7, companyId: "c1" },
    "/api/companies/c1/setup-checklist": [],
    "/api/companies/c1/projects": [project],
    "/api/companies/c1/start-block": block,
    "/api/companies/c1/runner/pack/retry": () => {
      onRetry?.();
      return { ok: true };
    },
  });
}

describe("BOS-5077: setup first-task step when Claude Code is missing", () => {
  it("does not say a task for a Claude CEO starts straight away; says why and offers Try again", async () => {
    let retries = 0;
    const fetchMock = stub(missingBlock, () => retries++);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    const notice = await screen.findByTestId("setup-claude-missing");
    expect(notice.textContent).toContain("Claude Code isn't installed on this runner yet (the install stopped with an error).");
    expect(notice.textContent).toContain("waits in Backlog and starts by itself");
    expect(screen.queryByText(/starts straight away/i)).toBeNull();
    expect(screen.getByText(/it waits until Claude Code is installed/i)).toBeTruthy();
    const button = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(button);
    await waitFor(() => expect(retries).toBe(1));
    expect(fetchMock.stub.calls).toContain("POST /api/companies/c1/runner/pack/retry");
  });

  it("with Claude Code installed it still promises the start straight away, and shows no retry banner", async () => {
    stub(installedBlock);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText(/starts straight away/i)).toBeTruthy();
    expect(screen.queryByTestId("setup-claude-missing")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("a task waiting on Claude Code says why on the task page, with Try again that calls the retry route", async () => {
    let retries = 0;
    const fetchMock = stubFetchByUrl({
      "/api/tickets/t1/messages": { live: null, items: [], hasMore: false },
      "/api/tickets/t1/runs": [],
      "/api/companies/c1/start-block": missingBlock,
      "/api/companies/c1/runner/pack/retry": () => {
        retries++;
        return { ok: true };
      },
    });
    render(<TicketActivity ticketId="t1" companyId="c1" assignee="CEO" assigneeId="ceo1" />);
    const notice = await screen.findByTestId("not-started");
    expect(notice.textContent).toContain("Not started: CEO can't start yet.");
    expect(notice.textContent).toContain("Claude Code isn't installed on this runner yet (the install stopped with an error).");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(retries).toBe(1));
    expect(fetchMock.stub.calls).toContain("POST /api/companies/c1/runner/pack/retry");
  });
});
