// BOS-3938: pnpm hard-links each installed package file from the shared store into every ticket's checkout. The runner's
// size walk added up every name of such a file, so one file used by 170 checkouts was counted 170 times (the 152 GB
// "workspaces use" figure, about 1 GB per ticket). These tests use made-up files and folders only.
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RELEASED_SCRATCH_KEEP_MS, SCRATCH_KEEP_MS } from "@boss-man/shared";
import { diskUsage, Workspaces } from "../src/workspace.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

// Many small distinct files instead of one large blob: on ZFS (as on the check machines), a freshly written file reports
// st.blocks = 1 (512 B) until the next TXG flush even for incompressible random bytes, whereas 64+ small files (<= 112 B,
// inline under ZFS embedded_data) always dwarf directory metadata at both 512 B/file (ZFS) and 4 KB/file (ext4).
const SHARED_FILES = 64;
const allocBytes = (p: string) => {
  const st = lstatSync(p);
  return typeof st.blocks === "number" ? st.blocks * 512 : st.size;
};
const sumAlloc = (paths: string[]) => paths.reduce((a, p) => a + allocBytes(p), 0);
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
  /** Shared store files hard-linked into three ticket folders, as pnpm does. */
  function layout() {
    const root = tmp("bm-usage-");
    const store = path.join(root, "store");
    mkdirSync(store);
    const storeFiles = Array.from({ length: SHARED_FILES }, (_, i) => {
      const f = path.join(store, `pkg-${i}`);
      writeFileSync(f, `pkg-${i}\n`);
      return f;
    });
    const ticketDirs = ["a", "b", "c"].map((n) => {
      const dir = path.join(root, "tickets", n);
      mkdirSync(path.join(dir, "node_modules"), { recursive: true });
      for (const [i, src] of storeFiles.entries()) linkSync(src, path.join(dir, "node_modules", `pkg-${i}`));
      writeFileSync(path.join(dir, "own.txt"), `own-${n}\n`);
      return dir;
    });
    return { root, store, storeFiles, ticketDirs };
  }

  it("a whole folder counts a shared file once, like du", async () => {
    const { root, storeFiles } = layout();
    const sharedBefore = sumAlloc(storeFiles);
    const whole = await diskUsage(root);
    const sharedAfter = sumAlloc(storeFiles);
    // The old walk counted the shared files four times (store plus three tickets): over 4x for what is one set.
    expect(sharedBefore).toBeGreaterThan(0);
    expect(whole).toBeGreaterThan(sharedBefore);
    expect(whole).toBeLessThan(2 * sharedAfter);
  });

  it("a figure shared across calls counts a file once across two folders", async () => {
    const { store, storeFiles, ticketDirs } = layout();
    const seen = new Set<string>();
    const sharedBefore = sumAlloc(storeFiles);
    const a = await diskUsage(store, { seen });
    const b = await diskUsage(ticketDirs[0]!, { seen });
    const sharedAfter = sumAlloc(storeFiles);
    expect(a).toBeGreaterThanOrEqual(sharedBefore);
    expect(b).toBeLessThan(sharedAfter); // the package files were already counted with the store
  });

  it("a ticket's freed figure leaves out a file another folder still links to", async () => {
    const { storeFiles, ticketDirs } = layout();
    const ownBefore = allocBytes(path.join(ticketDirs[0]!, "own.txt"));
    const sharedBefore = sumAlloc(storeFiles);
    const freed = await diskUsage(ticketDirs[0]!, { freed: true });
    const plain = await diskUsage(ticketDirs[0]!);
    const sharedAfter = sumAlloc(storeFiles);
    expect(freed).toBeGreaterThanOrEqual(ownBefore);
    expect(freed).toBeLessThan(sharedAfter); // its own file and directory entries only
    // The plain walk of the same folder still shows the shared files once: what the folder holds, not what deleting it returns.
    expect(plain).toBeGreaterThanOrEqual(sharedBefore);
    expect(freed).toBeLessThan(plain / 2);
  });

  it("a freed figure counts a file whose every name is inside the folder", async () => {
    const dir = tmp("bm-usage-inner-");
    const files = Array.from({ length: SHARED_FILES }, (_, i) => {
      const one = path.join(dir, `one-${i}`);
      writeFileSync(one, `inner-${i}\n`);
      linkSync(one, path.join(dir, `two-${i}`));
      return one;
    });
    const before = sumAlloc(files);
    const freed = await diskUsage(dir, { freed: true });
    const after = sumAlloc(files);
    expect(freed).toBeGreaterThanOrEqual(before);
    expect(freed).toBeLessThan(2 * after); // once, not twice
  });

  it("a folder with no hard links is counted as before", async () => {
    const dir = tmp("bm-usage-plain-");
    const files: string[] = [];
    for (let i = 0; i < SHARED_FILES; i++) {
      for (const prefix of ["x", "y"]) {
        const f = path.join(dir, `${prefix}-${i}`);
        writeFileSync(f, `${prefix}-${i}\n`);
        files.push(f);
      }
    }
    const before = sumAlloc(files);
    const plain = await diskUsage(dir);
    const freed = await diskUsage(dir, { freed: true });
    const after = sumAlloc(files);
    expect(plain).toBeGreaterThanOrEqual(before);
    expect(freed).toBeGreaterThanOrEqual(before);
    expect(plain).toBeLessThan(2 * after);
    expect(freed).toBeLessThan(2 * after);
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
    const storeFiles = Array.from({ length: 128 }, (_, i) => {
      const f = path.join(store, `pkg-${i}`);
      writeFileSync(f, `store-${i}\n`);
      return f;
    });
    const ws = new Workspaces(root, process.env, undefined, undefined, { level: "unavailable", pnpmStore: store });
    for (const ticketId of ids) {
      const copy = await ws.ensure({ projectId: project, ticketId, repoUrl: remote, baseRef: "main" });
      mkdirSync(path.join(copy.path, "node_modules"), { recursive: true });
      for (const [i, src] of storeFiles.entries()) linkSync(src, path.join(copy.path, "node_modules", `pkg-${i}`));
    }

    const storeBefore = sumAlloc(storeFiles);
    const report = await ws.housekeeping();
    const storeAfter = sumAlloc(storeFiles);
    expect(report.tickets).toHaveLength(3);
    expect(report.storeBytes).toBeGreaterThanOrEqual(storeBefore);
    expect(report.storeBytes).toBeLessThan(2 * storeAfter);
    // Before the fix each ticket's figure held every linked package file, so each ticket exceeded the store alone.
    for (const t of report.tickets) expect(t.bytes).toBeLessThan(report.storeBytes!);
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
    mkdirSync(path.join(pkgSrc, "data"), { recursive: true });
    writeFileSync(
      path.join(pkgSrc, "package.json"),
      JSON.stringify({ name: "shared-pkg", version: "1.0.0", type: "module", main: "index.js", types: "index.d.ts" }),
    );
    writeFileSync(path.join(pkgSrc, "index.js"), "export function double(n) { return n * 2; }\n");
    writeFileSync(path.join(pkgSrc, "index.d.ts"), "export declare function double(n: number): number;\n");
    // 200 distinct small files so pnpm stores 200 separate entries that outweigh checkout metadata even on ZFS pre-flush.
    for (let i = 0; i < 200; i++) writeFileSync(path.join(pkgSrc, "data", `f${i}.txt`), `shared-pkg-${i}\n`);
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
    const second = makeCheckout("ticket-b");
    execFileSync("pnpm", ["install", "--offline", "--prefer-offline", "--ignore-scripts"], { cwd: second, env: pnpmEnv, encoding: "utf8" });

    // Hard-linked from the same store file: same device and inode, and at least three links (store + both checkouts).
    const binA = statSync(path.join(first, "node_modules", "shared-pkg", "data", "f0.txt"));
    const binB = statSync(path.join(second, "node_modules", "shared-pkg", "data", "f0.txt"));
    expect(binA.dev).toBe(binB.dev);
    expect(binA.ino).toBe(binB.ino);
    expect(binA.nlink).toBeGreaterThanOrEqual(3);

    // Measure unique/freed figures before full figures so even a mid-test ZFS TXG flush only widens the margin.
    const freedFirst = await diskUsage(first, { freed: true });
    const freedSecond = await diskUsage(second, { freed: true });
    const seen = new Set<string>();
    const firstWithShared = await diskUsage(first, { seen });
    const addedBySecond = await diskUsage(second, { seen });
    const secondWithShared = await diskUsage(second);
    expect(firstWithShared).toBeGreaterThan(0);
    expect(addedBySecond).toBeLessThan(secondWithShared / 2);
    expect(freedFirst).toBeLessThan(firstWithShared / 2);
    expect(freedSecond).toBeLessThan(secondWithShared / 2);

    // Typecheck and a test run both work in both checkouts against the shared package.
    for (const dir of [first, second]) {
      execFileSync(process.execPath, [tscBin, "--noEmit", "-p", path.join(dir, "tsconfig.json")], { cwd: dir, encoding: "utf8" });
      execFileSync(process.execPath, ["--test", path.join(dir, "smoke.test.mjs")], { cwd: dir, encoding: "utf8" });
    }
  }, 30_000);
});
