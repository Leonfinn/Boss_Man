// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckWorkers, MachineRecord, type MachineStatsView } from "../src/pages/settings/CheckWorkers";
import { ChecksTable } from "../src/components/TicketChecks";
import { checkKindWords, checkResultWords, checkScopeWords, checkWhatOf } from "../src/check-words";

// BOS-2373: the 7-day line and the "Last 10 checks" fold under each machine.
afterEach(cleanup);

const stats: MachineStatsView = {
  machine: "w1",
  total: 42,
  passed: 38,
  failed: 3,
  stuck: 1,
  medianSeconds: 840,
  longestSeconds: 3000,
  recent: [{ id: "j1", ticketId: "t-uuid", ref: "BOS-7", title: "A ticket", kind: "pre_review", scope: "quick", result: "failed", seconds: 60, endedAt: "2026-11-23T10:00:00Z" }],
};

describe("CheckWorkers with a failed stats load", () => {
  it("keeps the worker list and buttons working and shows the load error with Retry", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).includes("/stats") ? new Response("{}", { status: 500, headers: { "content-type": "application/json" } }) : new Response("[]", { status: 200, headers: { "content-type": "application/json" } }))));
    const w = { id: "w1", name: "Spare machine", enabled: true, connected: true, slots: 2, reportedSlots: 2, limit: 2, checkThreads: null, checkMemoryMb: null, imageCommit: null, toolchain: null, lastSeenAt: null, companies: [], reason: null };
    render(<CheckWorkers workers={[w]} maxSlots={8} reload={() => {}} />);
    expect(await screen.findByText(/Couldn't load the machines' last 7 days/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change" })).toBeTruthy();
    vi.unstubAllGlobals();
  });
});

describe("MachineRecord", () => {
  it("shows the counts, median and a linked ticket ref in the fold", () => {
    render(<MachineRecord stats={stats} />);
    expect(screen.getByTestId("machine-record").textContent).toContain("7 days: 42 checks · 38 passed · 3 failed · 1 stuck · median 14 min");
    expect(screen.getByRole("link", { name: "BOS-7" }).getAttribute("href")).toBe("#/tickets/t-uuid");
    expect(screen.getByText("Last 1 checks")).toBeTruthy();
  });
  it("says so when a machine has no checks", () => {
    render(<MachineRecord stats={undefined} />);
    expect(screen.getByTestId("machine-record").textContent).toBe("No checks in the last 7 days");
  });
});

describe("the words in Last 10 checks (BOS-3648)", () => {
  const KINDS = ["merge", "pre_review"] as const;
  const SCOPES = ["quick", "full"] as const;
  const RESULTS = ["queued", "running", "passed", "failed", "stuck", "cancelled"] as const;

  it("walks every stored kind, scope and result: each reads as the ticket page's words, from one map, with no underscore", () => {
    const combos = KINDS.flatMap((kind) => SCOPES.flatMap((scope) => RESULTS.map((result) => ({ kind, scope, result }))));
    const recent = combos.map((c, i) => ({ id: `j${i}`, ticketId: `t${i}`, ref: `BOS-${i}`, title: "A ticket", ...c, seconds: 60, endedAt: "2026-11-23T10:00:00Z" }));
    const machines = render(<MachineRecord stats={{ ...stats, total: recent.length, recent }} />);
    const tab = render(
      <ChecksTable
        rows={combos.map((c, i) => ({
          id: `j${i}`,
          what: checkWhatOf(c.kind, c.scope),
          state: c.result,
          queuedAt: "2026-11-23T10:00:00Z",
          startedAt: null,
          endedAt: "2026-11-23T10:00:00Z",
          machine: null,
          firstLine: null,
        }))}
      />,
    );
    const machineRows = [...machines.container.querySelectorAll<HTMLTableRowElement>("tbody tr")];
    const tabRows = [...tab.container.querySelectorAll<HTMLTableRowElement>("tbody tr")];
    expect(machineRows).toHaveLength(combos.length);
    expect(tabRows).toHaveLength(combos.length);
    for (const [i, c] of combos.entries()) {
      const kind = machineRows[i]!.cells[1]!.textContent!;
      const scope = machineRows[i]!.cells[2]!.textContent!;
      const result = machineRows[i]!.cells[3]!.textContent!;
      expect(kind).toBe(checkKindWords(c.kind, c.scope));
      expect(scope).toBe(checkScopeWords(c.scope));
      expect(result).toBe(checkResultWords(c.result));
      expect(kind).not.toContain("_");
      expect(scope).not.toContain("_");
      expect(result).not.toContain("_");
      // The ticket's Checks tab uses the same map, so both say the same thing for the same check.
      expect(kind).toBe(tabRows[i]!.cells[1]!.textContent);
      expect(result).toBe(tabRows[i]!.cells[2]!.textContent);
    }
  });
});
