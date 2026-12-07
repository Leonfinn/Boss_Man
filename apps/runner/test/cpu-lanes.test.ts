// BOS-3867: each queued check runs in its own lane of CPUs, so N checks of T threads keep to N x T (a lane for normal tools, not a hard cap).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { CpuLanes, allowedCpus, cpuList, defaultThreads, laneCpus, parseCpuList, quotaCpus, withCpuLane } from "../src/cpu-lanes.js";

const run = promisify(execFile);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("cpu lists", () => {
  it("reads and writes the lists taskset and /proc use", () => {
    expect(parseCpuList("0-3,8,10-11")).toEqual([0, 1, 2, 3, 8, 10, 11]);
    expect(parseCpuList(" 8-15\n")).toEqual(range(8, 15));
    expect(parseCpuList("")).toEqual([]);
    expect(parseCpuList("0-x")).toEqual([]);
    expect(parseCpuList("5-2")).toEqual([]);
    expect(cpuList([8, 9, 10, 11, 15])).toBe("8-11,15");
    expect(cpuList([3])).toBe("3");
  });

  it("takes the allowed CPUs from /proc, and every CPU when it cannot be read", () => {
    expect(allowedCpus((p) => (p === "/proc/self/status" ? "Name:\tnode\nCpus_allowed_list:\t8-15\nMems_allowed:\t1\n" : null), 16)).toEqual(range(8, 15));
    expect(allowedCpus(() => null, 3)).toEqual([0, 1, 2]);
  });

  it("reads a CPU quota, cgroup v2 and v1, and says nothing when unlimited", () => {
    expect(quotaCpus((p) => (p === "/sys/fs/cgroup/cpu.max" ? "400000 100000\n" : null))).toBe(4);
    expect(quotaCpus((p) => (p === "/sys/fs/cgroup/cpu.max" ? "max 100000\n" : null))).toBeUndefined();
    const v1: Record<string, string> = { "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "200000", "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000" };
    expect(quotaCpus((p) => v1[p] ?? null)).toBe(2);
    expect(quotaCpus(() => null)).toBeUndefined();
  });
});

describe("lanes", () => {
  it("gives 2 checks of 4 threads two separate lanes from the top of 16 CPUs (the plan's 8-15 without a cpuset)", () => {
    const all = range(0, 15);
    expect(laneCpus(all, 0, 4)).toEqual(range(12, 15));
    expect(laneCpus(all, 1, 4)).toEqual(range(8, 11));
    // The CPUs 0-7 are never used by a worker of 2 x 4.
    expect([...laneCpus(all, 0, 4), ...laneCpus(all, 1, 4)].every((c) => c >= 8)).toBe(true);
  });

  it("stays inside a cpuset the container already has", () => {
    const set = range(8, 15);
    expect(laneCpus(set, 0, 4)).toEqual(range(12, 15));
    expect(laneCpus(set, 1, 4)).toEqual(range(8, 11));
  });

  it("shares lanes when the machine has fewer CPUs than lanes x threads, never going outside the allowed CPUs", () => {
    const small = range(0, 3);
    expect(laneCpus(small, 0, 4)).toEqual(range(0, 3));
    expect(laneCpus(small, 1, 4)).toEqual(range(0, 3));
    expect(laneCpus(small, 0, 9)).toEqual(range(0, 3)); // wider than the machine: clamped
  });

  it("sizes threads from the CPUs and the quota, at most 4 and at least 1", () => {
    expect(defaultThreads(16, 2)).toBe(4);
    expect(defaultThreads(64, 2)).toBe(4);
    expect(defaultThreads(4, 2)).toBe(2);
    expect(defaultThreads(1, 2)).toBe(1);
    const quota = new CpuLanes({ slots: 2, allowed: range(0, 15), quota: 4 });
    expect(quota.usable).toBe(4);
    expect(quota.acquire("a").threads).toBe(2); // `cpus: 4` and 2 checks: 2 threads each, as scripts/check-threads.mjs says
  });

  it("holds a lane until it is released, then gives it out again, and shares the least used lane when more checks than slots start", () => {
    const lanes = new CpuLanes({ slots: 2, allowed: range(0, 15) });
    const a = lanes.acquire("a");
    const b = lanes.acquire("b");
    expect(a.cpus).toBe("12-15");
    expect(b.cpus).toBe("8-11");
    const c = lanes.acquire("c");
    expect(["12-15", "8-11"]).toContain(c.cpus);
    c.release();
    a.release();
    a.release(); // twice is harmless
    expect(lanes.acquire("d").cpus).toBe("12-15");
    b.release();
  });

  it("uses the owner's threads-per-check when set, and never more than the machine has", () => {
    const lanes = new CpuLanes({ slots: 2, allowed: range(0, 15) });
    const a = lanes.acquire("a", 3);
    expect(a.threads).toBe(3);
    expect(a.cpus).toBe("13-15");
    expect(lanes.acquire("b", 99).threads).toBe(16);
  });
});

describe("CpuLanes.create", () => {
  const read = (p: string) => (p === "/proc/self/status" ? "Cpus_allowed_list:\t0-15\n" : null);

  it("is on when taskset works, and says so", () => {
    const said: string[] = [];
    const lanes = CpuLanes.create({ slots: 2, env: {}, log: (m) => said.push(m), read, probe: () => true });
    expect(lanes).not.toBeNull();
    expect(said.join("\n")).toMatch(/cpu lanes: on\. 2 check\(s\) at once, 4 threads each by default, from the top of CPUs 0-15/);
  });

  it("is off, with the reason in the log, when switched off or when taskset is not usable", () => {
    const said: string[] = [];
    expect(CpuLanes.create({ slots: 2, env: { BOSSMAN_CHECK_CPU_LANES: "off" }, log: (m) => said.push(m), read, probe: () => true })).toBeNull();
    expect(CpuLanes.create({ slots: 2, env: {}, log: (m) => said.push(m), read, probe: () => false })).toBeNull();
    expect(said[0]).toMatch(/off \(BOSSMAN_CHECK_CPU_LANES=off\)/);
    expect(said[1]).toMatch(/not available \(taskset is missing or refused/);
  });

  it("on the shared company runner, lanes are opt-in: only BOSSMAN_CHECK_CPU_LANES=on turns them on (BOS-3871)", () => {
    const said: string[] = [];
    const make = (env: NodeJS.ProcessEnv) => CpuLanes.create({ slots: 3, env, optIn: true, log: (m) => said.push(m), read, probe: () => true });
    expect(make({})).toBeNull();
    expect(make({ BOSSMAN_CHECK_CPU_LANES: "" })).toBeNull();
    expect(make({ BOSSMAN_CHECK_CPU_LANES: "off" })).toBeNull();
    expect(said.filter((m) => /opt-in on this runner/.test(m))).toHaveLength(3);
    expect(make({ BOSSMAN_CHECK_CPU_LANES: " ON " })).not.toBeNull();
    expect(said.at(-1)).toMatch(/cpu lanes: on\. 3 check\(s\) at once/);
  });
});

describe("two real checks in two lanes", () => {
  // The real processes, not a model: 2 lanes on this machine, a shell in each that starts a child in its own session (setsid,
  // as a test tool might) which reads what it can see. nproc and /proc's CPU list are what os.availableParallelism() and
  // Chromium read, so a tool in the lane sizes itself to the lane, and the two lanes together are at most 2 x T CPUs.
  it("each check sees only its own lane, its children too, and together they are never more than slots x threads", async () => {
    const lanes = CpuLanes.create({ slots: 2 });
    expect(lanes, "taskset must work where this test runs").not.toBeNull();
    const l1 = lanes!.acquire("one");
    const l2 = lanes!.acquire("two");
    const see = async (cpus: string) => {
      const { bin, args } = withCpuLane({ bin: "sh", args: ["-c", "setsid sh -c 'nproc; grep Cpus_allowed_list /proc/self/status' </dev/null"] }, cpus);
      const { stdout } = await run(bin, args);
      const [n, listed] = stdout.trim().split("\n");
      return { n: Number(n), cpus: parseCpuList((listed ?? "").split(":")[1]) };
    };
    const [one, two] = await Promise.all([see(l1.cpus), see(l2.cpus)]);
    expect(one.n).toBe(l1.threads);
    expect(two.n).toBe(l2.threads);
    expect(one.cpus).toEqual(parseCpuList(l1.cpus));
    expect(two.cpus).toEqual(parseCpuList(l2.cpus));
    const union = new Set([...one.cpus, ...two.cpus]);
    expect(union.size).toBeLessThanOrEqual(2 * l1.threads);
    // Every CPU used is one this container was allowed to use.
    const allowed = new Set(allowedCpus());
    expect([...union].every((c) => allowed.has(c))).toBe(true);
    l1.release();
    l2.release();
  });
});
