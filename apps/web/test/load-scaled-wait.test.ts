// BOS-3508: the scale is clamped to 1..8, and a test's timeout is always above one wait's deadline.
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

async function loadWith(loadavg: number, cpus: number) {
  vi.spyOn(os, "loadavg").mockReturnValue([loadavg, 0, 0]);
  vi.spyOn(os, "cpus").mockReturnValue(new Array(cpus).fill({}) as os.CpuInfo[]);
  vi.resetModules();
  return import("./load-scaled-wait");
}

describe("load-scaled wait", () => {
  it("never goes below the floor and never above 8 times it", async () => {
    const idle = await loadWith(0, 12);
    expect(idle.waitMs()).toBeGreaterThanOrEqual(idle.FLOOR_MS);
    const jammed = await loadWith(500, 12); // load per CPU far above the clamp
    expect(jammed.loadScale()).toBe(8);
    expect(jammed.waitMs()).toBe(idle.FLOOR_MS * 8);
  });

  it("scales with the load average per CPU", async () => {
    const m = await loadWith(36, 12); // BOS-3467's runner: load 37 on 12 CPUs, about 3
    expect(m.loadScale()).toBeGreaterThanOrEqual(3);
    expect(m.loadScale()).toBeLessThanOrEqual(8);
  });

  it("gives every test a timeout above one wait's deadline", async () => {
    for (const [l, c] of [[0, 12], [36, 12], [500, 12]] as const) {
      const m = await loadWith(l, c);
      for (const base of [12_000, 15_000, 20_000, 30_000]) expect(m.testMs(base)).toBeGreaterThan(m.waitMs());
    }
  });
});
