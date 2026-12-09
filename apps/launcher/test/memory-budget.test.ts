// BOS-4032: all runners are sized together against the whole host. Before this each runner was capped at "host minus 2 GB" on
// its own, so on 8 Dec 2026 three 25 GB runners were promised 75 GB of a 39 GB machine and the server and database swapped.
import { describe, expect, it } from "vitest";
import { containerSpec, hostReserveBytes, planCompany, planMemory, type HostContainer, type LauncherConfig } from "../src/spec.js";

const GIB = 1024 ** 3;
const base: LauncherConfig = { dataRoot: "/mnt/data", network: "boss-man_default", serverUrl: "ws://server:3100/api/runner/connect", memoryBytes: 4 * GIB, pidsLimit: 4096 };
// The instance-wide "agents at once" (what every runner was sized from before) and one check each.
const pushed = { ...base, requestedSlots: 1, requestedAgents: 17 };
// One big company (15 agents and a check: 20 GB) and two small ones (1 agent and a check: 6 GB each).
const companies = { big: { agents: 15, checks: true }, small1: { agents: 1, checks: true }, small2: { agents: 1, checks: true } };
// Another stack's two runners (staging, 4 GB each), a 6 GB tool, and the server and database with no limit.
const others: HostContainer[] = [
  { name: "boss-man-staging-runner-a", memoryBytes: 4 * GIB },
  { name: "boss-man-staging-runner-b", memoryBytes: 4 * GIB },
  { name: "some-tool", memoryBytes: 6 * GIB },
  { name: "boss-man-server-1", memoryBytes: 0 },
  { name: "boss-man-db-1", memoryBytes: 0 },
];
const sum = (r: Record<string, { memoryBytes: number }>) => Object.values(r).reduce((t, s) => t + s.memoryBytes, 0);

describe("hostReserveBytes", () => {
  it("keeps 15% of the host, at least 4 GB, less on a small machine, and the .env value when set", () => {
    expect(hostReserveBytes({ hostMemoryBytes: 40 * GIB })).toBe(6 * GIB);
    expect(hostReserveBytes({ hostMemoryBytes: 16 * GIB })).toBe(4 * GIB);
    // A 5 GB machine keeps 2 GB, as before, so its one runner still gets 3 GB.
    expect(hostReserveBytes({ hostMemoryBytes: 5 * GIB })).toBe(2 * GIB);
    expect(hostReserveBytes({ hostMemoryBytes: 40 * GIB, hostReserveBytes: 10 * GIB })).toBe(10 * GIB);
  });
});

describe("planMemory (BOS-4032)", () => {
  it("on a 40 GB host keeps the runners within host − reserve − other limits, and the big company gets the most", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    // 40 − 6 (reserve) − 14 (other limits) = 20 GB for the runners; they need 32 together.
    expect(budget).toMatchObject({ hostBytes: 40 * GIB, reserveBytes: 6 * GIB, otherLimitedBytes: 14 * GIB, budgetBytes: 20 * GIB, needBytes: 32 * GIB, scaled: true, over: false });
    expect(budget!.unlimited).toEqual(["boss-man-db-1", "boss-man-server-1"]);
    expect(sum(sizes)).toBeLessThanOrEqual(40 * GIB - 6 * GIB - 14 * GIB);
    expect(budget!.runnersBytes).toBe(sum(sizes));
    expect(sizes.big!.memoryBytes).toBeGreaterThan(sizes.small1!.memoryBytes);
    expect(sizes.big!.why).toMatch(/^12\.5 GB: this company's share of this 40 GB machine \(15 agents at once and 1 check; it would like 20 GB\)\. All runners together would need 32 GB, and 20 GB is left for them after 6 GB kept for the server and database and 14 GB promised to other containers\./);
  });

  it("the old way (one instance-wide agents number, each runner capped alone) promised more than the machine has", () => {
    // What the launcher did before: every runner sized from the instance-wide number, checked only against host − reserve.
    const cfg = { ...pushed, hostMemoryBytes: 40 * GIB };
    const alone = ["big", "small1", "small2"].map((s) => planCompany(cfg, s).memoryBytes);
    expect(alone.reduce((t, b) => t + b, 0) + 14 * GIB).toBeGreaterThan(40 * GIB);
    // Sized together, the same three fit.
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    expect(budget!.over).toBe(false);
    expect(sum(sizes) + 14 * GIB).toBeLessThanOrEqual(40 * GIB - budget!.reserveBytes);
  });

  it("gives each runner its own need when they all fit", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 64 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], []);
    expect(budget).toMatchObject({ scaled: false, over: false, needBytes: 32 * GIB, runnersBytes: 32 * GIB });
    expect(sizes.big).toMatchObject({ memoryBytes: 20 * GIB, slots: 1 });
    expect(sizes.small1).toMatchObject({ memoryBytes: 6 * GIB, slots: 1 });
  });

  it("gives no check memory to a company whose checks don't run on its runner", () => {
    const cfg = { ...pushed, companies: { ...companies, small2: { agents: 1, checks: false } }, hostMemoryBytes: 64 * GIB };
    const { sizes } = planMemory(cfg, ["big", "small1", "small2"], []);
    // 2 GB + 1 GB for its one agent, and no 3 GB check.
    expect(sizes.small2!.memoryBytes).toBe(3 * GIB);
    expect(sizes.small2!.why).toMatch(/no checks on this runner/);
  });

  it("counts a BOSSMAN_RUNNER_MEMORY size as it is, and says when it promises more than the machine has", () => {
    // The 9 December stopgap: 3 × 9 GB on a 40 GB host with 14 GB of other limits is 41 GB, over the 34 GB left after the reserve.
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB, envMemoryCap: 9 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    expect(Object.values(sizes).map((s) => s.memoryBytes)).toEqual([9 * GIB, 9 * GIB, 9 * GIB]);
    expect(budget).toMatchObject({ scaled: false, over: true, runnersBytes: 27 * GIB });
    // Without the staging runners and the tool it fits.
    expect(planMemory(cfg, ["big", "small1", "small2"], []).budget!.over).toBe(false);
  });

  it("never gives a runner less than 1 GB, and says the machine is over when even that doesn't fit", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 8 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], [{ name: "big-tool", memoryBytes: 6 * GIB }]);
    for (const s of Object.values(sizes)) expect(s.memoryBytes).toBeGreaterThanOrEqual(GIB);
    expect(budget).toMatchObject({ budgetBytes: 0, scaled: true, over: true });
    expect(sizes.big!.why).toMatch(/under the 4 GB a runner should have/);
  });

  it("keeps each runner's own plan when the host's size or the settings aren't known yet", () => {
    expect(planMemory({ ...pushed, companies }, ["big"], others).budget).toBeNull();
    expect(planMemory({ ...base, hostMemoryBytes: 40 * GIB }, ["big"], others).budget).toBeNull();
  });

  it("an older server's push (no companies) sizes every runner alike, still within the budget", () => {
    const cfg = { ...pushed, hostMemoryBytes: 40 * GIB };
    const { sizes } = planMemory(cfg, ["a", "b", "c"], others);
    expect(new Set(Object.values(sizes).map((s) => s.memoryBytes)).size).toBe(1);
    expect(sum(sizes)).toBeLessThanOrEqual(20 * GIB);
  });

  it("puts the company's share into its container, with its check slots and the per-agent ceiling", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB, agentMemoryBytes: 6 * GIB };
    const { sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    const spec = containerSpec(cfg, "big", undefined, null, sizes.big);
    expect(spec.HostConfig.Memory).toBe(sizes.big!.memoryBytes);
    expect(spec.HostConfig.MemorySwap).toBe(sizes.big!.memoryBytes);
    // 12.5 GB is under the 17 GB its 15 agents need before any check, so it keeps the one check slot every runner has.
    expect(sizes.big!.slots).toBe(1);
    expect(spec.Env.some((e) => e.startsWith("BOSSMAN_CHECK_SLOTS="))).toBe(false);
    expect(spec.Env).toContain(`BOSSMAN_AGENT_MEMORY=${6 * GIB}`);
  });
});
