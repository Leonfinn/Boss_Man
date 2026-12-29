// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHATGPT_FENCE_OFF_WARNING, FENCE_OFF_CONSEQUENCE, FENCE_OFF_ISOLATION } from "@boss-man/shared";
import type { Company } from "../src/api";
import { FenceSetting } from "../src/pages/Settings";

// Settings → Agent fence (BOS-940): Off is an explicit choice, made after reading what it means, and an Off
// nobody chose says why it is Off.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const company = (over: Partial<Company> = {}): Company => ({ id: "c1", name: "Acme", mission: null, paused: false, agents: [], fenceMode: "watch", fenceModeChosenAt: null, ...over });
const runner = (level: "full" | "unavailable") => ({ registered: true, sandbox: { level, missing: [], probe: true }, sandboxCheckedAt: "2026-11-09T10:00:00Z" });

function stub(level: "full" | "unavailable" = "full", runWithout = false) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      return json(url.endsWith("/runner") ? { ...runner(level), safety: { fence: { proven: level === "full", runWithout, keptStopped: false }, guard: { proven: true, runWithout: false, keptStopped: false } } } : {});
    }),
  );
  return calls;
}
const patches = (calls: ReturnType<typeof stub>) => calls.filter((c) => c.method === "PATCH");

describe("Agent fence in Settings", () => {
  it("asks before turning the fence off, with the plain-words consequence, and saves nothing on Cancel", async () => {
    const calls = stub();
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    render(<FenceSetting company={company()} onChanged={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Fence"), { target: { value: "off" } });
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(FENCE_OFF_CONSEQUENCE));
    // BOS-4885: turning it off costs the owner the ChatGPT sign-in, so it is said before, not found out after.
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(CHATGPT_FENCE_OFF_WARNING));
    expect(FENCE_OFF_CONSEQUENCE).toContain("agents can read the runner's key and this company's git login");
    expect(FENCE_OFF_CONSEQUENCE).toContain("other agents' keys");
    expect(FENCE_OFF_ISOLATION).toContain("another run's memory");
    await new Promise((r) => setTimeout(r, 20));
    expect(patches(calls)).toHaveLength(0);
  });

  it("saves Off once the owner confirms, and switching to Watch asks nothing", async () => {
    const calls = stub();
    vi.stubGlobal("confirm", vi.fn(() => true));
    const { rerender } = render(<FenceSetting company={company()} onChanged={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Fence"), { target: { value: "off" } });
    await vi.waitFor(() => expect(patches(calls)).toEqual([expect.objectContaining({ url: "/api/companies/c1", body: { fenceMode: "off" } })]));
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    rerender(<FenceSetting company={company({ fenceMode: "off", fenceModeChosenAt: "2026-11-09T10:00:00Z" })} onChanged={() => {}} />);
    fireEvent.change(screen.getByLabelText("Fence"), { target: { value: "watch" } });
    await vi.waitFor(() => expect(patches(calls)).toHaveLength(2));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("says agent work is held on a host that can't fence until the owner chooses Off, and the button records that choice (BOS-373)", async () => {
    const calls = stub("unavailable");
    const confirm = vi.fn((_text: string) => true);
    vi.stubGlobal("confirm", confirm);
    const { unmount } = render(<FenceSetting company={company({ fenceMode: "off" })} onChanged={() => {}} />);
    expect(await screen.findByText(/on this machine, so agents are stopped\./)).toBeTruthy();
    fireEvent.click(screen.getByTestId("fence-choose-off"));
    expect(confirm.mock.calls[0]![0]).toContain(CHATGPT_FENCE_OFF_WARNING);
    await vi.waitFor(() => expect(patches(calls)).toEqual([expect.objectContaining({ body: { fenceMode: "off" } })]));
    expect(await screen.findByText("Saved. Tasks can start.")).toBeTruthy();
    unmount();
    // A Watch the machine can't keep: stopped too, and Off from the list is the way out.
    stub("unavailable");
    render(<FenceSetting company={company({ fenceMode: "watch", fenceModeChosenAt: "2026-11-09T10:00:00Z" })} onChanged={() => {}} />);
    expect(await screen.findByText(/on this machine, so agents are stopped\./)).toBeTruthy();
    expect(screen.queryByTestId("fence-choose-off")).toBeNull();
    cleanup();
    // The owner's Off on such a machine: agents run without the fence, as chosen.
    stub("unavailable", true);
    render(<FenceSetting company={company({ fenceMode: "off", fenceModeChosenAt: "2026-11-09T10:00:00Z" })} onChanged={() => {}} />);
    expect(await screen.findByText(/you chose to run agents without it\./)).toBeTruthy();
    cleanup();
  });

  it("says why the fence is Off: the owner's choice or the old default", async () => {
    stub("full");
    render(<FenceSetting company={company({ fenceMode: "off" })} onChanged={() => {}} />);
    expect(await screen.findByText(`Nobody chose Off: it was Boss Man's old default. ${FENCE_OFF_CONSEQUENCE}`)).toBeTruthy();
    cleanup();
    render(<FenceSetting company={company({ fenceMode: "off", fenceModeChosenAt: "2026-11-09T10:00:00Z" })} onChanged={() => {}} />);
    expect(await screen.findByText(`You chose Off. ${FENCE_OFF_CONSEQUENCE}`)).toBeTruthy();
    expect(screen.getByText(FENCE_OFF_ISOLATION)).toBeTruthy();
  });
});
