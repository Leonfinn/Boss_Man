// BOS-4051: a live ticket's scratch over the 5 GiB ceiling is reported, never deleted: its proofs live there.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RELEASED_SCRATCH_KEEP_MS, SCRATCH_KEEP_MS } from "@boss-man/shared";
import { Workspaces } from "../src/workspace.js";

const hooks = vi.hoisted(() => ({ onLstat: null as null | ((file: string) => void) }));

// An empty file named soak.bin reads as 6 GiB of used disk. A real large file, even a sparse one, would sit in the temp folder
// that test files share, where the image canary test's `grep -r` loads it whole. In its own file because clone-fence.test.ts
// re-runs workspace.test.ts with the source already loaded, where a module mock does not apply.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (p: Parameters<typeof real.lstat>[0], o?: { bigint: true }) => {
    hooks.onLstat?.(String(p));
    const st = await real.lstat(p, o as never);
    return String(p).endsWith("soak.bin") ? Object.create(st, { blocks: { value: (6n * 1024n ** 3n) / 512n } }) : st;
  }) as typeof real.lstat;
  return { ...real, lstat };
});

const projectId = "11111111-1111-4111-8111-111111111111";
const ticketId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const quietFor = (dir: string, ms: number) => {
  const then = new Date(Date.now() - ms - 60_000);
  utimesSync(dir, then, then);
};

/** What a run does as it starts (session-manager), done the first time the size walk reads the folder's proof. */
function startRunWhileMeasured(dir: string) {
  const run = { started: false };
  hooks.onLstat = (file) => {
    if (run.started || file !== path.join(dir, "proof.log")) return;
    run.started = true;
    const now = new Date();
    utimesSync(dir, now, now);
  };
  return run;
}

async function removalLog(work: () => Promise<unknown>) {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
  try {
    await work();
  } finally {
    spy.mockRestore();
    hooks.onLstat = null;
  }
  return lines.filter((l) => l.includes("removed kept scratch"));
}

describe("scratch over the size ceiling (BOS-4051)", () => {
  it("keeps a live ticket's 6 GiB scratch and reports its size, so the agent can be warned", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    const dir = ws.scratchDir(ticketId);
    mkdirSync(dir, { recursive: true });
    const big = path.join(dir, "soak.bin");
    writeFileSync(big, "");
    const report = await ws.housekeeping();
    expect(report.removed).toEqual([]);
    expect(existsSync(big)).toBe(true);
    expect(report.scratch).toEqual([{ ticketId, bytes: expect.any(Number) }]);
    expect(report.scratch![0]!.bytes).toBeGreaterThanOrEqual(6 * 1024 ** 3);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("a run that starts while the sweep measures a folder (BOS-4051)", () => {
  it("keeps the folder the hourly sweep was about to remove, and logs no removal", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    const dir = ws.scratchDir(ticketId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "proof.log"), "x");
    mkdirSync(ws.ticketDir(ticketId), { recursive: true });
    quietFor(dir, SCRATCH_KEEP_MS);
    const run = startRunWhileMeasured(dir);
    let report: Awaited<ReturnType<Workspaces["housekeeping"]>> | undefined;
    const logged = await removalLog(async () => void (report = await ws.housekeeping()));
    expect(run.started).toBe(true);
    expect(existsSync(path.join(dir, "proof.log"))).toBe(true);
    expect(report!.removed).not.toContain(ticketId);
    expect(report!.scratch).toEqual([{ ticketId, bytes: expect.any(Number) }]);
    expect(logged).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps the folder a release was about to remove", async () => {
    const remote = mkdtempSync(path.join(tmpdir(), "bm-remote-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: remote, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(remote, "README.md"), "v1\n");
    git("add", ".");
    git("commit", "-q", "-m", "v1");
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    const spec = { projectId, ticketId, repoUrl: remote, baseRef: "main" };
    await ws.ensure(spec);
    const dir = ws.scratchDir(ticketId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "proof.log"), "x");
    quietFor(dir, RELEASED_SCRATCH_KEEP_MS);
    const run = startRunWhileMeasured(dir);
    const logged = await removalLog(() => ws.release(spec));
    expect(run.started).toBe(true);
    expect(existsSync(path.join(dir, "proof.log"))).toBe(true);
    expect(logged).toEqual([]);
    rmSync(root, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
  });
});
