import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The check machines' filesystem reports almost no allocated blocks for a file just written (delayed allocation or
// compression), so what `blocks` says there is not the file's size. These tests are about which names are counted, not
// about the host's block accounting: lstat reports blocks as the size rounded up to 4 KB, as a plain filesystem does.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (p: Parameters<typeof real.lstat>[0], o?: { bigint: true }) => {
    const st = await real.lstat(p, o as never);
    const size = BigInt(st.size);
    return Object.create(st, { blocks: { value: ((size + 4095n) / 4096n) * 8n } });
  }) as typeof real.lstat;
  return { ...real, lstat };
});

const { diskUsage, Workspaces } = await import("../src/workspace.js");

// BOS-4189: a file shared through hard links (pnpm's store) is disk used once, not once per name.
const ids = { a: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", b: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", c: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" };
const SHARED = 256 * 1024;
const noise = (n: number) => randomBytes(n);
const roots: string[] = [];
const fresh = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bm-du-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Two folders that hold the same 256 KB file under different names, plus a file of their own each. */
function twoCopies(root: string) {
  const store = path.join(root, "store");
  mkdirSync(store);
  writeFileSync(path.join(store, "pkg.bin"), noise(SHARED));
  const dirs = ["one", "two"].map((n) => {
    const d = path.join(root, n);
    mkdirSync(path.join(d, "node_modules"), { recursive: true });
    linkSync(path.join(store, "pkg.bin"), path.join(d, "node_modules", `pkg-${n}.bin`));
    writeFileSync(path.join(d, "own.bin"), noise(64 * 1024));
    return d;
  });
  return { store, one: dirs[0]!, two: dirs[1]! };
}

describe("diskUsage counts a hard-linked file once (BOS-4189)", () => {
  it("counts a file linked twice inside one folder once", async () => {
    const root = fresh();
    const bytes = noise(SHARED);
    writeFileSync(path.join(root, "a.bin"), bytes);
    linkSync(path.join(root, "a.bin"), path.join(root, "b.bin"));
    const alone = fresh();
    writeFileSync(path.join(alone, "a.bin"), bytes);
    // One name or two, the same blocks: the folder with the extra link must not read a second 256 KB bigger.
    expect(await diskUsage(root)).toBe(await diskUsage(alone));
  });

  it("with one shared set, two copies add up to the real use, and the first copy carries the shared file", async () => {
    const root = fresh();
    const { one, two } = twoCopies(root);
    const separate = (await diskUsage(one)) + (await diskUsage(two));
    const seen = new Set<string>();
    const first = await diskUsage(one, seen);
    const second = await diskUsage(two, seen);
    expect(first).toBe(await diskUsage(one));
    // The second copy no longer holds the shared file: it is smaller by about the file's size.
    expect(first - second).toBeGreaterThanOrEqual(SHARED);
    expect(separate - (first + second)).toBeGreaterThanOrEqual(SHARED);
    // Counting the store and both copies together reads the file once.
    const all = await diskUsage(root);
    expect(all).toBeLessThan(separate + (await diskUsage(path.join(root, "store"))));
  });

  it("without a shared set each call counts on its own, as before", async () => {
    const root = fresh();
    const { one, two } = twoCopies(root);
    expect(await diskUsage(one)).toBe(await diskUsage(two));
  });

  it("counts files with one link, directories and symlinks as before", async () => {
    const root = fresh();
    writeFileSync(path.join(root, "x.bin"), noise(64 * 1024));
    writeFileSync(path.join(root, "y.bin"), noise(64 * 1024));
    mkdirSync(path.join(root, "sub"));
    symlinkSync(path.join(root, "x.bin"), path.join(root, "sub", "link"));
    const total = await diskUsage(root);
    // Two separate 64 KB files, never merged into one.
    expect(total).toBeGreaterThanOrEqual(128 * 1024);
  });

  it("a path that does not exist counts 0", async () => {
    expect(await diskUsage(path.join(fresh(), "missing"))).toBe(0);
  });
});

describe("the disk report counts a shared file once (BOS-4189)", () => {
  it("usedBytes reads the shared file once and each scratch folder shows only its own bytes", async () => {
    const root = fresh();
    const ws = new Workspaces(root);
    const a = ws.scratchDir(ids.a);
    const b = ws.scratchDir(ids.b);
    const c = ws.scratchDir(ids.c);
    for (const d of [a, b, c]) mkdirSync(d, { recursive: true });
    // The same 256 KB file under three names, one in each ticket's scratch.
    writeFileSync(path.join(a, "pkg.bin"), noise(SHARED));
    linkSync(path.join(a, "pkg.bin"), path.join(b, "pkg.bin"));
    linkSync(path.join(a, "pkg.bin"), path.join(c, "pkg.bin"));

    const report = await ws.housekeeping();
    const sum = report.scratch!.reduce((n, s) => n + s.bytes, 0);
    expect(report.usedBytes).toBe(sum);
    // Counting every name would read the file three times; once is all the disk holds.
    // The two copies that only link it hold just their folder; the one that carries it holds the folder and the file.
    const sorted = report.scratch!.map((s) => s.bytes).sort((x, y) => x - y);
    const [smallest, middle, largest] = sorted as [number, number, number];
    expect(middle).toBe(smallest);
    expect(largest - smallest).toBeGreaterThanOrEqual(SHARED);
    expect(sum).toBe(largest + 2 * smallest);
  });
});
