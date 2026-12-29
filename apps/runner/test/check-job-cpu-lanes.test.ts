// BOS-3867: two queued check jobs on a check worker run at the same time, each in its own lane of CPUs. What each one sees from
// inside (nproc, the CPUs its processes may use, the thread cap the check scripts read) is its lane, and together the two never
// use more than slots x threads CPUs. This runs the real job path (Workspaces.runCommitCheck), not a model of it.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CpuLanes, allowedCpus, parseCpuList, reservedCpus } from "../src/cpu-lanes.js";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { Workspaces } from "../src/workspace.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();
const projectId = "22222222-2222-4222-8222-222222222222";

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const d of dirs.splice(0)) await retryRemoveFolder(d);
});

function repo() {
  const bare = tmp("bm-lane-origin-");
  git(bare, "init", "-q", "--bare", "-b", "main");
  const seed = tmp("bm-lane-seed-");
  git(seed, "clone", "-q", bare, ".");
  writeFileSync(path.join(seed, "README.md"), "A site\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const root = tmp("bm-lane-root-");
  mkdirSync(path.join(root, "repos"), { recursive: true });
  git(root, "clone", "-q", "--bare", bare, path.join(root, "repos", `${projectId}.git`));
  return { root, commit: git(seed, "rev-parse", "HEAD") };
}

describe("two queued checks in two CPU lanes (BOS-3867)", () => {
  it("each job sees only its own lane, the thread cap is the lane's width, and the two never exceed slots x threads", async () => {
    const { root, commit } = repo();
    const meet = tmp("bm-lane-meet-");
    const ws = new Workspaces(root, process.env, undefined, undefined, { level: "unavailable" });
    ws.cpuLanes = CpuLanes.create({ slots: 2 });
    expect(ws.cpuLanes, "taskset must work where this test runs").not.toBeNull();
    // Each job says it has started, waits (with a deadline) until the other has too, so both lanes are held at once, then
    // reports what it sees from a child in its own session, as a test tool would.
    const command = (me: string) =>
      `touch ${meet}/${me}; i=0; while [ "$(ls ${meet} | wc -l)" -lt 2 ] && [ $i -lt 600 ]; do i=$((i+1)); sleep 0.1; done; ` +
      `setsid sh -c 'echo "seen=$(nproc) allowed=$(grep Cpus_allowed_list /proc/self/status | cut -f2) cap=$BOSSMAN_CHECK_THREADS"' </dev/null`;
    const [a, b] = await Promise.all([
      ws.runCommitCheck({ projectId, jobId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", commit }, command("a"), 120_000),
      ws.runCommitCheck({ projectId, jobId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", commit }, command("b"), 120_000),
    ]);
    const read = (r: { ok: boolean; output: string }) => {
      expect(r.ok, r.output).toBe(true);
      const m = /seen=(\d+) allowed=(\S+) cap=(\d+)/.exec(r.output);
      expect(m, r.output).not.toBeNull();
      return { seen: Number(m![1]), cpus: parseCpuList(m![2]), cap: Number(m![3]) };
    };
    const one = read(a);
    const two = read(b);
    for (const j of [one, two]) {
      expect(j.seen).toBe(j.cpus.length); // nproc is the lane
      expect(j.cap).toBeGreaterThanOrEqual(1);
      expect(j.cap).toBeLessThanOrEqual(j.cpus.length); // memory may cap workers below the lane's CPU width
    }
    expect(one.cpus.length).toBe(two.cpus.length);
    const union = new Set([...one.cpus, ...two.cpus]);
    expect(union.size).toBeLessThanOrEqual(one.cpus.length + two.cpus.length);
    const allowed = new Set(allowedCpus());
    expect([...union].every((c) => allowed.has(c))).toBe(true);
    // With room for both lanes, they are two different sets of CPUs, so the two checks never compete for one thread.
    if (allowed.size >= one.cpus.length + two.cpus.length) expect(union.size).toBe(one.cpus.length + two.cpus.length);
  });

  // BOS-3871: the company runner makes its lanes the way main.ts does (optIn), so BOSSMAN_CHECK_CPU_LANES decides.
  it("on the company runner, BOSSMAN_CHECK_CPU_LANES=on puts two checks at once in their own lanes; unset leaves them as they were", async () => {
    const { root, commit } = repo();
    const meet = tmp("bm-lane-meet-");
    const see = `setsid sh -c 'echo "seen=$(nproc) allowed=$(grep Cpus_allowed_list /proc/self/status | cut -f2) cap=\${BOSSMAN_CHECK_THREADS:-none}"' </dev/null`;
    const both = (me: string) => `touch ${meet}/${me}; i=0; while [ "$(ls ${meet} | wc -l)" -lt 2 ] && [ $i -lt 600 ]; do i=$((i+1)); sleep 0.1; done; ${see}`;
    const ids = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"] as const;

    const off = new Workspaces(root, process.env, undefined, undefined, { level: "unavailable" });
    off.cpuLanes = CpuLanes.create({ slots: 2, env: {}, optIn: true });
    expect(off.cpuLanes).toBeNull();
    const plain = await off.runCommitCheck({ projectId, jobId: ids[0], commit }, see, 60_000);
    expect(plain.ok, plain.output).toBe(true);
    expect(plain.output).toMatch(new RegExp(`seen=${allowedCpus().length} .*cap=none`));

    const said: string[] = [];
    const on = new Workspaces(root, process.env, undefined, undefined, { level: "unavailable" });
    on.cpuLanes = CpuLanes.create({ slots: 2, env: { BOSSMAN_CHECK_CPU_LANES: "on" }, optIn: true, log: (m) => said.push(m) });
    expect(on.cpuLanes, "taskset must work where this test runs").not.toBeNull();
    const [a, b] = await Promise.all([
      on.runCommitCheck({ projectId, jobId: ids[0], commit }, both("a"), 120_000),
      on.runCommitCheck({ projectId, jobId: ids[1], commit }, both("b"), 120_000),
    ]);
    const read = (r: { ok: boolean; output: string }) => {
      expect(r.ok, r.output).toBe(true);
      const m = /seen=(\d+) allowed=(\S+) cap=(\d+)/.exec(r.output);
      expect(m, r.output).not.toBeNull();
      return { seen: Number(m![1]), cpus: parseCpuList(m![2]), cap: Number(m![3]) };
    };
    const one = read(a);
    const two = read(b);
    for (const j of [one, two]) {
      expect(j.seen).toBe(j.cpus.length);
      expect(j.cap).toBeGreaterThanOrEqual(1);
      expect(j.cap).toBeLessThanOrEqual(j.cpus.length);
    }
    expect(one.cpus.length).toBe(two.cpus.length);
    expect(new Set([...one.cpus, ...two.cpus]).size).toBeLessThanOrEqual(one.cpus.length + two.cpus.length);
    // The lowest CPUs stay free of checks for agents and the server (the reserve), when the machine has more than one CPU.
    const every = allowedCpus();
    const kept = every.slice(0, reservedCpus(every.length));
    for (const c of [...one.cpus, ...two.cpus]) expect(kept).not.toContain(c);
    expect(said.filter((m) => /cpu lane \d+: .* runs on CPUs/.test(m))).toHaveLength(2);
  });

  it("with no lanes (not a check worker), a job is left as it was: it sees what the container has", async () => {
    const { root, commit } = repo();
    const ws = new Workspaces(root, process.env, undefined, undefined, { level: "unavailable" });
    const r = await ws.runCommitCheck({ projectId, jobId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", commit }, 'echo "seen=$(nproc) cap=${BOSSMAN_CHECK_THREADS:-none}"', 60_000);
    expect(r.ok, r.output).toBe(true);
    expect(r.output).toMatch(new RegExp(`seen=${allowedCpus().length} cap=none`));
  });
});
