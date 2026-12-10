// BOS-4032: all runners are sized together against the whole host. Before this each runner was capped at "host minus 2 GB" on
// its own, so on 8 Dec 2026 three 25 GB runners were promised 75 GB of a 39 GB machine and the server and database swapped.
import { describe, expect, it } from "vitest";
import { parseCompanies } from "../src/launcher.js";
import { containerSpec, hostReserveBytes, NETGUARD_MEMORY_BYTES, planCompany, planMemory, shareOut, SIZE_STEP_BYTES, withActual, type HostContainer, type LauncherConfig } from "../src/spec.js";

const GIB = 1024 ** 3;
const base: LauncherConfig = { dataRoot: "/mnt/data", network: "boss-man_default", serverUrl: "ws://server:3100/api/runner/connect", memoryBytes: 4 * GIB, pidsLimit: 4096 };
// The instance-wide "agents at once" (what every runner was sized from before) and one check each. Network guards off, so the
// figures below are round; "counts this launcher's own network guards" covers them.
const pushed: LauncherConfig = { ...base, requestedSlots: 1, requestedAgents: 17, guardMode: "off" };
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
    // Floor first (reviews): each small runner keeps the 6 GB it needs, the big one gets 6 GB plus the 2 GB left.
    expect(sizes.big!.memoryBytes).toBe(8 * GIB);
    expect(sizes.small1!.memoryBytes).toBe(6 * GIB);
    expect(sizes.big!.why).toMatch(/^8 GB: this company's share of this 40 GB machine \(15 agents at once and 1 check; it would like 20 GB\)\. All runners together would need 32 GB, and 20 GB is left for them after 6 GB kept for the server and database and 14 GB promised to other containers\./);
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
    // 2 GB + 1 GB for its one agent and no 3 GB check would be 3 GB: lifted to the 6 GB a runner with an agent gets.
    expect(sizes.small2!.memoryBytes).toBe(6 * GIB);
    expect(sizes.small2!.why).toMatch(/no checks on this runner.*That would be 3 GB; 6 GB is the least a runner with an agent gets/);
  });

  it("a new company with one agent and no code project gets room for the agent's first start (adversarial and infra reviews)", () => {
    // Freddy's case: a 1-agent company with no checks was planned at 3 GB, under a new OpenCode agent's 3.2-4.1 GB first start
    // (BOS-4037), so its agent was stopped on every start. The runner's per-agent ceiling at 6 GB is 5 GB (run-mem-guard.test.ts).
    const cfg = { ...pushed, companies: { one: { agents: 1, checks: false } }, hostMemoryBytes: 40 * GIB };
    expect(planMemory(cfg, ["one"], others).sizes.one!.memoryBytes).toBe(6 * GIB);
    // Shared with the big one on the 40 GB host, it still keeps its 6 GB.
    const both = planMemory({ ...cfg, companies: { ...cfg.companies, big: companies.big } }, ["big", "one"], others);
    expect(both.sizes.one!.memoryBytes).toBe(6 * GIB);
    expect(both.budget!.runnersBytes).toBeLessThanOrEqual(both.budget!.budgetBytes);
    // A company with every agent paused needs no agent room.
    expect(planMemory({ ...cfg, companies: { one: { agents: 0, checks: false } } }, ["one"], others).sizes.one!.memoryBytes).toBe(2 * GIB);
  });

  it("never shares out more than the budget, even when small runners are raised to the floor (infra review)", () => {
    // Dougal's case: 8 GB for needs of 20, 2 and 2 GB. The old single pass gave 6.5 + 1 + 1 = 8.5 GB.
    const fill = shareOut([20 * GIB, 2 * GIB, 2 * GIB], 8 * GIB);
    expect(fill.reduce((t, b) => t + b, 0)).toBeLessThanOrEqual(8 * GIB);
    for (const b of fill) expect(b).toBeGreaterThanOrEqual(GIB);
    // Each runner with an agent keeps 6 GB when that fits for all, and the rest goes by need above it.
    expect(shareOut([20 * GIB, 6 * GIB, 6 * GIB], 20 * GIB)).toEqual([8 * GIB, 6 * GIB, 6 * GIB]);
    // A spread of needs and budgets: the sum stays within the budget whenever 1 GB each fits, and nobody gets more than it needs.
    for (const needs of [[20, 2, 2], [22, 22, 22], [3, 6, 40, 9], [2, 2], [64, 1.5, 7]])
      for (const budget of [3, 5, 8, 12.3, 20, 33, 60]) {
        const bytes = needs.map((g) => g * GIB);
        const got = shareOut(bytes, budget * GIB);
        if (needs.length <= budget) expect(got.reduce((t, b) => t + b, 0), `${needs} in ${budget}`).toBeLessThanOrEqual(budget * GIB);
        got.forEach((b, k) => expect(b).toBeLessThanOrEqual(bytes[k]!));
      }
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
    expect(sizes.big!.why).toMatch(/under the 6 GB a runner should have so a new agent has room to start/);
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

  it("counts this launcher's own network guards, 64 MB per runner, and none with the guard off", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB, guardMode: undefined };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    expect(budget).toMatchObject({ guardBytes: 3 * NETGUARD_MEMORY_BYTES, budgetBytes: 20 * GIB - 3 * NETGUARD_MEMORY_BYTES, over: false });
    expect(sum(sizes) + 14 * GIB + 3 * NETGUARD_MEMORY_BYTES).toBeLessThanOrEqual(40 * GIB - 6 * GIB);
    expect(planMemory({ ...cfg, guardMode: "off" }, ["big"], others).budget!.guardBytes).toBe(0);
  });

  it("rounds shares down to 256 MB, so a small container coming or going moves a runner by one step at most (infra review)", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB };
    const before = planMemory(cfg, ["big", "small1", "small2"], others).sizes;
    for (const s of Object.values(before)) expect(s.memoryBytes % SIZE_STEP_BYTES).toBe(0);
    // A 64 MB backup job starts elsewhere on the host.
    const after = planMemory(cfg, ["big", "small1", "small2"], [...others, { name: "backup-job", memoryBytes: 64 * 1024 ** 2 }]).sizes;
    for (const s of Object.keys(before)) expect(before[s]!.memoryBytes - after[s]!.memoryBytes).toBeLessThanOrEqual(SIZE_STEP_BYTES);
  });

  it("doesn't keep an earlier larger size (BOS-1498) when the runners must share: the others aren't cut for it (adversarial review)", () => {
    // Boss Man Co's runner was made at 25 GB before; its settings now need 20 GB.
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB, kept: { bytes: 25 * GIB, slots: 1, agents: 15 } };
    expect(planCompany(cfg, "big").memoryBytes).toBe(25 * GIB);
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    // Shared by the formula needs (20 / 6 / 6 of 20 GB), exactly as without the kept size.
    expect(sizes.big!.memoryBytes).toBe(8 * GIB);
    expect(sizes.small1!.memoryBytes).toBe(6 * GIB);
    expect(sizes.big!.why).toMatch(/Its earlier, larger size \(25 GB\) is not kept/);
    expect(budget!.over).toBe(false);
    // With room for everything, the kept size stands.
    expect(planMemory({ ...cfg, hostMemoryBytes: 64 * GIB }, ["big", "small1", "small2"], []).sizes.big!.memoryBytes).toBe(25 * GIB);
  });

  it("says the machine is over when running runners still have their old, larger limits, though the plan fits (infra review)", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    expect(budget!.over).toBe(false);
    // The 8 Dec runners: 25 GB each, not yet recreated.
    const stale = withActual(budget!, sizes, { big: 25 * GIB, small1: 25 * GIB, small2: 25 * GIB });
    expect(stale).toMatchObject({ over: true, actualRunnersBytes: 75 * GIB });
    // Once recreated at their shares it fits again.
    const done = withActual(budget!, sizes, Object.fromEntries(Object.entries(sizes).map(([s, z]) => [s, z.memoryBytes])));
    expect(done.over).toBe(false);
  });

  it("puts the company's share into its container, with its check slots and the per-agent ceiling", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB, agentMemoryBytes: 6 * GIB };
    const { sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    const spec = containerSpec(cfg, "big", undefined, null, sizes.big);
    expect(spec.HostConfig.Memory).toBe(sizes.big!.memoryBytes);
    expect(spec.HostConfig.MemorySwap).toBe(sizes.big!.memoryBytes);
    // 8 GB is under the 17 GB its 15 agents need before any check, so it keeps the one check slot every runner has.
    expect(sizes.big!.slots).toBe(1);
    expect(spec.Env.some((e) => e.startsWith("BOSSMAN_CHECK_SLOTS="))).toBe(false);
    expect(spec.Env).toContain(`BOSSMAN_AGENT_MEMORY=${6 * GIB}`);
  });
});

describe("a company slugged \"constructor\" (BOS-4089)", () => {
  // SLUG allows "constructor", which a plain object-key read finds on Object.prototype: the company was sized from a built-in
  // function (no agents, no checks flag) instead of its own entry, or, with no entry, read as one.
  it("is sized from its own entry, like any other slug", () => {
    const cfg = { ...pushed, companies: { constructor: { agents: 1, checks: false }, other: { agents: 1, checks: false } }, hostMemoryBytes: 64 * GIB };
    expect(planCompany(cfg, "constructor")).toEqual(planCompany(cfg, "other"));
    expect(planCompany(cfg, "constructor").agents).toBe(1);
    const { sizes } = planMemory(cfg, ["constructor", "other"], []);
    expect(sizes.constructor).toEqual(sizes.other);
  });

  it("with no entry of its own, falls back to the instance-wide plan, as any slug missing from the list does", () => {
    const cfg = { ...pushed, companies: { other: { agents: 1, checks: false } }, hostMemoryBytes: 64 * GIB };
    expect(planCompany(cfg, "constructor")).toEqual(planCompany(cfg, "missing"));
    expect(planCompany(cfg, "constructor").agents).toBe(17);
  });

  it("shares a scaled budget from its own entry", () => {
    const cfg = { ...pushed, companies: { ...companies, constructor: { agents: 1, checks: true } }, hostMemoryBytes: 40 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "constructor"], others);
    expect(budget!.scaled).toBe(true);
    expect(sizes.constructor).toEqual(sizes.small1);
  });

  it("still counts toward `over` when only one side lists it", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    // A runner still running for a company no longer planned: its 25 GB limit puts the machine over.
    expect(withActual(budget!, sizes, { constructor: 25 * GIB }).over).toBe(true);
    // And a planned "constructor" with no running runner yet: the sum must stay a number (it was NaN, so `over` read false).
    const planned = planMemory({ ...cfg, companies: { ...companies, constructor: { agents: 30, checks: true } } }, ["big", "constructor"], others);
    expect(withActual(planned.budget!, planned.sizes, {}).over).toBe(planned.budget!.over);
    expect(withActual(planned.budget!, { ...planned.sizes, constructor: { memoryBytes: 60 * GIB, slots: 1, why: "" } }, {}).over).toBe(true);
  });

  it("\"__proto__\" can't be a company, and a read of it falls back like any missing slug", () => {
    // SLUG allows no underscore, so the server's companies list is refused before `out[slug]` could set a prototype.
    expect(() => parseCompanies(JSON.parse('{"__proto__": {"agents": 1, "checks": false}}'))).toThrow(/companies\.__proto__ must be/);
    // Even an own "__proto__" key (as JSON.parse makes one) is never read as a company's entry by name.
    const cfg = { ...pushed, companies: JSON.parse('{"__proto__": {"agents": 1, "checks": false}, "other": {"agents": 1, "checks": false}}'), hostMemoryBytes: 64 * GIB };
    expect(planCompany(cfg, "toString")).toEqual(planCompany(cfg, "missing"));
    expect(planCompany(cfg, "hasOwnProperty").agents).toBe(17);
  });
});
