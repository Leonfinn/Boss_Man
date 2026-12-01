// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Board } from "../src/pages/Board";

// BOS-3156: a Blocked task and a Watching task that wait on the owner sit in "Your review", not in their own lanes.
// The Dashboard counts them (the server counts by stored state), so the Board strip must count them too.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const company = { id: "c1", name: "App Co", mission: null, paused: false, ticketPrefix: "BOS", agents: [{ id: "a1", name: "Developer", role: "worker", agentKind: "claude" }] } as unknown as Company;
const ticket = (n: number, state: string, extra: Record<string, unknown> = {}) => ({
  id: `t${n}`, number: n, title: `Task ${n}`, systemState: state, outcome: null, assigneeAgentId: null, assignedToOwner: false, dueDate: null, blockedBy: [], branch: null, risk: "low", planFirst: false, plan: null, planApprovedAt: null,
  lastActivityAt: "2026-11-25T09:00:00Z", featureId: null, featureTitle: null, ...extra,
});

describe("Board strip counts tasks that wait on the owner (BOS-3156)", () => {
  it("2 blocked (1 on a card) and 2 watching (1 on a card) read 2 blocked and 2 watching, as the Dashboard does", async () => {
    const columns = [
      { id: "c1", name: "Blocked", systemState: "blocked", wipLimit: null, tickets: [ticket(1, "blocked"), ticket(2, "blocked", { waitingOnOwner: true, ownerQuestion: "Which one?", ownerQuestionId: "card-1" })] },
      { id: "c2", name: "Watching", systemState: "watching", wipLimit: null, tickets: [ticket(3, "watching", { mergeCommit: "abc" }), ticket(4, "watching", { mergeCommit: "def", waitingOnOwner: true, ownerQuestion: "Which one?", ownerQuestionId: "card-2" })] },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/projects")) return json([{ id: "p1", companyId: "c1", name: "App", repoUrl: null }]);
        if (url.endsWith("/board")) return json({ project: { id: "p1", companyId: "c1", name: "App" }, columns });
        if (url.endsWith("/features")) return json({ settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] });
        return json([]);
      }),
    );
    render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
    const blocked = await screen.findByTestId("standing-blocked");
    expect(blocked.textContent).toContain("2 blocked");
    expect(screen.getByTestId("standing-watching").textContent).toContain("2 checking live");
  });
});
