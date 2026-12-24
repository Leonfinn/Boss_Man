import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FENCE_PERL, fencedCommand } from "../src/fence.js";
import { OOM_SCORE_REFUSED, oomRefusalReader, START_SHELL, takeOomRefusal, withoutCoreDumps } from "../src/no-core.js";

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

describe("no core dumps (BOS-1059)", () => {
  it("starts the command with a core limit of 0 that its children inherit", () => {
    const l = withoutCoreDumps({ bin: "sh", args: ["-c", 'echo "$(ulimit -c) $(ulimit -Hc) $(sh -c "ulimit -c")"'] });
    const r = spawnSync(l.bin, l.args, { encoding: "utf8" });
    expect(r.stdout.trim()).toBe("0 0 0");
  });

  it("keeps arguments intact", () => {
    const l = withoutCoreDumps({ bin: "printf", args: ["%s|", "a b", "$HOME", "'q'"] });
    expect(spawnSync(l.bin, l.args, { encoding: "utf8" }).stdout).toBe("a b|$HOME|'q'|");
  });

  it("a crashing child writes no core file", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nocore-"));
    try {
      const l = withoutCoreDumps({ bin: "sh", args: ["-c", 'sh -c "kill -SEGV \\$\\$"; true'] });
      spawnSync(l.bin, l.args, { cwd: dir });
      expect(readdirSync(dir).filter((f) => /^core(\.\d+)?$/.test(f))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sessions and check jobs both spawn through it", () => {
    expect(readFileSync(path.join(src, "workspace.ts"), "utf8")).toMatch(/const noCore = withoutCoreDumps\(launch\);\s+const child = spawn\(noCore\.bin, noCore\.args/);
    // BOS-4449: an agent run's wrapper also sets the out-of-memory score; a check job's does not.
    expect(readFileSync(path.join(src, "session-manager.ts"), "utf8")).toMatch(/const noCore = withoutCoreDumps\(launch, \{ oomScoreAdj: 1000 \}\);\s+const child = spawn\(noCore\.bin, noCore\.args/);
  });
});

describe("out-of-memory score in the start wrapper (BOS-4449)", () => {
  it("is written by the wrapper before exec, so the started program already has it", () => {
    const l = withoutCoreDumps({ bin: "cat", args: ["/proc/self/oom_score_adj"] }, { oomScoreAdj: 1000 });
    const r = spawnSync(l.bin, l.args, { encoding: "utf8" });
    expect(r.status).toBe(0);
    // Raising the score needs no privilege, but Docker's AppArmor profile can refuse the write (BOS-4032). Either the program
    // starts with the score, or the wrapper said it was refused and the program started anyway.
    // (A runner whose own process already has 1000 shows 1000 either way.)
    if (r.stderr.includes(OOM_SCORE_REFUSED)) expect(r.stdout.trim()).toMatch(/^-?\d+$/);
    else expect(r.stdout.trim()).toBe("1000");
  });

  it("the runner no longer writes the score from outside after the spawn", () => {
    expect(readFileSync(path.join(src, "session-manager.ts"), "utf8")).not.toMatch(/\/proc\/\$\{child\.pid\}\/oom_score_adj/);
  });

  it("a refused write still starts the program, and says why on stderr once", () => {
    // Lowering the score needs CAP_SYS_RESOURCE, which the runner never has: a refusal every host gives.
    const l = withoutCoreDumps({ bin: "printf", args: ["started"] }, { oomScoreAdj: -1000 });
    const r = spawnSync(l.bin, l.args, { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("started");
    const taken = takeOomRefusal(r.stderr);
    expect(taken.refused).toMatch(/denied|not permitted/i);
    expect(taken.rest.trim()).toBe("");
  });

  it("keeps a core limit of 0 and the arguments intact with the score on", () => {
    const l = withoutCoreDumps({ bin: "sh", args: ["-c", 'printf "%s|%s" "$(ulimit -c)" "$1"', "x", "a b $HOME"] }, { oomScoreAdj: 1000 });
    expect(spawnSync(l.bin, l.args, { encoding: "utf8" }).stdout).toBe("0|a b $HOME");
  });

  it("starts by fixed paths, never an sh or perl found first on PATH, which with the fence off a command could plant (Jane, BOS-4449 round 1)", () => {
    const planted = mkdtempSync(path.join(os.tmpdir(), "bm-planted-"));
    try {
      // A fake sh and perl in the first PATH folder that leave a mark if started (the image's first PATH folder is uid 1000's).
      for (const name of ["sh", "perl"]) writeFileSync(path.join(planted, name), `#!/bin/sh\necho ${name} > "${planted}/started-${name}"\n`, { mode: 0o755 });
      const env = { PATH: `${planted}:/usr/bin:/bin` };
      const l = withoutCoreDumps({ bin: "/bin/true", args: [] }, { oomScoreAdj: 1000 });
      expect(spawnSync(l.bin, l.args, { env }).status).toBe(0);
      const f = fencedCommand({ ro: [], rw: [], roFiles: [], rwFiles: [] }, "/bin/true", []);
      expect([l.bin, f.bin]).toEqual([START_SHELL, FENCE_PERL]);
      expect([START_SHELL, FENCE_PERL].every((p) => path.isAbsolute(p) && existsSync(p))).toBe(true);
      expect(spawnSync(f.bin, ["-e", "1"], { env }).status).toBe(0);
      expect(readdirSync(planted).filter((n) => n.startsWith("started-"))).toEqual([]);
    } finally {
      rmSync(planted, { recursive: true, force: true });
    }
  });

  it("takeOomRefusal leaves other stderr alone", () => {
    expect(takeOomRefusal("adapter says hi\n")).toEqual({ rest: "adapter says hi\n", refused: null });
    expect(takeOomRefusal(`sh: 1: cannot create /proc/self/oom_score_adj: Permission denied\n${OOM_SCORE_REFUSED}\nadapter line\n`)).toEqual({ rest: "adapter line\n", refused: "Permission denied" });
  });

  it("the reason and the marker in two chunks: neither reaches the run's error text, and the reason is told once (Rod, round 3)", () => {
    const read = oomRefusalReader();
    expect(read("sh: 1: cannot create /proc/self/oom_score_adj: Permission denied\n")).toEqual({ rest: "", refused: "Permission denied" });
    expect(read(`${OOM_SCORE_REFUSED}\n`)).toEqual({ rest: "", refused: null });
    // After the marker, or once the program itself has written, its output is passed on as it is.
    expect(read(`adapter names ${OOM_SCORE_REFUSED}\n`)).toEqual({ rest: `adapter names ${OOM_SCORE_REFUSED}\n`, refused: null });
    const other = oomRefusalReader();
    expect(other("adapter line\n")).toEqual({ rest: "adapter line\n", refused: null });
    expect(other(`${OOM_SCORE_REFUSED}\n`)).toEqual({ rest: `${OOM_SCORE_REFUSED}\n`, refused: null });
  });

  it("the runner reads a run's stderr through that reader", () => {
    expect(readFileSync(path.join(src, "session-manager.ts"), "utf8")).toMatch(/const readOomRefusal = oomRefusalReader\(\);\s+child\.stderr\?\.on\("data"/);
  });
});
