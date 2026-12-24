import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { foldersOnThisDisk } from "@boss-man/shared";
import { FOLDER_REFRESH_MS, allocated, folderMeter, folderPaths, inDockerVolume, measureFolder, nestedFolders } from "../src/disk-folders.js";
import { diskUsage } from "../src/workspace.js";

// BOS-3603: which folder sits inside which, from paths alone (made-up folders; `real` stands in for realpath).
describe("nestedFolders (BOS-3603)", () => {
  const same = (d: string) => d;
  it("finds OpenCode's history inside the working data when the agents' home is set there", () => {
    const paths = folderPaths({ HOME: "/home/node/runner-data/agents/example" }, "/home/node/workspaces", "/home/node/runner-data");
    expect([...nestedFolders(paths, same)]).toEqual([
      ["claude", "runnerData"],
      ["opencode", "runnerData"],
    ]);
  });
  it("says nothing for the usual layout, where the folders are side by side", () => {
    expect(nestedFolders(folderPaths({ HOME: "/home/node" }, "/home/node/workspaces", "/home/node/runner-data"), same).size).toBe(0);
  });
  it("is not fooled by a sibling that only shares a prefix, and picks the nearest holder", () => {
    const paths = [
      { key: "workspaces" as const, dir: "/data" },
      { key: "runnerData" as const, dir: "/data/runner" },
      { key: "claude" as const, dir: "/data/runnerx/.claude" },
      { key: "opencode" as const, dir: "/data/runner/home/opencode" },
    ];
    expect([...nestedFolders(paths, same)]).toEqual([
      ["runnerData", "workspaces"],
      ["claude", "workspaces"],
      ["opencode", "runnerData"],
    ]);
  });
  it("two entries on one path: the earlier holds the later, never both inside each other", () => {
    const m = nestedFolders([{ key: "runnerData", dir: "/same" }, { key: "opencode", dir: "/same/" }], same);
    expect([...m]).toEqual([["opencode", "runnerData"]]);
  });
  it("the meter reports insideKey on the nested folder only", async () => {
    const paths = folderPaths({ HOME: "/home/node/runner-data/agents/example" }, "/home/node/workspaces", "/home/node/runner-data");
    const got = await folderMeter({ paths, usage: async () => 1, mountinfo: () => "", realpath: same }).read();
    expect(got.map((f) => [f.key, f.insideKey])).toEqual([
      ["workspaces", undefined],
      ["runnerData", undefined],
      ["claude", "runnerData"],
      ["opencode", "runnerData"],
    ]);
    expect("insideKey" in got[0]!).toBe(false);
  });
});

// BOS-3455. Made-up mount lines in the layout of /proc/self/mountinfo: id parent major:minor root mount-point options - fstype source options.
const MOUNTS = [
  "10 1 8:1 / / rw - overlay overlay rw",
  "20 10 8:1 /srv/example/data/co/workspaces /home/node/workspaces rw - ext4 /dev/sda rw",
  "21 10 8:1 /var/lib/docker/volumes/example-claude/_data /home/node/.claude rw - ext4 /dev/sda rw",
  "22 10 8:1 /elsewhere/docker-root/volumes/example-data/_data /home/node/runner-data rw - ext4 /dev/sda rw",
].join("\n");

describe("inDockerVolume (BOS-3455)", () => {
  it("is true for a Docker volume, wherever the host keeps Docker's data", () => {
    expect(inDockerVolume("/home/node/.claude", MOUNTS)).toBe(true);
    expect(inDockerVolume("/home/node/runner-data", MOUNTS)).toBe(true);
  });
  it("is false for a plain host folder and for a folder with no mount of its own", () => {
    expect(inDockerVolume("/home/node/workspaces", MOUNTS)).toBe(false);
    expect(inDockerVolume("/home/node/.local/share/opencode", MOUNTS)).toBe(false);
  });
  it("uses the mount that holds a folder inside it, not the one above", () => {
    expect(inDockerVolume("/home/node/.claude/projects", MOUNTS)).toBe(true);
    expect(inDockerVolume("/home/node/workspacesx", MOUNTS)).toBe(false); // a sibling that only shares a prefix
  });
  it("is false when there is nothing to read", () => {
    expect(inDockerVolume("/home/node/.claude", "")).toBe(false);
  });
});

describe("folderPaths", () => {
  it("names the four folders from the runner's own settings", () => {
    const p = folderPaths({ HOME: "/home/example" }, "/ws", "/data");
    expect(p).toEqual([
      { key: "workspaces", dir: "/ws" },
      { key: "runnerData", dir: "/data" },
      { key: "claude", dir: "/home/example/.claude" },
      { key: "opencode", dir: "/home/example/.local/share/opencode" },
    ]);
    expect(folderPaths({ HOME: "/home/example", XDG_DATA_HOME: "/xdg" }, "/ws", "/data")[3]!.dir).toBe("/xdg/opencode");
  });
});

describe("measureFolder (BOS-3475)", () => {
  const made = () => mkdtempSync(path.join(tmpdir(), "bm-disk-folders-"));
  // Logical file size for ordering and exact-byte assertions: on ZFS, delayed allocation leaves st.blocks at 1 (512 B)
  // for newly written files until the next TXG sync (~5 s), regardless of file content, while st.size, st.ino and st.nlink
  // are updated synchronously on every POSIX filesystem.
  const logical = (st: { size: number; isDirectory(): boolean }) => (st.isDirectory() ? 0 : st.size);
  const put = (file: string, bytes: number) => {
    mkdirSync(path.dirname(file), { recursive: true });
    // Random bytes, not a repeated one: a compressing filesystem (ZFS, btrfs) stores a file of one repeated byte in a few KB.
    writeFileSync(file, randomBytes(bytes));
  };

  it("names the biggest parts of a folder, and uses allocated blocks by default", async () => {
    const dir = made();
    put(path.join(dir, "opencode.db"), 300_000);
    put(path.join(dir, "snapshot", "p1", "pack"), 200_000);
    put(path.join(dir, "log", "a.log"), 20_000);
    const m = await measureFolder("opencode", dir, undefined, logical);
    expect(m.bytes).toBe(520_000);
    expect(m.inside).toEqual([
      { name: "opencode.db", bytes: 300_000 },
      { name: "snapshot", bytes: 200_000 },
      { name: "log", bytes: 20_000 },
    ]);
    // Default walk (allocated blocks): monotonic against diskUsage even if ZFS flushes a TXG between walks.
    const real = await measureFolder("opencode", dir);
    expect(real.bytes).toBeGreaterThan(0);
    expect(real.bytes).toBeLessThanOrEqual(await diskUsage(dir));
    expect(real.inside.map((p) => p.name).sort()).toEqual(["log", "opencode.db", "snapshot"]);
    expect(allocated({ blocks: 8, size: 100, isDirectory: () => false })).toBe(4096);
    expect(allocated({ blocks: 0, size: 1_000_000, isDirectory: () => false })).toBe(0);
    expect(allocated({ size: 123, isDirectory: () => false })).toBe(123);
    rmSync(dir, { recursive: true });
  });

  it("counts a hard-linked file once, however many checkouts link it (the pnpm store and every node_modules)", async () => {
    const dir = made();
    const storeFile = path.join(dir, ".pnpm-store", "files", "aa");
    put(storeFile, 1_000_000);
    for (const t of ["t1", "t2", "t3"]) {
      mkdirSync(path.join(dir, t, "node_modules"), { recursive: true });
      linkSync(storeFile, path.join(dir, t, "node_modules", "pkg.js"));
    }
    put(path.join(dir, "t1", "own.txt"), 20_000);
    const m = await measureFolder("workspaces", dir, undefined, logical);
    expect(m.bytes).toBe(1_020_000);
    // The parts still add up to the folder, with the file named once, under whichever part the walk met first.
    expect(m.inside.reduce((a, p) => a + p.bytes, 0)).toBe(m.bytes);
    // Default walk (allocated blocks): far below counting all 4 links. Not compared for equality with a second walk: with delayed
    // allocation (ZFS) two walks of allocated blocks can differ.
    const real = await measureFolder("workspaces", dir);
    expect(real.bytes).toBeGreaterThan(0);
    expect(real.bytes).toBeLessThan(2 * 1_000_000);
    rmSync(dir, { recursive: true });
  });

  it("splits the agents' homes into OpenCode, Claude, download caches and the rest, without changing the total", async () => {
    const dir = made();
    put(path.join(dir, "agents", "a1", ".local", "share", "opencode", "opencode.db"), 400_000);
    put(path.join(dir, "agents", "a1", ".local", "share", "other-tool", "f"), 7_000);
    put(path.join(dir, "agents", "a1", ".claude", "x"), 50_000);
    put(path.join(dir, "agents", "a1", ".npm", "_cacache", "c"), 60_000);
    put(path.join(dir, "agents", "a2", ".cache", "pnpm", "p"), 40_000);
    put(path.join(dir, "agents", "a2", ".local", "share", "opencode", "opencode.db"), 100_000);
    put(path.join(dir, "agents", "a3", "notes"), 30_000);
    put(path.join(dir, "opencode-prune", "backups", "k.db"), 250_000);
    // A link to elsewhere is counted as a link, never walked through (an agent's home is the agent's own).
    symlinkSync(path.join(dir, "opencode-prune"), path.join(dir, "agents", "a3", ".cache"));
    const m = await measureFolder("runnerData", dir, undefined, logical);
    const by = Object.fromEntries(m.inside.map((p) => [p.name, p.bytes]));
    expect(by["OpenCode history in agent homes"]).toBe(500_000);
    expect(by["Claude run history in agent homes"]).toBe(50_000);
    expect(by["download caches in agent homes"]).toBe(100_000 + lstatSync(path.join(dir, "agents", "a3", ".cache")).size);
    expect(by["the rest of the agent homes"]).toBe(37_000);
    expect(by["opencode-prune"]).toBe(250_000);
    expect(m.inside.some((p) => p.name === "agents")).toBe(false);
    expect(m.inside.reduce((a, p) => a + p.bytes, 0)).toBe(m.bytes);
    const real = await measureFolder("runnerData", dir);
    expect(real.bytes).toBeGreaterThan(0);
    rmSync(dir, { recursive: true });
  });

  it("counts a file hard-linked into two parts of a home once", async () => {
    const dir = made();
    const db = path.join(dir, "agents", "a1", ".local", "share", "opencode", "opencode.db");
    put(db, 200_000);
    mkdirSync(path.join(dir, "agents", "a1", ".cache"), { recursive: true });
    linkSync(db, path.join(dir, "agents", "a1", ".cache", "same.db"));
    const m = await measureFolder("runnerData", dir, undefined, logical);
    expect(m.bytes).toBe(200_000);
    expect(m.inside.reduce((a, p) => a + p.bytes, 0)).toBe(200_000);
    rmSync(dir, { recursive: true });
  });

  // Review round 4: two companies' runners on one disk. Measured for real here, so a part name that holds one runner's own figure fails.
  it("two runners with different numbers of agent homes: the card lists each part once, and the parts add up to the folder", async () => {
    const runner = (homes: number, others: number) => {
      const dir = made();
      for (let i = 0; i < homes; i++) {
        const home = path.join(dir, "agents", `a${i}`);
        put(path.join(home, ".local", "share", "opencode", "opencode.db"), 90_000);
        put(path.join(home, ".claude", "x"), 70_000);
        put(path.join(home, ".npm", "c"), 50_000);
        put(path.join(home, "notes"), 40_000);
      }
      // Enough other folders, named differently on each runner, that both runners and the merged list have to cut theirs.
      for (let i = 0; i < others; i++) put(path.join(dir, `r${homes}-other-${i}`), 1_000 + i);
      return dir;
    };
    const dirs = [runner(3, 6), runner(1, 7)];
    const measured = await Promise.all(dirs.map((d) => measureFolder("runnerData", d, undefined, logical)));
    const reports = measured.map((m) => ({ totalBytes: 1_000_000_000, folders: [{ key: "runnerData" as const, bytes: m.bytes, inDockerVolume: false, inside: m.inside }] }));
    const merged = foldersOnThisDisk(reports, 1_000_000_000).here[0]!;
    const inside = merged.inside!;
    expect(new Set(inside.map((p) => p.name)).size).toBe(inside.length);
    expect(inside.slice(0, 4)).toEqual([
      { name: "OpenCode history in agent homes", bytes: 360_000 },
      { name: "Claude run history in agent homes", bytes: 280_000 },
      { name: "download caches in agent homes", bytes: 200_000 },
      { name: "the rest of the agent homes", bytes: 160_000 },
    ]);
    expect(inside.at(-1)!.name).toBe("smaller parts");
    expect(merged.bytes).toBe(measured[0]!.bytes + measured[1]!.bytes);
    expect(inside.reduce((a, p) => a + p.bytes, 0)).toBe(merged.bytes);
    for (const d of dirs) rmSync(d, { recursive: true });
  });

  it("reports the parts of a folder with the folder, and nothing for one measured by a plain number", async () => {
    const paths = folderPaths({ HOME: "/home/node" }, "/ws", "/data");
    const withParts = folderMeter({ paths, measure: async (key) => ({ bytes: 10, inside: key === "opencode" ? [{ name: "opencode.db", bytes: 9 }] : [] }), mountinfo: () => "" });
    const got = await withParts.read();
    expect(got.find((f) => f.key === "opencode")?.inside).toEqual([{ name: "opencode.db", bytes: 9 }]);
    expect(got.find((f) => f.key === "workspaces")).not.toHaveProperty("inside");
  });
});

describe("folderMeter", () => {
  const paths = folderPaths({ HOME: "/home/node" }, "/home/node/workspaces", "/home/node/runner-data");

  it("measures each folder whole and marks the ones Docker already counts", async () => {
    const meter = folderMeter({ paths, usage: async (d) => d.length * 1000, mountinfo: () => MOUNTS });
    const got = await meter.read();
    expect(got.map((f) => [f.key, f.inDockerVolume])).toEqual([
      ["workspaces", false],
      ["runnerData", true],
      ["claude", true],
      ["opencode", false],
    ]);
    expect(got[0]!.bytes).toBe("/home/node/workspaces".length * 1000);
  });

  it("leaves out a folder it cannot read instead of reporting 0, and measures once while the figures are fresh", async () => {
    let calls = 0;
    let t = 1_000;
    const meter = folderMeter({
      paths,
      usage: async (d) => {
        calls++;
        if (d.endsWith(".claude")) throw new Error("denied");
        return 5;
      },
      mountinfo: () => MOUNTS,
      now: () => t,
    });
    expect((await meter.read()).map((f) => f.key)).toEqual(["workspaces", "runnerData", "opencode"]);
    t += FOLDER_REFRESH_MS - 1;
    await meter.read();
    expect(calls).toBe(4); // one walk of each folder, not two
    t += 2;
    await meter.read();
    expect(calls).toBe(8);
  });

  it("peek never waits: nothing on the first call, the figures on the next once the walk is done", async () => {
    const meter = folderMeter({ paths, usage: async () => 7, mountinfo: () => MOUNTS });
    expect(meter.peek()).toBeUndefined();
    await meter.read(); // joins the walk peek started
    expect(meter.peek()?.length).toBe(4);
  });

  it("takes every folder as a host folder when /proc can't be read", async () => {
    const meter = folderMeter({
      paths,
      usage: async () => 1,
      mountinfo: () => {
        throw new Error("no /proc");
      },
    });
    expect((await meter.read()).every((f) => f.inDockerVolume === false)).toBe(true);
  });
});
