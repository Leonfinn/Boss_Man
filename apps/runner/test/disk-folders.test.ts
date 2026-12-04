import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FOLDER_REFRESH_MS, INSIDE_MAX, folderMeter, folderPaths, inDockerVolume, measureFolder, topParts } from "../src/disk-folders.js";
import { diskUsage } from "../src/workspace.js";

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
  const put = (file: string, bytes: number) => {
    mkdirSync(path.dirname(file), { recursive: true });
    // Random bytes, not a repeated one: a compressing filesystem (ZFS, btrfs) stores a file of one repeated byte in a few KB,
    // which is how the check machine's disk first failed these size checks while a plain ext4 disk passed them.
    writeFileSync(file, randomBytes(bytes));
  };

  it("names the biggest parts of a folder, and the figure is the same as the plain walk", async () => {
    const dir = made();
    put(path.join(dir, "opencode.db"), 300_000);
    put(path.join(dir, "snapshot", "p1", "pack"), 200_000);
    put(path.join(dir, "log", "a.log"), 20_000);
    const m = await measureFolder("opencode", dir);
    expect(m.bytes).toBe(await diskUsage(dir));
    expect(m.inside.map((p) => p.name)).toEqual(["opencode.db", "snapshot", "log"]);
    expect(m.inside[0]!.bytes).toBeGreaterThanOrEqual(300_000);
    rmSync(dir, { recursive: true });
  });

  it("counts a hard-linked file once, however many checkouts link it (the pnpm store and every node_modules)", async () => {
    const dir = made();
    put(path.join(dir, ".pnpm-store", "files", "aa"), 1_000_000);
    for (const t of ["t1", "t2", "t3"]) {
      mkdirSync(path.join(dir, t, "node_modules"), { recursive: true });
      linkSync(path.join(dir, ".pnpm-store", "files", "aa"), path.join(dir, t, "node_modules", "pkg.js"));
    }
    put(path.join(dir, "t1", "own.txt"), 20_000);
    const plain = await diskUsage(dir); // the old figure: the 1 MB file once per link, four times
    const m = await measureFolder("workspaces", dir);
    expect(plain).toBeGreaterThanOrEqual(4_000_000);
    expect(m.bytes).toBeGreaterThanOrEqual(1_020_000);
    expect(m.bytes).toBeLessThan(1_100_000);
    // The parts still add up to the folder (less the folder's own entry), with the file named once, under whichever part the walk met first.
    const parts = m.inside.reduce((a, p) => a + p.bytes, 0);
    expect(m.bytes - parts).toBeLessThan(8192);
    rmSync(dir, { recursive: true });
  });

  it("splits the agents' homes into their OpenCode databases and everything else, without changing the total", async () => {
    const dir = made();
    put(path.join(dir, "agents", "a1", ".local", "share", "opencode", "opencode.db"), 400_000);
    put(path.join(dir, "agents", "a1", ".claude", "x"), 50_000);
    put(path.join(dir, "agents", "a2", ".local", "share", "opencode", "opencode.db"), 100_000);
    put(path.join(dir, "agents", "a3", "notes"), 30_000);
    put(path.join(dir, "opencode-prune", "backups", "k.db"), 250_000);
    const m = await measureFolder("runnerData", dir);
    expect(m.bytes).toBe(await diskUsage(dir));
    const by = Object.fromEntries(m.inside.map((p) => [p.name, p.bytes]));
    expect(by["OpenCode history inside 2 agent homes"]).toBeGreaterThanOrEqual(500_000);
    expect(by["OpenCode history inside 2 agent homes"]).toBeLessThan(520_000);
    expect(by["the rest of 3 agent homes"]).toBeGreaterThanOrEqual(80_000);
    expect(by["opencode-prune"]).toBeGreaterThanOrEqual(250_000);
    expect(m.inside.some((p) => p.name === "agents")).toBe(false);
    rmSync(dir, { recursive: true });
  });

  it("keeps the biggest parts and adds the rest up as one line, and cleans odd names", () => {
    const parts = Array.from({ length: 12 }, (_, i) => ({ name: `p${i}`, bytes: (i + 1) * 10 }));
    const top = topParts(parts);
    expect(top).toHaveLength(INSIDE_MAX);
    expect(top[0]).toEqual({ name: "p11", bytes: 120 });
    expect(top.at(-1)).toEqual({ name: "5 smaller", bytes: 10 + 20 + 30 + 40 + 50 });
    expect(top.reduce((a, p) => a + p.bytes, 0)).toBe(parts.reduce((a, p) => a + p.bytes, 0));
    expect(topParts([{ name: "empty", bytes: 0 }])).toEqual([]);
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
