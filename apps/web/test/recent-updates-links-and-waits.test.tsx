// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelfDeploy } from "../src/pages/Settings";

// BOS-3437: the link under Recent updates is named for where it goes, and the earlier-waits list explains itself and
// reads without codes such as "(update):" or "try 1: ok".

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const view = {
  enabled: true,
  pending: false,
  status: null,
  available: { tip: "aaaaaaa1", deployed: "aaaaaaa1", checkedAt: new Date().toISOString(), commits: [] },
  deployer: { reportedAt: new Date().toISOString(), late: false },
};
const wait = {
  id: "w1",
  startedAt: "2026-11-23T20:26:00.000Z",
  kind: "update",
  endedAt: "2026-11-23T20:48:00.000Z",
  endOk: true,
  endTitle: "Runners updated",
  swapTries: [
    { slug: "fernleaf", n: 1, at: "2026-11-23T20:30:00.000Z", outcome: "failed", error: "timed out" },
    { slug: "fernleaf", n: 2, at: "2026-11-23T20:40:00.000Z", outcome: "recreated" },
  ],
  events: [{ at: "2026-11-23T20:27:00.000Z", text: "Wrap-up asked" }],
};

function mount() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = new URL(String(input), "http://x");
      if (url.pathname === "/api/self-deploy/history") return json([]);
      if (url.pathname === "/api/self-deploy") return json(view);
      if (url.pathname === "/api/maintenance/history") return json({ holds: [wait] });
      if (url.pathname === "/api/maintenance") return json({ on: false });
      if (url.pathname === "/api/self-deploy/wait") return json({ on: false });
      if (url.pathname === "/api/runner-report") return json({ live: [], update: null });
      return json({ ok: true });
    }),
  );
  render(<SelfDeploy go={() => {}} />);
}

describe("Recent updates: link and earlier waits", () => {
  it("names the link for the Decisions page it opens", async () => {
    mount();
    await vi.waitFor(() => expect(screen.getByTestId("recent-updates")).toBeTruthy());
    const link = [...screen.getByTestId("recent-updates").querySelectorAll("a")].find((a) => a.getAttribute("href") === "#/decisions");
    expect(link).toBeTruthy();
    expect(link!.textContent).toMatch(/Decisions/);
    expect(link!.textContent).not.toBe("All updates");
  });

  it("explains what a wait is and shows a failed and an ok attempt without codes", async () => {
    mount();
    const box = await vi.waitFor(() => {
      const el = screen.getByTestId("past-waits");
      expect(el).toBeTruthy();
      return el;
    });
    const text = box.textContent ?? "";
    expect(text).toContain("Earlier waits for work to finish before an update (1)");
    expect(text).toContain("waits for the work already going to finish");
    expect(text).toContain("Runner update: Runners updated, 1 attempt to switch a runner failed, 1 note");
    expect(text).toContain("Switching fernleaf's runner, attempt 1: failed (timed out)");
    expect(text).toContain("Switching fernleaf's runner, attempt 2: worked");
    expect(text).not.toMatch(/\(update\)|try 1: ok|try \d: recreated/);
  });
});
