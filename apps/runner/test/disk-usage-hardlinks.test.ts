// BOS-3938: pnpm hard-links each installed package file from the shared store into every ticket's checkout. The runner's
// size walk added up every name of such a file, so one file used by 170 checkouts was counted 170 times (the 152 GB
// "workspaces use" figure, about 1 GB per ticket). These tests use made-up files and folders only.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RELEASED_SCRATCH_KEEP_MS, SCRATCH_KEEP_MS } from "@boss-man/shared";
import { diskUsage, Workspaces } from "../src/workspace.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

const BIG = 256 * 1024; // well above one block, so a miscount cannot hide in the directory entries
// Random bytes, not one repeated byte: on a compressing disk (ZFS, as on the check machines) a repeated byte takes almost
// no blocks, and the walk counts blocks, so a 256 KB file of 1s was counted as 1.5 KB there.
const noise = (n: number) => randomBytes(n);
const made: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  made.push(d);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("diskUsage counts a hard-linked file once (BOS-3938)", () => {
  /** A store file hard-linked into three ticket folders, as pnpm does. */
  function layout() {
    const root = tmp("bm-usage-");
    const store = path.join(root, "store");
    mkdirSync(store);
    writeFileSync(path.join(store, "pkg-file"), noise(BIG));
    const ticketDirs = ["a", "b", "c"].map((n) => {
      const dir = path.join(root, "tickets", n);
      mkdirSync(path.join(dir, "node_modules"), { recursive: true });
      linkSync(path.join(store, "pkg-file"), path.join(dir, "node_modules", "pkg-file"));
      writeFileSync(path.join(dir, "own.txt"), noise(8 * 1024));
      return dir;
    });
    return { root, store, ticketDirs };
  }

  it("a whole folder counts a shared file once, like du", async () => {
    const { root } = layout();
    const whole = await diskUsage(root);
    // The old walk counted the 256 KB file four times (store plus three tickets): over 1 MB for what is one file.
    expect(whole).toBeGreaterThan(BIG);
    expect(whole).toBeLessThan(2 * BIG);
  });

  it("a figure shared across calls counts a file once across two folders", async () => {
    const { store, ticketDirs } = layout();
    const seen = new Set<string>();
    const a = await diskUsage(store, { seen });
    const b = await diskUsage(ticketDirs[0]!, { seen });
    expect(a).toBeGreaterThanOrEqual(BIG);
    expect(b).toBeLessThan(BIG); // the package file was already counted with the store
  });

  it("a ticket's freed figure leaves out a file another folder still links to", async () => {
    const { ticketDirs } = layout();
    const freed = await diskUsage(ticketDirs[0]!, { freed: true });
    expect(freed).toBeLessThan(BIG); // its own 8 KB file and directory entries only
    expect(freed).toBeGreaterThanOrEqual(8 * 1024);
    // The plain walk of the same folder still shows the file once: what the folder holds, not what deleting it returns.
    expect(await diskUsage(ticketDirs[0]!)).toBeGreaterThanOrEqual(BIG);
  });

  it("a freed figure counts a file whose every name is inside the folder", async () => {
    const dir = tmp("bm-usage-inner-");
    writeFileSync(path.join(dir, "one"), noise(BIG));
    linkSync(path.join(dir, "one"), path.join(dir, "two"));
    const freed = await diskUsage(dir, { freed: true });
    expect(freed).toBeGreaterThanOrEqual(BIG);
    expect(freed).toBeLessThan(2 * BIG); // once, not twice
  });

  it("a folder with no hard links is counted as before", async () => {
    const dir = tmp("bm-usage-plain-");
    writeFileSync(path.join(dir, "x"), noise(BIG));
    writeFileSync(path.join(dir, "y"), noise(BIG));
    expect(await diskUsage(dir)).toBeGreaterThanOrEqual(2 * BIG);
    expect(await diskUsage(dir, { freed: true })).toBeGreaterThanOrEqual(2 * BIG);
  });
});

describe("housekeeping's report with a shared store (BOS-3938)", () => {
  const project = "11111111-1111-4111-8111-111111111111";
  const ids = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "cccccccc-cccc-4ccc-8ccc-cccccccccccc"];

  it("reports each ticket without the store's files, and the store once, so the total is not tickets times store", async () => {
    const remote = tmp("bm-usage-remote-");
    git(remote, "init", "-q", "-b", "main");
    writeFileSync(path.join(remote, "README.md"), "v1\n");
    git(remote, "add", ".");
    git(remote, "commit", "-q", "-m", "v1");

    const root = tmp("bm-usage-root-");
    const store = path.join(root, ".pnpm-store");
    mkdirSync(store);
    writeFileSync(path.join(store, "pkg-file"), noise(BIG));
    const ws = new Workspaces(root, process.env, undefined, undefined, { level: "unavailable", pnpmStore: store });
    for (const ticketId of ids) {
      const copy = await ws.ensure({ projectId: project, ticketId, repoUrl: remote, baseRef: "main" });
      mkdirSync(path.join(copy.path, "node_modules"), { recursive: true });
      linkSync(path.join(store, "pkg-file"), path.join(copy.path, "node_modules", "pkg-file"));
    }

    const report = await ws.housekeeping();
    expect(report.tickets).toHaveLength(3);
    for (const t of report.tickets) expect(t.bytes).toBeLessThan(BIG); // the package file is not a ticket's cost
    expect(report.storeBytes).toBeGreaterThanOrEqual(BIG);
    expect(report.storeBytes).toBeLessThan(2 * BIG);
    // Before the fix each ticket's figure held the package file, so the total held it four times (1 MB for one 256 KB file).
    const ticketsTotal = report.tickets.reduce((a, t) => a + t.bytes, 0);
    const reposTotal = report.repos.reduce((a, r) => a + r.bytes, 0);
    expect(report.usedBytes).toBe(ticketsTotal + reposTotal + report.storeBytes!);
    // The store is on the same disk as the copies here, so no warning rides on the report.
    expect(report.storeOnOtherDisk).toBeUndefined();
  });
});

describe("releasing a merged ticket's copy keeps its scratch (BOS-3938)", () => {
  const spec = (url: string) => ({ projectId: "11111111-1111-4111-8111-111111111111", ticketId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", repoUrl: url, baseRef: "main" });

  async function releasedWith(opts: { keepScratch: boolean }) {
    const remote = tmp("bm-keep-remote-");
    git(remote, "init", "-q", "-b", "main");
    writeFileSync(path.join(remote, "README.md"), "v1\n");
    git(remote, "add", ".");
    git(remote, "commit", "-q", "-m", "v1");
    const ws = new Workspaces(tmp("bm-keep-root-"));
    const s = spec(remote);
    const copy = await ws.ensure(s);
    writeFileSync(path.join(copy.path, "unsaved.txt"), "work in progress\n");
    mkdirSync(ws.scratchDir(s.ticketId), { recursive: true });
    writeFileSync(path.join(ws.scratchDir(s.ticketId), "proof.log"), "kept\n");
    const result = await ws.release(s, opts);
    return { ws, s, copy, result };
  }

  it("frees the copy, saves unsaved work, and a later wake makes the copy again with that work back", async () => {
    const { ws, s, copy, result } = await releasedWith({ keepScratch: true });
    expect(result.savedPatch).toBe(true);
    expect(existsSync(copy.path)).toBe(false);
    const again = await ws.ensure(s);
    expect(readFileSync(path.join(again.path, "unsaved.txt"), "utf8")).toBe("work in progress\n");
  });

  it("keeps the scratch past the 6 hours a finished ticket's is kept, and ends it after a week without a write", async () => {
    const { ws, s } = await releasedWith({ keepScratch: true });
    const scratch = ws.scratchDir(s.ticketId);
    await ws.housekeeping(Date.now() + RELEASED_SCRATCH_KEEP_MS + 1000);
    expect(existsSync(scratch)).toBe(true);
    const week = await ws.housekeeping(Date.now() + SCRATCH_KEEP_MS + 1000);
    expect(week.removed).toContain(s.ticketId);
    expect(existsSync(scratch)).toBe(false);
    expect(existsSync(path.join(ws.root, "scratch-keep", s.ticketId))).toBe(false);
  });

  it("without keepScratch the scratch goes 6 hours after the release, as before, and a later plain release drops an earlier keep", async () => {
    const { ws, s } = await releasedWith({ keepScratch: false });
    const scratch = ws.scratchDir(s.ticketId);
    const gone = await ws.housekeeping(Date.now() + RELEASED_SCRATCH_KEEP_MS + 1000);
    expect(gone.removed).toContain(s.ticketId);
    expect(existsSync(scratch)).toBe(false);

    await ws.ensure(s);
    mkdirSync(scratch, { recursive: true });
    await ws.release(s, { keepScratch: true });
    await ws.release(s); // the ticket is long done: a plain release lifts the keep
    const later = await ws.housekeeping(Date.now() + RELEASED_SCRATCH_KEEP_MS + 1000);
    expect(later.removed).toContain(s.ticketId);
  });
});

describe("two checkouts share installed packages via pnpm's store (BOS-3938)", () => {
  const tscBin = path.resolve(import.meta.dirname, "../../../node_modules/typescript/bin/tsc");

  it("second checkout adds well under the first one's size, and typecheck and tests pass in both", async () => {
    const stage = tmp("bm-pnpm-stage-");
    const pkgSrc = path.join(stage, "pkg-src");
    mkdirSync(pkgSrc, { recursive: true });
    writeFileSync(
      path.join(pkgSrc, "package.json"),
      JSON.stringify({ name: "shared-pkg", version: "1.0.0", type: "module", main: "index.js", types: "index.d.ts" }),
    );
    writeFileSync(path.join(pkgSrc, "index.js"), "export function double(n) { return n * 2; }\n");
    writeFileSync(path.join(pkgSrc, "index.d.ts"), "export declare function double(n: number): number;\n");
    // Large incompressible payload so the shared package dwarfs metadata and ZFS compression cannot hide a duplicate copy.
    const PAYLOAD = 512 * 1024;
    writeFileSync(path.join(pkgSrc, "payload.bin"), noise(PAYLOAD));
    execFileSync("pnpm", ["pack", "--pack-destination", stage], { cwd: pkgSrc, encoding: "utf8" });
    const tarball = path.join(stage, "shared-pkg-1.0.0.tgz");

    // Both checkouts and the shared store live under one workspace root on the same filesystem, as on a real runner.
    const workRoot = tmp("bm-pnpm-work-");
    const store = path.join(workRoot, ".pnpm-store");
    mkdirSync(store, { recursive: true });
    const pnpmEnv = { ...process.env, npm_config_store_dir: store, XDG_CACHE_HOME: path.join(stage, "cache") };

    const makeCheckout = (name: string) => {
      const dir = path.join(workRoot, "tickets", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name, private: true, type: "module", dependencies: { "shared-pkg": `file:${tarball}` } }),
      );
      writeFileSync(
        path.join(dir, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { noEmit: true, module: "NodeNext", moduleResolution: "NodeNext", strict: true, skipLibCheck: true }, include: ["check.ts"] }),
      );
      writeFileSync(path.join(dir, "check.ts"), 'import { double } from "shared-pkg";\nexport const answer: number = double(21);\n');
      writeFileSync(
        path.join(dir, "smoke.test.mjs"),
        'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { double } from "shared-pkg";\ntest("shared package works", () => { assert.equal(double(21), 42); });\n',
      );
      return dir;
    };

    const first = makeCheckout("ticket-a");
    execFileSync("pnpm", ["install", "--offline", "--prefer-offline", "--ignore-scripts"], { cwd: first, env: pnpmEnv, encoding: "utf8" });
    const afterFirst = await diskUsage(workRoot);
    expect(afterFirst).toBeGreaterThanOrEqual(PAYLOAD);

    const second = makeCheckout("ticket-b");
    execFileSync("pnpm", ["install", "--offline", "--prefer-offline", "--ignore-scripts"], { cwd: second, env: pnpmEnv, encoding: "utf8" });
    const afterSecond = await diskUsage(workRoot);

    // Hard-linked from the same store file: same device and inode, and at least three links (store + both checkouts).
    const binA = statSync(path.join(first, "node_modules", "shared-pkg", "payload.bin"));
    const binB = statSync(path.join(second, "node_modules", "shared-pkg", "payload.bin"));
    expect(binA.dev).toBe(binB.dev);
    expect(binA.ino).toBe(binB.ino);
    expect(binA.nlink).toBeGreaterThanOrEqual(3);

    // The second checkout adds only its own tiny files and pnpm's links, well under the first checkout's installed size.
    const addedBySecond = afterSecond - afterFirst;
    expect(addedBySecond).toBeLessThan(PAYLOAD / 2);
    expect(await diskUsage(first, { freed: true })).toBeLessThan(PAYLOAD / 2);
    expect(await diskUsage(second, { freed: true })).toBeLessThan(PAYLOAD / 2);

    // Typecheck and a test run both work in both checkouts against the shared package.
    for (const dir of [first, second]) {
      execFileSync(process.execPath, [tscBin, "--noEmit", "-p", path.join(dir, "tsconfig.json")], { cwd: dir, encoding: "utf8" });
      execFileSync(process.execPath, ["--test", path.join(dir, "smoke.test.mjs")], { cwd: dir, encoding: "utf8" });
    }
  }, 30_000);
});
