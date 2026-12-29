// BOS-4032: all runners are sized together against the whole host. Before this each runner was capped at "host minus 2 GB" on
// its own, so on 8 Dec 2026 three 25 GB runners were promised 75 GB of a 39 GB machine and the server and database swapped.
// BOS-4106: a runner's limit is a ceiling, not a booking. On 10 Dec 2026 counting every other runner at its full limit held the one
// busy runner to 6.25 GB beside four idle runners using 0.1 GB each, and 51 of its programs were stopped in 19 minutes.
import { describe, expect, it } from "vitest";
// The launcher image builds only its own code, so the test reads the shared figure from its source (BOS-4104).
import { CHECK_PEAK_MB } from "../../../packages/shared/src/check-memory.js";
import { parseCompanies } from "../src/launcher.js";
import { containerSpec, hostReserveBytes, NETGUARD_MEMORY_BYTES, PEER_IDLE_BYTES, planCompany, planMemory, SIZE_STEP_BYTES, withActual, type HostContainer, type LauncherConfig } from "../src/spec.js";

const GIB = 1024 ** 3;
const base: LauncherConfig = { dataRoot: "/mnt/data", network: "boss-man_default", serverUrl: "ws://server:3100/api/runner/connect", memoryBytes: 4 * GIB, pidsLimit: 4096 };
// The instance-wide "agents at once" (what every runner was sized from before) and one check each. Network guards off, so the
// figures below are round; "counts this launcher's own network guards" covers them.
const pushed: LauncherConfig = { ...base, requestedSlots: 1, requestedAgents: 17, guardMode: "off" };
// One big company (15 agents and a 5 GB check: 22 GB) and two small ones (1 agent and a check: 8 GB each).
const companies = { big: { agents: 15, checks: true }, small1: { agents: 1, checks: true }, small2: { agents: 1, checks: true } };
// Another stack's two runners (staging, 4 GB each), a 6 GB tool, and the server and database with no limit.
const others: HostContainer[] = [
  { name: "boss-man-staging-runner-a", memoryBytes: 4 * GIB, runner: true },
  { name: "boss-man-staging-runner-b", memoryBytes: 4 * GIB, runner: true },
  { name: "some-tool", memoryBytes: 6 * GIB },
  { name: "boss-man-server-1", memoryBytes: 0 },
  { name: "boss-man-db-1", memoryBytes: 0 },
];
const sum = (r: Record<string, { memoryBytes: number }>) => Object.values(r).reduce((t, s) => t + s.memoryBytes, 0);
/** What the host holds when `busy` is at its limit, every other Boss Man runner is idle and every other container is full. */
function oneBusy(busy: string, sizes: Record<string, { memoryBytes: number }>, list: HostContainer[], guards = 0): number {
  const ours = Object.entries(sizes).reduce((t, [s, z]) => t + (s === busy ? z.memoryBytes : Math.min(z.memoryBytes, PEER_IDLE_BYTES)), 0);
  const theirs = list.reduce((t, o) => t + (o.runner ? Math.min(o.memoryBytes, PEER_IDLE_BYTES) : Math.max(0, o.memoryBytes)), 0);
  return ours + theirs + guards;
}

describe("hostReserveBytes", () => {
  it("keeps 15% of the host, at least 4 GB, less on a small machine, and the .env value when set", () => {
    expect(hostReserveBytes({ hostMemoryBytes: 40 * GIB })).toBe(6 * GIB);
    expect(hostReserveBytes({ hostMemoryBytes: 16 * GIB })).toBe(4 * GIB);
    // A 5 GB machine keeps 2 GB, as before, so its one runner still gets 3 GB.
    expect(hostReserveBytes({ hostMemoryBytes: 5 * GIB })).toBe(2 * GIB);
    expect(hostReserveBytes({ hostMemoryBytes: 40 * GIB, hostReserveBytes: 10 * GIB })).toBe(10 * GIB);
  });
});

// BOS-4106 criterion 1 and 2: the owner's machine on 10 Dec 2026 (docker stats read by the CEO): a 39 GB host, this launcher's
// three companies (Boss Man Co busy, two idle at about 0.1 GB), staging's two runners (4 GB limits, under 0.1 GB used each) and
// other containers allowed 14.4 GB in all with the staging runners. A full check peaks at 4 to 4.7 GB (BOS-4095); BOS-4104: the
// check is taken at Boss Man's one shared figure for it, that peak rounded up.
const MEASURED_CHECK_BYTES = CHECK_PEAK_MB * 1024 ** 2;
const dec10Companies = { "boss-man-co": { agents: 12, checks: true }, "stainbeck-homelab": { agents: 2, checks: true }, holidayhours: { agents: 2, checks: true } };
const dec10Others: HostContainer[] = [
  { name: "boss-man-staging-runner-staging-company", memoryBytes: 4 * GIB, runner: true },
  { name: "boss-man-staging-runner-staging-smoke-check", memoryBytes: 4 * GIB, runner: true },
  { name: "penpot", memoryBytes: 4.6 * GIB },
  { name: "other-tool", memoryBytes: 1.8 * GIB },
  { name: "boss-man-server-1", memoryBytes: 0 },
  { name: "boss-man-db-1", memoryBytes: 0 },
];
const dec10: LauncherConfig = { ...base, requestedSlots: 1, requestedAgents: 12, companies: dec10Companies, hostMemoryBytes: 39 * GIB };
const dec10Slugs = Object.keys(dec10Companies).sort();

describe("planMemory on the 10 Dec 2026 machine (BOS-4106)", () => {
  it("gives the company that runs checks room for its agents plus a full check at the measured figure", () => {
    const { budget, sizes } = planMemory(dec10, dec10Slugs, dec10Others);
    expect(dec10Others.reduce((t, o) => t + o.memoryBytes, 0)).toBeCloseTo(14.4 * GIB, -6);
    const busy = sizes["boss-man-co"]!;
    // Was 6.25 GB (6,710,886,400 bytes) on 10 Dec. 2 GB for the runner, 1 GB an agent, and the 5 GB check.
    expect(busy.memoryBytes).toBeGreaterThanOrEqual(2 * GIB + 12 * GIB + MEASURED_CHECK_BYTES);
    expect(busy.slots).toBe(1);
    expect(budget).toMatchObject({ over: false, short: [], scaled: false });
    // The idle companies keep their own (smaller) needs.
    expect(sizes["stainbeck-homelab"]!.memoryBytes).toBe(9 * GIB);
    // And that one busy runner beside every other runner idle and every other container full stays within host − reserve.
    expect(oneBusy("boss-man-co", sizes, dec10Others, budget!.guardBytes)).toBeLessThanOrEqual(39 * GIB - budget!.reserveBytes);
  });

  it("the plan of 10 Dec counted every other runner at its limit and left the busy runner at the 6 GB floor", () => {
    // Today's rule, written out: host − reserve − guards − every other limit, shared with a 6 GB floor each first.
    const reserve = hostReserveBytes(dec10);
    const left = 39 * GIB - reserve - 3 * NETGUARD_MEMORY_BYTES - dec10Others.reduce((t, o) => t + o.memoryBytes, 0);
    expect(left - 2 * 6 * GIB).toBeLessThan(7 * GIB);
    expect(planMemory(dec10, dec10Slugs, dec10Others).sizes["boss-man-co"]!.memoryBytes).toBeGreaterThan(left - 2 * 6 * GIB + 10 * GIB);
  });

  it("limits on another stack's server and database (BOS-4038: 3 GB and 1 GB) don't push a production runner under 6 GB", () => {
    const more: HostContainer[] = [...dec10Others, { name: "boss-man-staging-server-1", memoryBytes: 3 * GIB }, { name: "boss-man-staging-db-1", memoryBytes: 1 * GIB }];
    const { budget, sizes } = planMemory(dec10, dec10Slugs, more);
    for (const s of dec10Slugs) expect(sizes[s]!.memoryBytes, s).toBeGreaterThanOrEqual(6 * GIB);
    expect(budget).toMatchObject({ over: false, short: [] });
    // At the run limit of 4 the owner set on 10 Dec, agents and a full check still fit with room to spare.
    const four = planMemory({ ...dec10, companies: { ...dec10Companies, "boss-man-co": { agents: 4, checks: true } } }, dec10Slugs, more);
    expect(four.sizes["boss-man-co"]!.memoryBytes).toBeGreaterThanOrEqual(2 * GIB + 4 * GIB + MEASURED_CHECK_BYTES);
  });

  it("when even that doesn't fit, marks the runner short and names the containers holding the memory", () => {
    // A 24 GB machine with a 14 GB Penpot: one runner may have 24 − 4 (reserve) − 14 − 2 idle runners = 4 GB, under 6 GB.
    const { budget, sizes } = planMemory({ ...dec10, hostMemoryBytes: 24 * GIB, guardMode: "off" }, dec10Slugs, [{ name: "penpot", memoryBytes: 14 * GIB }]);
    expect(budget!.short).toEqual(dec10Slugs);
    expect(budget!.over).toBe(true);
    expect(sizes["boss-man-co"]).toMatchObject({ memoryBytes: 4 * GIB, neededBytes: 19 * GIB });
    expect(sizes["boss-man-co"]!.why).toMatch(/^4 GB: less than the 19 GB this company's 12 agents at once and 1 check need, because that is the most one runner can have on this 24 GB machine\. 4 GB is kept for the server and database, other containers are allowed 14 GB \(penpot 14 GB\), and each other Boss Man runner is counted at 1 GB while idle\. That is under the 6 GB a runner should have so a new agent has room to start: give penpot 14 GB a smaller memory limit, lower Agents at once/);
  });
});

describe("planMemory (BOS-4032, BOS-4106)", () => {
  it("caps a runner so it fits beside idle runners and full other containers, and says why", () => {
    // 30 GB host: 4.5 GB reserve, the 6 GB tool, 2 staging runners at 1 GB idle: 17.5 GB, less 2 × 1 GB for our idle runners.
    const cfg = { ...pushed, companies, hostMemoryBytes: 30 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    expect(budget).toMatchObject({ hostBytes: 30 * GIB, otherLimitedBytes: 14 * GIB, budgetBytes: 17.5 * GIB, peerIdleBytes: GIB, needBytes: 38 * GIB, scaled: true, over: false, short: [] });
    expect(budget!.unlimited).toEqual(["boss-man-db-1", "boss-man-server-1"]);
    expect(sizes.big).toMatchObject({ memoryBytes: 15.5 * GIB, neededBytes: 22 * GIB, slots: 1 });
    expect(sizes.small1!.memoryBytes).toBe(8 * GIB);
    expect(sizes.small1!.neededBytes).toBeUndefined();
    expect(sizes.big!.why).toMatch(/^15\.5 GB: less than the 22 GB this company's 15 agents at once and 1 check need, because that is the most one runner can have on this 30 GB machine\. 4\.5 GB is kept for the server and database, other containers are allowed 6 GB \(some-tool 6 GB\), and each other Boss Man runner is counted at 1 GB while idle\. To give it all it needs: lower Agents at once, give some-tool 6 GB a smaller memory limit, or add memory\.$/);
    for (const s of Object.keys(sizes)) expect(oneBusy(s, sizes, others)).toBeLessThanOrEqual(30 * GIB - budget!.reserveBytes);
  });

  it("one busy runner beside idle others always fits, over a spread of machines and needs, unless the plan says over", () => {
    for (const host of [8, 12, 16, 24, 32, 39, 48, 64])
      for (const agents of [0, 1, 4, 12, 16]) {
        const cfg = { ...pushed, companies: { ...companies, big: { agents, checks: true } }, hostMemoryBytes: host * GIB };
        const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
        if (budget!.over) continue;
        for (const s of Object.keys(sizes)) expect(oneBusy(s, sizes, others), `${s} on ${host} GB, ${agents} agents`).toBeLessThanOrEqual(host * GIB - budget!.reserveBytes);
      }
  });

  it("gives each runner its own need when it fits", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 64 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], []);
    expect(budget).toMatchObject({ scaled: false, over: false, needBytes: 38 * GIB, runnersBytes: 38 * GIB });
    expect(sizes.big).toMatchObject({ memoryBytes: 22 * GIB, slots: 1 });
    expect(sizes.small1).toMatchObject({ memoryBytes: 8 * GIB, slots: 1 });
  });

  it("gives no check memory to a company whose checks don't run on its runner", () => {
    const cfg = { ...pushed, companies: { ...companies, small2: { agents: 1, checks: false } }, hostMemoryBytes: 64 * GIB };
    const { sizes } = planMemory(cfg, ["big", "small1", "small2"], []);
    // 2 GB + 1 GB for its one agent and no check would be 3 GB: lifted to the 6 GB a runner with an agent gets.
    expect(sizes.small2!.memoryBytes).toBe(6 * GIB);
    expect(sizes.small2!.why).toMatch(/no checks on this runner.*That would be 3 GB; 6 GB is the least a runner with an agent gets/);
  });

  it("a new company with one agent and no code project gets room for the agent's first start (adversarial and infra reviews)", () => {
    // Freddy's case: a 1-agent company with no checks was planned at 3 GB, under a new OpenCode agent's 3.2-4.1 GB first start
    // (BOS-4037), so its agent was stopped on every start. The runner's per-agent ceiling at 6 GB is 5 GB (run-mem-guard.test.ts).
    const cfg = { ...pushed, companies: { one: { agents: 1, checks: false } }, hostMemoryBytes: 40 * GIB };
    expect(planMemory(cfg, ["one"], others).sizes.one!.memoryBytes).toBe(6 * GIB);
    // Beside the big one on the 40 GB host, it still keeps its 6 GB.
    const both = planMemory({ ...cfg, companies: { ...cfg.companies, big: companies.big } }, ["big", "one"], others);
    expect(both.sizes.one!.memoryBytes).toBe(6 * GIB);
    expect(both.budget!.over).toBe(false);
    // A company with every agent paused needs no agent room.
    expect(planMemory({ ...cfg, companies: { one: { agents: 0, checks: false } } }, ["one"], others).sizes.one!.memoryBytes).toBe(2 * GIB);
  });

  it("counts a BOSSMAN_RUNNER_MEMORY size as it is, says when it is more than one runner may have, and reports whether it is set", () => {
    // The 9 December stopgap (9 GB each) fits now: one runner may have 40 − 6 − 6 − 2 − 2 = 24 GB.
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB, envMemoryCap: 9 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    expect(Object.values(sizes).map((s) => s.memoryBytes)).toEqual([9 * GIB, 9 * GIB, 9 * GIB]);
    expect(budget).toMatchObject({ scaled: false, over: false, runnersBytes: 27 * GIB, envMemoryCap: 9 * GIB });
    expect(planMemory({ ...cfg, envMemoryCap: undefined }, ["big", "small1", "small2"], others).budget!.envMemoryCap).toBeNull();
    // 25 GB each is more than any one runner may have there.
    expect(planMemory({ ...cfg, envMemoryCap: 25 * GIB }, ["big", "small1", "small2"], others).budget!.over).toBe(true);
  });

  it("never gives a runner less than 1 GB, and says the machine is over when even that doesn't fit", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 8 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], [{ name: "big-tool", memoryBytes: 6 * GIB }]);
    for (const s of Object.values(sizes)) expect(s.memoryBytes).toBeGreaterThanOrEqual(GIB);
    expect(budget).toMatchObject({ budgetBytes: 0, scaled: true, over: true });
    expect(sizes.big!.why).toMatch(/under the 6 GB a runner should have so a new agent has room to start/);
  });

  it("reports a company's real need, not the host's cap, on a machine too small for it (infra review)", () => {
    // 16 GB host, one company: 12 agents and a check need 19 GB; host − reserve is 12 GB. The plan said "needs 12 GB" before.
    const solo = { ...pushed, requestedAgents: 12, companies: { solo: { agents: 12, checks: true } } };
    const mid = planMemory({ ...solo, hostMemoryBytes: 16 * GIB }, ["solo"], []);
    expect(mid.sizes.solo).toMatchObject({ memoryBytes: 12 * GIB, neededBytes: 19 * GIB });
    expect(mid.sizes.solo!.why).toMatch(/^12 GB: less than the 19 GB this company's 12 agents at once and 1 check need/);
    expect(mid.budget).toMatchObject({ needBytes: 19 * GIB, scaled: true, over: false, short: [] });
    // 8 GB host, one company of 6 agents and a check (13 GB): host − reserve is 4.8 GB, under the 6 GB floor. Before, the plan
    // had already capped the need at 4.8 GB, so it "fitted" and Settings said nothing.
    const small = planMemory({ ...solo, companies: { solo: { agents: 6, checks: true } }, hostMemoryBytes: 8 * GIB }, ["solo"], []);
    expect(small.sizes.solo!.neededBytes).toBe(13 * GIB);
    expect(small.sizes.solo!.memoryBytes).toBeLessThan(6 * GIB);
    expect(small.budget).toMatchObject({ short: ["solo"], over: true, scaled: true, needBytes: 13 * GIB });
    expect(small.sizes.solo!.why).toMatch(/under the 6 GB a runner should have/);
  });

  it("BOS-5070: on a 3.7 GB machine with one company and one agent, gives only advice that fits", () => {
    const cfg = { ...base, requestedSlots: 1, requestedAgents: 1, companies: { "fernfield-reports": { agents: 1, checks: false } }, hostMemoryBytes: 3.7 * GIB, guardMode: "off" as const };
    const { budget, sizes } = planMemory(cfg, ["fernfield-reports"], []);
    expect(sizes["fernfield-reports"]!.memoryBytes).toBe(2 * GIB);
    expect(sizes["fernfield-reports"]!.why).toBe(
      "2 GB: less than the 6 GB this company's 1 agent at once needs, because that is the most one runner can have on this 3.7 GB machine. " +
        "1.5 GB is kept for the server and database. That is under the 6 GB a runner should have so a new agent has room to start: add memory.",
    );
    expect(sizes["fernfield-reports"]!.why).not.toMatch(/lower Agents at once|move a company|other Boss Man runner/);
    expect(budget!.runnerCount).toBe(1);
    expect(budget!.shortCanLowerAgents).toBe(false);
    // A single agent and a check takes the plural verb; two agents can be advised to lower Agents at once.
    const withCheck = planMemory({ ...cfg, requestedAgents: 1, companies: { "fernfield-reports": { agents: 1, checks: true } } }, ["fernfield-reports"], []);
    expect(withCheck.sizes["fernfield-reports"]!.why).toMatch(/this company's 1 agent at once and 1 check need,/);
    const twoAgents = planMemory({ ...cfg, requestedAgents: 2, companies: { "fernfield-reports": { agents: 2, checks: false } } }, ["fernfield-reports"], []);
    expect(twoAgents.budget!.shortCanLowerAgents).toBe(true);
    expect(twoAgents.sizes["fernfield-reports"]!.why).toMatch(/lower Agents at once/);
  });

  it("keeps each runner's own plan when the host's size or the settings aren't known yet", () => {
    expect(planMemory({ ...pushed, companies }, ["big"], others).budget).toBeNull();
    expect(planMemory({ ...base, hostMemoryBytes: 40 * GIB }, ["big"], others).budget).toBeNull();
  });

  it("an older server's push (no companies) sizes every runner alike, each fitting beside idle others", () => {
    const cfg = { ...pushed, hostMemoryBytes: 40 * GIB };
    const { budget, sizes } = planMemory(cfg, ["a", "b", "c"], others);
    expect(new Set(Object.values(sizes).map((s) => s.memoryBytes)).size).toBe(1);
    for (const s of Object.keys(sizes)) expect(oneBusy(s, sizes, others)).toBeLessThanOrEqual(40 * GIB - budget!.reserveBytes);
  });

  it("counts this launcher's own network guards, 64 MB per runner, and none with the guard off", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB, guardMode: undefined };
    const { budget } = planMemory(cfg, ["big", "small1", "small2"], others);
    expect(budget).toMatchObject({ guardBytes: 3 * NETGUARD_MEMORY_BYTES, budgetBytes: 26 * GIB - 3 * NETGUARD_MEMORY_BYTES, over: false });
    expect(planMemory({ ...cfg, guardMode: "off" }, ["big"], others).budget!.guardBytes).toBe(0);
  });

  it("counts another stack's runner at 1 GB idle, but any other container at its whole limit", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB };
    const asRunner = planMemory(cfg, ["big"], [{ name: "staging-runner", memoryBytes: 8 * GIB, runner: true }]).budget!;
    const asTool = planMemory(cfg, ["big"], [{ name: "staging-runner", memoryBytes: 8 * GIB }]).budget!;
    expect(asRunner.budgetBytes - asTool.budgetBytes).toBe(7 * GIB);
  });

  it("rounds a capped size down to 256 MB, so a small container coming or going moves a runner by one step at most (infra review)", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 30 * GIB };
    const before = planMemory(cfg, ["big", "small1", "small2"], others).sizes;
    for (const s of Object.values(before)) expect(s.memoryBytes % SIZE_STEP_BYTES).toBe(0);
    // A 64 MB backup job starts elsewhere on the host.
    const after = planMemory(cfg, ["big", "small1", "small2"], [...others, { name: "backup-job", memoryBytes: 64 * 1024 ** 2 }]).sizes;
    for (const s of Object.keys(before)) expect(before[s]!.memoryBytes - after[s]!.memoryBytes).toBeLessThanOrEqual(SIZE_STEP_BYTES);
  });

  it("keeps an earlier larger size (BOS-1498) only up to what one runner may have (adversarial review)", () => {
    // Boss Man Co's runner was made at 25 GB before; its settings now need 22 GB.
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB, kept: { bytes: 25 * GIB, slots: 1, agents: 15 } };
    expect(planCompany(cfg, "big").memoryBytes).toBe(25 * GIB);
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    // One runner may have 24 GB there; the small ones are not cut for it.
    expect(sizes.big!.memoryBytes).toBe(24 * GIB);
    expect(sizes.small1!.memoryBytes).toBe(8 * GIB);
    expect(budget!.over).toBe(false);
    // With room for everything, the kept size stands.
    expect(planMemory({ ...cfg, hostMemoryBytes: 64 * GIB }, ["big", "small1", "small2"], []).sizes.big!.memoryBytes).toBe(25 * GIB);
  });

  it("lowering a setting moves a runner off its kept size to the host's sizing with its checks, not to agents alone (BOS-4348)", () => {
    // 16 Dec 2026: a 39.1 GiB machine, Boss Man Co with 11 agents at once and 3 checks, an 8 GB tool beside it. The runner had
    // been kept at a larger earlier size; a lowered setting dropped the kept size, and the server's need said "no checks" (a check
    // worker took both kinds), so the runner fell to 2 GB + 11 x 1 GB = 13 GB while it still ran three checks.
    const host = 41_995_321_344;
    const tool: HostContainer[] = [{ name: "some-tool", memoryBytes: 8 * GIB }];
    const kept = { bytes: 25 * GIB, slots: 3, agents: 12 };
    const cfg = (checks: boolean): LauncherConfig => ({ ...pushed, requestedSlots: 3, hostMemoryBytes: host, kept, companies: { "boss-man-co": { agents: 11, checks } } });
    const was = planMemory(cfg(false), ["boss-man-co"], tool).sizes["boss-man-co"]!;
    expect(was.memoryBytes).toBe(13 * GIB); // the old input: what memory.max read inside the runner after the 19:53 recreate
    const now = planMemory(cfg(true), ["boss-man-co"], tool).sizes["boss-man-co"]!;
    // The server now sends checks: true, so the runner gets the most one runner may have here, and as many checks as fit in it.
    const room = host - hostReserveBytes({ hostMemoryBytes: host }) - 8 * GIB;
    expect(now.memoryBytes).toBe(Math.floor(room / SIZE_STEP_BYTES) * SIZE_STEP_BYTES);
    expect(now.memoryBytes).toBeGreaterThan(24 * GIB);
    expect(now.slots).toBe(2); // (25 GB - 13 GB for the agents) / 5 GB a check
    expect(now.neededBytes).toBe(28 * GIB);
    expect(now.why).toMatch(/less than the 28 GB this company's 11 agents at once and 3 checks need/);
  });

  it("on a busy shared host, the runner that takes checks fits its agents plus each check slot at the measured peak, beside the others (BOS-4348, infra review)", () => {
    // BOS-4203's busy-host case for this change: three companies (Boss Man Co with 11 agents and 3 checks), staging's two runners
    // counted idle, other containers at their limits, the server and database with none, network guards on, and no kept size.
    const host = 41_995_321_344;
    const needs = (checks: boolean) => ({ "boss-man-co": { agents: 11, checks }, "stainbeck-homelab": { agents: 2, checks: true }, holidayhours: { agents: 2, checks: false } });
    const cfg = (checks: boolean): LauncherConfig => ({ ...base, requestedSlots: 3, requestedAgents: 11, hostMemoryBytes: host, companies: needs(checks) });
    const slugs = Object.keys(needs(true)).sort();
    const { budget, sizes } = planMemory(cfg(true), slugs, dec10Others);
    expect(budget!.guardBytes).toBe(3 * NETGUARD_MEMORY_BYTES);
    const busy = sizes["boss-man-co"]!;
    expect(busy.slots).toBeGreaterThanOrEqual(1);
    // Every check slot it is given fits at the measured 4.7 GB beside its 11 agents, so three agents and its checks don't meet a kill.
    expect(2 * GIB + 11 * GIB + busy.slots * MEASURED_CHECK_BYTES).toBeLessThanOrEqual(busy.memoryBytes);
    expect(oneBusy("boss-man-co", sizes, dec10Others, budget!.guardBytes)).toBeLessThanOrEqual(host - budget!.reserveBytes);
    // The other code company keeps its own check; the company with no code gets none (2 + 2 GB, raised to the 6 GB a runner with an agent should have).
    expect(sizes["stainbeck-homelab"]!.memoryBytes).toBeGreaterThanOrEqual(2 * GIB + 2 * GIB + MEASURED_CHECK_BYTES);
    expect(sizes.holidayhours!.memoryBytes).toBe(6 * GIB);
    // The old input (checks: false for Boss Man Co) on the same host: 13 GB, no room for the checks the dispatcher still gave it.
    const was = planMemory(cfg(false), slugs, dec10Others).sizes["boss-man-co"]!;
    expect(was.memoryBytes).toBe(13 * GIB);
    expect(2 * GIB + 11 * GIB + MEASURED_CHECK_BYTES).toBeGreaterThan(was.memoryBytes);
  });

  it("says the machine is over when running runners still have their old, larger limits, though the plan fits (infra review)", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 40 * GIB };
    const { budget, sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    expect(budget!.over).toBe(false);
    // The 8 Dec runners: 25 GB each, not yet recreated.
    const stale = withActual(budget!, sizes, { big: 25 * GIB, small1: 25 * GIB, small2: 25 * GIB });
    expect(stale).toMatchObject({ over: true, actualRunnersBytes: 75 * GIB });
    // Once recreated at their sizes it fits again.
    const done = withActual(budget!, sizes, Object.fromEntries(Object.entries(sizes).map(([s, z]) => [s, z.memoryBytes])));
    expect(done.over).toBe(false);
  });

  it("puts the company's size into its container, with its check slots and the per-agent ceiling", () => {
    const cfg = { ...pushed, companies, hostMemoryBytes: 30 * GIB, agentMemoryBytes: 6 * GIB };
    const { sizes } = planMemory(cfg, ["big", "small1", "small2"], others);
    const spec = containerSpec(cfg, "big", undefined, null, sizes.big);
    expect(spec.HostConfig.Memory).toBe(sizes.big!.memoryBytes);
    expect(spec.HostConfig.MemorySwap).toBe(sizes.big!.memoryBytes);
    // 15.5 GB is under the 17 GB its 15 agents need before any check, so it keeps the one check slot every runner has.
    expect(sizes.big!.slots).toBe(1);
    expect(spec.Env.some((e) => e.startsWith("BOSSMAN_CHECK_SLOTS="))).toBe(false);
    expect(spec.Env).toContain(`BOSSMAN_AGENT_MEMORY=${6 * GIB}`);
    expect(sum(sizes)).toBe(15.5 * GIB + 16 * GIB);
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

  // The same plan under another name: "constructor" must come out exactly as "other" does, when it is cut to fit as well.
  const asSlug = (slug: string) => {
    const cfg = { ...pushed, companies: { ...companies, [slug]: { agents: 30, checks: true } }, hostMemoryBytes: 24 * GIB };
    return planMemory(cfg, ["big", slug], others);
  };

  it("is cut to fit from its own entry", () => {
    const named = asSlug("constructor");
    const plain = asSlug("other");
    expect(plain.budget!.scaled).toBe(true);
    expect(named.budget).toEqual(plain.budget);
    expect(named.sizes.constructor).toEqual(plain.sizes.other);
  });

  it("is read as its own limit in `over` when only the plan lists it", () => {
    // With a plain read, actual["constructor"] was Object.prototype's function: its limit read NaN and every cap beside it NaN,
    // so a running runner far over its cap never put the machine over.
    const over = (slug: string, bigBytes: number) => {
      const { budget, sizes } = asSlug(slug);
      return withActual(budget!, sizes, { big: bigBytes }).over;
    };
    expect(over("other", 60 * GIB)).toBe(true);
    expect(over("constructor", 60 * GIB)).toBe(true);
    expect(over("constructor", 1 * GIB)).toBe(over("other", 1 * GIB));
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
