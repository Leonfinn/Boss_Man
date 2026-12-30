// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckQueueSetting } from "../src/pages/Settings";
import { stubFetchByUrl } from "./stub-fetch";

// Settings → Server and runner → Checks (BOS-798): the server-owned check queue's slots and switches. BOS-1503 retired the
// "legacy" mode, so there is no choice of who runs the checks.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const view = { slots: 1, maxSlots: 8, defaultSlots: 1, runnersTooOld: [] as string[] };
// Every other request the panel makes, each with its own shape (stubFetchByUrl fails the test on any it can't answer).
const others = {
  "/api/companies": [],
  "/api/host-facts": { hostName: null, reportedAt: null, ownerFacts: [], facts: {} },
  "/api/settings/check-workers/stats": [],
  "/api/settings/check-workers/line": { days: [], kinds: [], busiestHours: [], waitingNow: 0, oldestWaitSeconds: null, timeZone: "UTC" },
  "/api/settings/merge-carry": { on: false, turnMinutes: 30 },
};

describe("Checks in Settings", () => {
  it("offers no choice of who runs the checks (BOS-1503), says what the queue does, and saves the slots with no mode", async () => {
    const calls: Array<{ method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        calls.push({ method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
        return json(init?.method === "PUT" ? { ...view, slots: 2 } : view);
      }),
    );
    render(<CheckQueueSetting />);
    const intro = await screen.findByTestId("check-queue-intro");
    expect(intro.textContent).toContain("woken with the result");
    expect(intro.textContent).toContain("merge check");
    expect(screen.queryAllByRole("radio")).toEqual([]);
    expect(screen.queryByText(/Each agent runs its own|legacy/i)).toBeNull();
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); // nothing changed yet
    fireEvent.change(screen.getByLabelText(/Checks at once/), { target: { value: "2" } });
    fireEvent.click(save);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ slots: 2, train: false }); // the merge train switch (BOS-1366) is sent as shown: off
  });

  it("the merge-order setting names the merge queue, not the old merge train tag (BOS-4118)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(view)));
    render(<CheckQueueSetting />);
    const label = (await screen.findByText(/Merge approved work in the order it was approved/)).closest("label")!;
    expect(label.textContent).toContain("merge queue");
    expect(label.textContent).not.toMatch(/merge train/i);
    expect(label.textContent).not.toMatch(/merge line/i);
  });

  it("BOS-1803: the background lane wait shows only when the server knows it, saves 0 to 1440 minutes, and refuses a blank", async () => {
    const calls: Array<{ method: string; body: unknown }> = [];
    const v = { ...view, laneAgeMinutes: 120, defaultLaneAgeMinutes: 120 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        calls.push({ method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
        return json(v);
      }),
    );
    render(<CheckQueueSetting />);
    const field = (await screen.findByLabelText(/Background checks give way for/)) as HTMLInputElement;
    expect(field.value).toBe("120");
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    for (const bad of ["", "1441", "-5", "1.5"]) {
      fireEvent.change(field, { target: { value: bad } });
      expect(save.disabled).toBe(true);
    }
    fireEvent.change(field, { target: { value: "0" } });
    fireEvent.click(save);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ slots: 1, train: false, laneAgeMinutes: 0 });
    cleanup();
    // An older server sends no lane age: no field, and nothing extra is saved.
    vi.stubGlobal("fetch", vi.fn(async () => json(view)));
    render(<CheckQueueSetting />);
    await screen.findByLabelText(/Checks at once/);
    expect(screen.queryByLabelText(/Background checks give way for/)).toBeNull();
  });

  it("won't save slots outside 1 to 8, and warns about a runner too old for queued checks", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...view, runnersTooOld: ["App Co"] })));
    render(<CheckQueueSetting />);
    expect((await screen.findByTestId("check-queue-old-runner")).textContent).toContain("App Co");
    fireEvent.change(screen.getByLabelText(/Checks at once/), { target: { value: "9" } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("BOS-1602: the owner sets the company runner's split (2 of 3 kept for merges), and each worker row says what it takes", async () => {
    const calls: Array<{ method: string; body: unknown }> = [];
    const worker = { id: "w1", name: "NAS", enabled: true, connected: true, slots: 2, reportedSlots: null, limit: 2, takes: "checks", mergeKept: 0, checkThreads: null, checkMemoryMb: null, imageCommit: null, toolchain: null, lastSeenAt: null, companies: [], reason: null };
    const v = { ...view, slots: 3, runnerPolicy: { takes: "both", mergeKept: 0 }, workers: [worker] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
        return json(String(url).includes("/api/companies") ? [] : v);
      }),
    );
    render(<CheckQueueSetting />);
    expect((await screen.findByTestId("check-runner-split")).textContent).toContain("Merge checks and quick checks");
    expect(screen.getByTestId("check-worker-split").textContent).toContain("Quick checks only");
    const kept = screen.getByLabelText(/Kept for merge checks/);
    fireEvent.change(kept, { target: { value: "4" } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true); // more than the 3 slots
    fireEvent.change(kept, { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ slots: 3, train: false, runnerPolicy: { takes: "both", mergeKept: 2 } });
  });

  it("BOS-1498: shows what memory the runners are given and why", async () => {
    const memoryLine = "11 GB: 6 agents at once and 1 check, on a 16 GB machine.";
    const runner = { slots: 1, memoryBytes: 11 * 1024 ** 3, reason: null, pending: 0, applying: false, runnerCount: 1 };
    stubFetchByUrl({ ...others, "/api/settings/check-queue": { ...view, runner: { ...runner, memoryLine } } });
    render(<CheckQueueSetting />);
    expect((await screen.findByTestId("runner-memory-line")).textContent).toBe(memoryLine);
    cleanup();
    // An older launcher sends no line: the panel shows the limit alone.
    stubFetchByUrl({ ...others, "/api/settings/check-queue": { ...view, runner } });
    render(<CheckQueueSetting />);
    expect((await screen.findByTestId("check-runner-limit")).textContent).toContain("11 GB memory limit");
    expect(screen.queryByTestId("runner-memory-line")).toBeNull();
    cleanup();
    // BOS-5070: the "a limit is a cap" note is left out when no runner has a limit.
    stubFetchByUrl({ ...others, "/api/settings/check-queue": { ...view, runner: { ...runner, hasMemoryLimit: true } } });
    render(<CheckQueueSetting />);
    expect((await screen.findByTestId("check-runner-limit")).textContent).toContain("A limit is the most a runner can use, not memory set aside for it.");
    cleanup();
    stubFetchByUrl({ ...others, "/api/settings/check-queue": { ...view, runner: { ...runner, hasMemoryLimit: false } } });
    render(<CheckQueueSetting />);
    expect((await screen.findByTestId("check-runner-limit")).textContent).not.toContain("A limit is the most a runner can use");
  });

  it("BOS-4032: a launcher that shares the machine: no single runner size, no 'not a share of it' warning, each company's size in the line", async () => {
    const memoryLine = "All runners together: 27 GB of this 39.1 GB machine; 5.9 GB kept for the server and database. Each company's runner: boss-man-co 15 GB, holidayhours 6 GB, stainbeck-homelab 6 GB.";
    const runner = { slots: 1, memoryBytes: 25 * 1024 ** 3, reason: null, pending: 0, applying: false, runnerCount: 3, shared: true, memoryLine };
    stubFetchByUrl({ ...others, "/api/settings/check-queue": { ...view, runner } });
    render(<CheckQueueSetting />);
    const line = await screen.findByTestId("check-runner-limit");
    expect(line.textContent).toContain("Each runner can run up to 1 check at once.");
    expect(line.textContent).not.toContain("25 GB memory limit");
    expect(line.textContent).not.toContain("Applying");
    expect(screen.getByTestId("runner-memory-line").textContent).toBe(memoryLine);
    expect(screen.queryByTestId("check-runner-shared-host")).toBeNull();
    cleanup();
    // A launcher from before: the old warning about runners sized from the whole machine stays.
    stubFetchByUrl({ ...others, "/api/settings/check-queue": { ...view, runner: { ...runner, shared: false } } });
    render(<CheckQueueSetting />);
    expect((await screen.findByTestId("check-runner-shared-host")).textContent).toContain("not a share of it");
  });

  it("BOS-3697: the per-check stop is only for Boss Man's own check script, and points to the memory settings", async () => {
    const runner = { slots: 1, memoryBytes: 11 * 1024 ** 3, perCheckBytes: 6912 * 1024 ** 2, reason: null, pending: 0, applying: false, runnerCount: 1 };
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...view, runner })));
    render(<CheckQueueSetting />);
    const line = await screen.findByTestId("check-runner-limit");
    expect(line.textContent).toContain("Boss Man's own check script");
    expect(line.textContent).toContain("6.8 GB");
    expect(line.textContent).toContain("A check command you choose for your own project is not stopped at that figure");
    expect(line.textContent).toContain("until the runner's whole limit is reached");
    expect(line.textContent).toContain("Checks at once");
    expect(line.textContent).toContain("Memory limit per check");
    expect(line.textContent).not.toContain("each single check is stopped");
  });
});
