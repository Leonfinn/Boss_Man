// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelfDeploy } from "../src/pages/Settings";

// BOS-3078: an approved by-hand server update whose to-do card is still open reads as waiting for the owner, with a
// link to the Decisions page. Other rows get no such link.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const row = (i: number, result: string) => ({ id: id(i), target: "server", commit: "abcdef0", changes: 1, result, message: null, at: new Date(Date.UTC(2026, 10, 20) - i * 3_600_000).toISOString() });

const view = {
  enabled: true,
  pending: false,
  status: null,
  available: { tip: "aaaaaaa1", deployed: "aaaaaaa1", checkedAt: new Date().toISOString(), commits: [] },
  deployer: { reportedAt: new Date().toISOString(), late: false },
};

function mount(history: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = new URL(String(input), "http://x");
      if (url.pathname === "/api/self-deploy/history") return json(history);
      if (url.pathname === "/api/self-deploy") return json(view);
      if (url.pathname === "/api/maintenance") return json({ on: false });
      if (url.pathname === "/api/self-deploy/wait") return json({ on: false });
      if (url.pathname === "/api/runner-report") return json({ live: [], update: null });
      return json({ ok: true });
    }),
  );
  render(<SelfDeploy go={() => {}} />);
}
const rows = () => [...screen.getByTestId("recent-updates").querySelectorAll("li.upd-row")];

describe("Recent updates: by-hand row", () => {
  it("says it is approved and waiting for the owner, with a link to the Decisions page; other rows have no link", async () => {
    mount([row(0, "by_hand"), row(1, "deployed")]);
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    const [first, second] = rows();
    expect(first!.textContent).toContain("approved, waiting for you to apply it by hand");
    expect(first!.textContent).toContain("Waiting for you");
    const link = first!.querySelector("a");
    expect(link?.textContent).toBe("Open its card");
    expect(link?.getAttribute("href")).toBe("#/decisions");
    expect(second!.querySelector("a")).toBeNull();
  });
});
