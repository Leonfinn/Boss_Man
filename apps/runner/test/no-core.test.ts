import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OOM_SCORE_REFUSED, takeOomRefusal, withoutCoreDumps } from "../src/no-core.js";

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

  it("takeOomRefusal leaves other stderr alone", () => {
    expect(takeOomRefusal("adapter says hi\n")).toEqual({ rest: "adapter says hi\n", refused: null });
    expect(takeOomRefusal(`sh: 1: cannot create /proc/self/oom_score_adj: Permission denied\n${OOM_SCORE_REFUSED}\nadapter line\n`)).toEqual({ rest: "adapter line\n", refused: "Permission denied" });
  });
});
