// BOS-3867: a check's tools keep to its share of CPU threads, whatever the host's CPU setup is. This is a lane that stops
// normal tools going wider, not a hard cap: only the compose file's `cpus:` line is a hard cap on the whole container.
//
// Why: BOS-674 caps the number of test WORKERS per check (BOSSMAN_CHECK_THREADS), but one test worker is not one thread. A
// vitest worker that drives a browser kept 12 Chromium processes and 239 threads alive and used 1.4 cores at its peak
// (measured 6 Dec 2026), and git, pnpm and Node size their own pools from the CPUs they can see. A worker whose container has
// no cpuset and no quota (the shipped compose file leaves both off) therefore showed 16 CPUs to every check and used about
// 7.3 cores for 2 checks with nothing to stop it going higher.
//
// What this does: each check job gets its own "lane", a fixed set of CPUs taken from the CPUs this container may already
// use, and its process (with every child, including setsid ones) is started under `taskset -c <lane>`. CPU affinity is
// inherited by every descendant and is what nproc, os.availableParallelism(), Chromium and git read, so the job's tools size
// themselves to the lane and the scheduler keeps them on it. N lanes of T CPUs hold N x T threads in total; a program that
// deliberately widens its own affinity (nothing in a check does) could still leave the lane, which is why `cpus:` stays the
// only hard cap. It needs no capability and no change to the owner's compose file: it works the same on TrueNAS, a Proxmox VM or LXC and plain Linux.
// Lanes are taken from the TOP of the allowed CPUs (the last N x T), so the low-numbered CPUs, where a host's own work tends
// to land, stay free; that is what the wiki plan's cpuset "8-15" did by hand.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";

export const MAX_THREADS_PER_CHECK = 4;

type Read = (path: string) => string | null;
const readFile: Read = (p) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

/** "0-3,8,10-11" -> [0,1,2,3,8,10,11]. Anything that is not a list gives []. */
export function parseCpuList(text: string | null | undefined): number[] {
  const out = new Set<number>();
  for (const part of (text ?? "").trim().split(",")) {
    const m = /^\s*(\d{1,5})(?:\s*-\s*(\d{1,5}))?\s*$/.exec(part);
    if (!m) return [];
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (b < a || b - a > 4096) return [];
    for (let i = a; i <= b; i++) out.add(i);
  }
  return [...out].sort((x, y) => x - y);
}

/** [8,9,10,11,15] -> "8-11,15": the form taskset -c takes. */
export function cpuList(cpus: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < cpus.length; ) {
    let j = i;
    while (j + 1 < cpus.length && cpus[j + 1] === (cpus[j] ?? NaN) + 1) j++;
    parts.push(j === i ? String(cpus[i]) : `${cpus[i]}-${cpus[j]}`);
    i = j + 1;
  }
  return parts.join(",");
}

/** The CPUs this process may run on (what a cpuset or `taskset` left it), from /proc; every CPU the machine reports when unreadable. */
export function allowedCpus(read: Read = readFile, fallbackCount: number = availableParallelism()): number[] {
  const line = /^Cpus_allowed_list:\s*(.+)$/m.exec(read("/proc/self/status") ?? "")?.[1];
  const listed = parseCpuList(line);
  return listed.length ? listed : Array.from({ length: Math.max(1, fallbackCount) }, (_, i) => i);
}

/** CPUs a cgroup quota (`cpus: 4` in compose) allows; undefined when unlimited or unknown. */
export function quotaCpus(read: Read = readFile): number | undefined {
  const v2 = read("/sys/fs/cgroup/cpu.max");
  if (v2 !== null) {
    const [quota, period] = v2.trim().split(/\s+/);
    const q = Number(quota), p = Number(period);
    return quota !== "max" && q > 0 && p > 0 ? q / p : undefined;
  }
  const q = Number(read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us")), p = Number(read("/sys/fs/cgroup/cpu/cpu.cfs_period_us"));
  return q > 0 && p > 0 ? q / p : undefined;
}

/** Threads one check gets when nothing sets it: its share of the usable CPUs, at most 4, never below 1 (the same rule as scripts/check-threads.mjs). */
export function defaultThreads(usable: number, slots: number): number {
  return Math.max(1, Math.min(MAX_THREADS_PER_CHECK, Math.floor(usable / Math.max(1, slots))));
}

/** Memory one test worker may need: the same figure as BYTES_PER_WORKER in scripts/check-threads.mjs (BOS-1027). */
export const BYTES_PER_WORKER = 1.2 * 1024 ** 3;

/** Bytes the cgroup still has free (limit minus use, not counting reclaimable cache); undefined with no limit or when unreadable. Same rule as scripts/check-threads.mjs. */
export function cgroupFreeMemory(read: Read = readFile): number | undefined {
  const num = (s: string | null) => (s !== null && /^\s*\d+\s*$/.test(s) ? Number(s) : undefined);
  let limit = num(read("/sys/fs/cgroup/memory.max"));
  let used = num(read("/sys/fs/cgroup/memory.current"));
  let stat = read("/sys/fs/cgroup/memory.stat");
  if (limit === undefined || used === undefined) {
    limit = num(read("/sys/fs/cgroup/memory/memory.limit_in_bytes"));
    used = num(read("/sys/fs/cgroup/memory/memory.usage_in_bytes"));
    stat = read("/sys/fs/cgroup/memory/memory.stat");
  }
  if (limit === undefined || used === undefined || limit >= 2 ** 60) return undefined;
  const cache = Number(/^(?:total_)?inactive_file (\d+)$/m.exec(stat ?? "")?.[1] ?? 0);
  return Math.max(0, limit - Math.max(0, used - cache));
}

/** Threads the free memory allows one check (1.2 GB a worker, free memory split across the slots still starting or free); undefined when there is no memory limit. */
export function memoryThreads(slots: number, read: Read = readFile): number | undefined {
  const free = cgroupFreeMemory(read);
  return free === undefined ? undefined : Math.max(1, Math.floor(free / Math.max(1, slots) / BYTES_PER_WORKER));
}

/** CPUs kept free of checks on the shared company runner (BOS-3871): a quarter of the CPUs, at least 2, and always at least 1 left for lanes. */
export function reservedCpus(total: number): number {
  return Math.max(0, Math.min(Math.max(2, Math.ceil(total / 4)), total - 1));
}

/** The CPUs of lane `index` (0 = the top of the list), `threads` wide; lanes past what fits share from the top again. */
export function laneCpus(allowed: number[], index: number, threads: number): number[] {
  const t = Math.max(1, Math.min(threads, allowed.length));
  const fit = Math.max(1, Math.floor(allowed.length / t));
  const k = index % fit;
  return allowed.slice(allowed.length - (k + 1) * t, allowed.length - k * t);
}

/** Starts `launch` under taskset, so it and everything it starts keep to `list`. */
export function withCpuLane(launch: { bin: string; args: string[] }, list: string): { bin: string; args: string[] } {
  return { bin: "taskset", args: ["-c", list, launch.bin, ...launch.args] };
}

export type Lane = { index: number; cpus: string; threads: number; release: () => void };

export class CpuLanes {
  private busy = new Map<number, number>();

  constructor(
    private readonly opts: { slots: number; allowed: number[]; quota?: number; log?: (m: string) => void; memory?: (remainingSlots: number) => number | undefined },
  ) {}

  /** How many CPUs this machine lets the checks use in all (the allowed CPUs, or the quota when that is lower). */
  get usable(): number {
    const q = this.opts.quota;
    return Math.max(1, Math.floor(Math.min(this.opts.allowed.length, q === undefined ? Infinity : q)));
  }

  /** Takes the first lane nobody holds (the least used one when all are held). `want` is the owner's threads-per-check setting. */
  acquire(label: string, want?: number): Lane {
    const slots = Math.max(1, this.opts.slots);
    let active = 0;
    for (const n of this.busy.values()) active += n;
    const remainingSlots = Math.max(1, slots - active);
    const explicit = want && want >= 1 ? Math.floor(want) : undefined;
    const cpuDefault = defaultThreads(this.usable, slots);
    // BOS-4114: separate the taskset CPU lane width from the memory-capped worker count. Each slot keeps its full
    // CPU lane (at least 2 CPUs when allowed CPUs permit, unless an explicit `want` is given) so lanes stay disjoint
    // and Chromium/Node/Vite are not pinned onto 1 logical CPU when free memory or slot count caps vitest to 1 worker.
    const laneWidth = explicit
      ? Math.max(1, Math.min(explicit, this.opts.allowed.length))
      : Math.min(Math.max(2, cpuDefault), this.opts.allowed.length);
    // BOS-1027 / BOS-4114: with no threads-per-check set, free memory (1.2 GB a worker, split only across the slots
    // starting or still free, not the ones already running inside memory.current) caps BOSSMAN_CHECK_THREADS.
    const byMemory = explicit ? undefined : this.opts.memory?.(remainingSlots);
    const threads = explicit ? laneWidth : Math.max(1, Math.min(cpuDefault, byMemory ?? Infinity, this.opts.allowed.length));
    let index = 0;
    let least = Infinity;
    for (let i = 0; i < slots; i++) {
      const n = this.busy.get(i) ?? 0;
      if (n < least) {
        least = n;
        index = i;
      }
    }
    this.busy.set(index, (this.busy.get(index) ?? 0) + 1);
    const assigned = laneCpus(this.opts.allowed, index, laneWidth);
    const cpus = cpuList(assigned);
    const why = byMemory !== undefined && byMemory < cpuDefault ? " (memory cap)" : "";
    const detail = assigned.length === threads ? `${threads} threads` : `${assigned.length} CPUs, ${threads} worker thread${threads === 1 ? "" : "s"}${why}`;
    this.opts.log?.(`cpu lane ${index}: ${label} runs on CPUs ${cpus} (${detail})`);
    let released = false;
    return {
      index,
      cpus,
      threads,
      release: () => {
        if (released) return;
        released = true;
        this.busy.set(index, Math.max(0, (this.busy.get(index) ?? 1) - 1));
      },
    };
  }

  /**
   * The lanes for this machine, or null when they cannot work here (taskset missing or refused) or are switched off with
   * BOSSMAN_CHECK_CPU_LANES=off. Says which on `log`, so a worker's log shows the limit is on.
   */
  static create(opts: { slots: number; env?: NodeJS.ProcessEnv; log?: (m: string) => void; read?: Read; probe?: (list: string) => boolean; optIn?: boolean }): CpuLanes | null {
    const env = opts.env ?? process.env;
    const log = opts.log ?? (() => {});
    const setting = (env.BOSSMAN_CHECK_CPU_LANES ?? "").trim().toLowerCase();
    // BOS-3871: the company runner shares its CPUs with agents and the Boss Man server, so there lanes are opt-in: only
    // BOSSMAN_CHECK_CPU_LANES=on turns them on. A check worker (nothing else on it) keeps them on unless set to off.
    if (opts.optIn && setting !== "on") {
      log("cpu lanes: off (opt-in on this runner; set BOSSMAN_CHECK_CPU_LANES=on to give each queued check its own CPUs)");
      return null;
    }
    if (setting === "off") {
      log("cpu lanes: off (BOSSMAN_CHECK_CPU_LANES=off); checks may use every CPU this container has");
      return null;
    }
    const everyCpu = allowedCpus(opts.read);
    // BOS-3871: on the shared company runner, agents and the Boss Man server need CPUs checks never use: the lowest ones stay out of every lane.
    const reserve = opts.optIn ? reservedCpus(everyCpu.length) : 0;
    const allowed = everyCpu.slice(reserve);
    const probe =
      opts.probe ??
      ((list: string) => {
        try {
          execFileSync("taskset", ["-c", list, "true"], { stdio: "ignore", timeout: 5000 });
          return true;
        } catch {
          return false;
        }
      });
    if (!probe(cpuList(allowed.slice(-1)))) {
      log("cpu lanes: not available (taskset is missing or refused here); checks are limited only by the container's own CPU setting");
      return null;
    }
    const slots = Math.max(1, opts.slots);
    const lanes = new CpuLanes({ slots: opts.slots, allowed, quota: quotaCpus(opts.read), log, memory: (remaining) => memoryThreads(remaining, opts.read) });
    const t = Math.min(defaultThreads(lanes.usable, opts.slots), memoryThreads(slots, opts.read) ?? Infinity);
    log(
      `cpu lanes: on. ${slots} check(s) at once, ${Math.max(1, t)} threads each by default, from the top of CPUs ${cpuList(allowed)}` +
        (reserve ? `; CPUs ${cpuList(everyCpu.slice(0, reserve))} are kept free of checks for agents and the server` : ""),
    );
    return lanes;
  }
}
