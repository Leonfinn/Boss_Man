import { describe, expect, it } from "vitest";
import { FOLDER_REFRESH_MS, folderMeter, folderPaths, inDockerVolume } from "../src/disk-folders.js";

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
