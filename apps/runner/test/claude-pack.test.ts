// The Claude pack (DR-050, BOS-972): content-addressed folders, the READY marker written only after
// every check passed, a runner that never starts on a not-ready pack and never crashes without one,
// and the installer's fixed order (copy, npm ci, version, canary, then READY).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EXECUTE_ONLY, PackInstallError, adapterBin, claudeBin, classifyInstallError, cleanStalePacks, discardDir, installPack, isExecuteOnly, lockHash, makeExecuteOnly, markReady, npmCiError, packDirFor,packEnv, packFaultLine, packPaths, parseClaudeVersion, readPack, sourceLockHash, watchClaudePack } from "../src/claude-pack.js";
import { defaultBin } from "../src/session-manager.js";

const roots: string[] = [];
function root() {
  const d = mkdtempSync(path.join(tmpdir(), "bm-pack-"));
  roots.push(d);
  return d;
}
/** A folder that looks like an installed pack: both bins present, READY only when asked. */
function readyPack(rootDir: string, hash: string, version = "2.1.316") {
  const dir = packDirFor(rootDir, hash);
  const p = packPaths(dir);
  mkdirSync(p.nodeModules, { recursive: true });
  mkdirSync(path.dirname(p.claudeBin), { recursive: true });
  writeFileSync(p.claudeBin, "#!/bin/sh\n");
  writeFileSync(p.adapterBin, "#!/bin/sh\n");
  markReady(dir, { version, hash });
  return dir;
}
afterEach(() => {
  for (const d of roots.splice(0)) discardDir(d);
});

const HASH = lockHash('{"lockfileVersion":3}');

describe("the pack folder is content-addressed by its lockfile", () => {
  it("names a folder by the sha256 of the lock, first 24 hex characters", () => {
    expect(HASH).toMatch(/^[0-9a-f]{24}$/);
    expect(lockHash("a")).not.toBe(lockHash("b"));
    expect(lockHash("same")).toBe(lockHash("same"));
    expect(packDirFor("/opt/bossman-claude", HASH)).toBe(`/opt/bossman-claude/${HASH}`);
    expect(() => packDirFor("/opt/bossman-claude", "../etc")).toThrow();
  });

  it("a bumped lock gets a new folder and never reuses the old READY", () => {
    const r = root();
    const old = readyPack(r, HASH, "2.1.316");
    const next = lockHash('{"lockfileVersion":3,"changed":true}');
    expect(next).not.toBe(HASH);
    // The old folder stays ready and usable; the new hash has no folder at all yet.
    expect(readPack(r, HASH)).toMatchObject({ ready: true, dir: old, version: "2.1.316" });
    expect(readPack(r, next)).toMatchObject({ ready: false });
    expect(existsSync(packDirFor(r, next))).toBe(false);
  });
});

describe("a pack is ready only when its READY marker and both binaries are there", () => {
  it("is not ready with no folder, no READY marker, or a marker for another pack", () => {
    const r = root();
    expect(readPack(r, HASH)).toMatchObject({ ready: false });
    // A folder with node_modules but no READY (a crash mid-install): not ready, never crashes.
    const dir = packDirFor(r, HASH);
    mkdirSync(packPaths(dir).nodeModules, { recursive: true });
    expect(readPack(r, HASH)).toMatchObject({ ready: false, reason: expect.stringMatching(/READY/) });
    // A READY marker for a different hash is refused.
    readyPack(r, HASH);
    writeFileSync(packPaths(dir).ready, JSON.stringify({ version: "2.1.316", hash: "0".repeat(24), at: new Date().toISOString() }));
    expect(readPack(r, HASH)).toMatchObject({ ready: false, reason: expect.stringMatching(/different pack/) });
  });

  it("is not ready when a READY marker exists but a binary is missing", () => {
    const r = root();
    const dir = readyPack(r, HASH);
    discardDir(packPaths(dir).claudeBin);
    expect(readPack(r, HASH)).toMatchObject({ ready: false, reason: expect.stringMatching(/no claude binary/) });
  });

  it("is ready when the folder is complete, and names the two executables", () => {
    const r = root();
    const dir = readyPack(r, HASH);
    expect(readPack(r, HASH)).toEqual({ ready: true, dir, version: "2.1.316" });
    expect(claudeBin(dir)).toBe(path.join(dir, "node_modules", ".bin", "claude"));
    expect(adapterBin(dir)).toBe(path.join(dir, "node_modules", ".bin", "claude-agent-acp"));
    expect(packEnv({ ready: true, dir })).toEqual({ CLAUDE_CODE_EXECUTABLE: claudeBin(dir), BOSSMAN_CLAUDE_PACK: dir });
    expect(packEnv({ ready: false })).toEqual({});
  });
});

describe("markReady writes atomically (temp then rename)", () => {
  it("leaves no .tmp behind and records version, hash and time", () => {
    const r = root();
    const dir = packDirFor(r, HASH);
    mkdirSync(packPaths(dir).nodeModules, { recursive: true });
    const info = markReady(dir, { version: "2.1.316", hash: HASH, at: "2026-11-09T00:00:00Z" });
    expect(info).toEqual({ version: "2.1.316", hash: HASH, at: "2026-11-09T00:00:00Z" });
    expect(existsSync(`${packPaths(dir).ready}.tmp`)).toBe(false);
    expect(JSON.parse(readFileSync(packPaths(dir).ready, "utf8"))).toEqual(info);
  });
});

describe("installPack runs the fixed order: copy, npm ci, version, canary, then READY", () => {
  const steps = (order: string[], opts: { version?: string; canary?: boolean; ciFails?: boolean } = {}) => ({
    copySource: (dir: string) => {
      order.push("copy");
      writeFileSync(path.join(dir, "package.json"), "{}");
    },
    npmCi: async (dir: string) => {
      order.push("npmCi");
      if (opts.ciFails) throw new Error("npm ci failed: bad integrity");
      // npm ci lays out node_modules; both bins must exist for the READY marker to be trusted.
      mkdirSync(path.dirname(packPaths(dir).claudeBin), { recursive: true });
      writeFileSync(packPaths(dir).claudeBin, "#!/bin/sh\n");
      writeFileSync(packPaths(dir).adapterBin, "#!/bin/sh\n");
    },
    claudeVersion: async () => {
      order.push("claudeVersion");
      return `${opts.version ?? "2.1.316"} (Claude Code)`;
    },
    canary: async () => {
      order.push("canary");
      return opts.canary ?? true;
    },
  });

  it("installs, checks the version and the canary, and only then marks ready", async () => {
    const r = root();
    const order: string[] = [];
    const out = await installPack({ root: r, hash: HASH, version: "2.1.316", steps: steps(order) });
    expect(order).toEqual(["copy", "npmCi", "claudeVersion", "canary"]);
    expect(out).toMatchObject({ installed: true, version: "2.1.316" });
    expect(readPack(r, HASH)).toMatchObject({ ready: true, version: "2.1.316" });
  });

  it("refuses a version that isn't the pin, and writes no READY", async () => {
    const r = root();
    await expect(installPack({ root: r, hash: HASH, version: "2.1.316", steps: steps([], { version: "9.9.9" }) })).rejects.toThrow(/pinned/);
    expect(readPack(r, HASH)).toMatchObject({ ready: false });
    expect(existsSync(packDirFor(r, HASH))).toBe(false); // the half-made folder is discarded
  });

  it("refuses a failed canary, and writes no READY", async () => {
    const r = root();
    await expect(installPack({ root: r, hash: HASH, version: "2.1.316", steps: steps([], { canary: false }) })).rejects.toThrow(/canary failed/);
    expect(readPack(r, HASH)).toMatchObject({ ready: false });
  });

  it("refuses a failed npm ci (a tampered package), and writes no READY", async () => {
    const r = root();
    await expect(installPack({ root: r, hash: HASH, version: "2.1.316", steps: steps([], { ciFails: true }) })).rejects.toThrow(/integrity/);
    expect(readPack(r, HASH)).toMatchObject({ ready: false });
  });

  it("is idempotent: a ready folder is left alone, so a re-run is cheap", async () => {
    const r = root();
    const order: string[] = [];
    await installPack({ root: r, hash: HASH, version: "2.1.316", steps: steps(order) });
    order.length = 0;
    const again = await installPack({ root: r, hash: HASH, version: "2.1.316", steps: steps(order) });
    expect(again.installed).toBe(false);
    expect(order).toEqual([]);
  });
});

describe("the claude program is execute-only (BOS-4449, DR-098)", () => {
  const modeOf = (file: string) => statSync(file).mode & 0o7777;
  /** Lays out a pack the way npm does: .bin/claude a link to @anthropic-ai/claude-code/bin/claude.exe, mode 0755. */
  const npmLayout = (dir: string) => {
    const exe = path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    mkdirSync(path.dirname(exe), { recursive: true });
    mkdirSync(path.dirname(packPaths(dir).claudeBin), { recursive: true });
    writeFileSync(exe, "#!/bin/sh\necho 2.1.316\n", { mode: 0o755 });
    symlinkSync("../@anthropic-ai/claude-code/bin/claude.exe", packPaths(dir).claudeBin);
    writeFileSync(packPaths(dir).adapterBin, "#!/bin/sh\n", { mode: 0o755 });
    return exe;
  };
  const stepsSeeingMode = (seen: number[], opts: { canary?: boolean } = {}) => ({
    copySource: (dir: string) => writeFileSync(path.join(dir, "package.json"), "{}"),
    npmCi: async (dir: string) => void npmLayout(dir),
    claudeVersion: async () => "2.1.316 (Claude Code)",
    canary: async (dir: string) => {
      seen.push(modeOf(realpathSync(packPaths(dir).claudeBin)));
      return opts.canary ?? true;
    },
  });

  it("a fresh install sets 0111 on claude.exe before the canary, so the canary starts the execute-only file", async () => {
    const r = root();
    const seen: number[] = [];
    await installPack({ root: r, hash: HASH, version: "2.1.316", steps: stepsSeeingMode(seen) });
    expect(seen).toEqual([EXECUTE_ONLY]);
    const dir = packDirFor(r, HASH);
    expect(modeOf(path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"))).toBe(0o111);
    expect(isExecuteOnly(dir)).toBe(true);
    // Only the program: the adapter is a script the private Node reads.
    expect(modeOf(packPaths(dir).adapterBin)).toBe(0o755);
  });

  it("a pack already ready at 0755 (an existing host) is made 0111 in place, the canary runs again, hash and READY unchanged", async () => {
    const r = root();
    const dir = packDirFor(r, HASH);
    mkdirSync(packPaths(dir).nodeModules, { recursive: true });
    const exe = npmLayout(dir);
    const ready = markReady(dir, { version: "2.1.316", hash: HASH, at: "2026-12-01T00:00:00.000Z" });
    const markerBefore = readFileSync(packPaths(dir).ready, "utf8");
    expect(modeOf(exe)).toBe(0o755);
    const seen: number[] = [];
    const out = await installPack({ root: r, hash: HASH, version: "2.1.316", steps: stepsSeeingMode(seen) });
    expect(out).toMatchObject({ installed: false, dir, modeApplied: true });
    expect(modeOf(exe)).toBe(0o111);
    expect(seen).toEqual([0o111]); // the canary ran once, after the mode was set
    expect(readFileSync(packPaths(dir).ready, "utf8")).toBe(markerBefore);
    expect(readPack(r, HASH)).toEqual({ ready: true, dir, version: ready.version });
  });

  it("a ready pack already at 0111 is left alone: no canary, cheap re-run", async () => {
    const r = root();
    const seen: number[] = [];
    await installPack({ root: r, hash: HASH, version: "2.1.316", steps: stepsSeeingMode(seen) });
    seen.length = 0;
    const again = await installPack({ root: r, hash: HASH, version: "2.1.316", steps: stepsSeeingMode(seen) });
    expect(again).toMatchObject({ installed: false, modeApplied: false });
    expect(seen).toEqual([]);
  });

  it("a canary that fails after the in-place change throws, so the installer exits non-zero", async () => {
    const r = root();
    const dir = packDirFor(r, HASH);
    mkdirSync(packPaths(dir).nodeModules, { recursive: true });
    npmLayout(dir);
    markReady(dir, { version: "2.1.316", hash: HASH });
    await expect(installPack({ root: r, hash: HASH, version: "2.1.316", steps: stepsSeeingMode([], { canary: false }) })).rejects.toThrow(/canary failed with its claude program execute-only/);
  });

  // Round 1 (Rod, Dougal and Freddy): the mode was the only record, and it is set before the canary, so after a failed canary
  // the next installer run (a retry, a restart, the next Build and update runners) found 0111 and reported the pack ready.
  it("after a failed canary on an existing pack, every retry runs the canary again: a failing one throws again, a passing one ends it", async () => {
    const r = root();
    const dir = packDirFor(r, HASH);
    mkdirSync(packPaths(dir).nodeModules, { recursive: true });
    const exe = npmLayout(dir);
    markReady(dir, { version: "2.1.316", hash: HASH });
    await expect(installPack({ root: r, hash: HASH, version: "2.1.316", steps: stepsSeeingMode([], { canary: false }) })).rejects.toThrow(/canary failed/);
    expect(modeOf(exe)).toBe(0o111); // the mode stuck: only the record below says the canary passed
    const seen: number[] = [];
    await expect(installPack({ root: r, hash: HASH, version: "2.1.316", steps: stepsSeeingMode(seen, { canary: false }) })).rejects.toThrow(/canary failed/);
    expect(seen).toEqual([0o111]);
    const pass = await installPack({ root: r, hash: HASH, version: "2.1.316", steps: stepsSeeingMode(seen) });
    expect(pass).toMatchObject({ installed: false, modeApplied: false });
    expect(seen).toEqual([0o111, 0o111]);
    expect(existsSync(packPaths(dir).executeOnlyCanary)).toBe(true);
    seen.length = 0;
    await installPack({ root: r, hash: HASH, version: "2.1.316", steps: stepsSeeingMode(seen) });
    expect(seen).toEqual([]); // passed once with the program execute-only: a later run is cheap again
  });

  it("a fresh install whose canary failed leaves no record that it passed", async () => {
    const r = root();
    await expect(installPack({ root: r, hash: HASH, version: "2.1.316", steps: stepsSeeingMode([], { canary: false }) })).rejects.toThrow(/canary failed/);
    expect(existsSync(packPaths(packDirFor(r, HASH)).executeOnlyCanary)).toBe(false);
    const fresh = root();
    await installPack({ root: fresh, hash: HASH, version: "2.1.316", steps: stepsSeeingMode([]) });
    expect(existsSync(packPaths(packDirFor(fresh, HASH)).executeOnlyCanary)).toBe(true);
  });

  it("never changes a file outside the pack: a claude link leading out is refused", () => {
    const r = root();
    const dir = packDirFor(r, HASH);
    mkdirSync(path.dirname(packPaths(dir).claudeBin), { recursive: true });
    const outside = path.join(r, "outside-claude");
    writeFileSync(outside, "x", { mode: 0o755 });
    symlinkSync(outside, packPaths(dir).claudeBin);
    expect(() => makeExecuteOnly(dir)).toThrow(/outside the pack/);
    expect(modeOf(outside)).toBe(0o755);
  });
});

describe("two installers for the same pack don't wipe each other (BOS-1282)", () => {
  it("both succeed when the second starts while the first is part-way through npm ci", async () => {
    const r = root();
    let releaseA!: () => void;
    const gateA = new Promise<void>((res) => (releaseA = res));
    let reachedA!: () => void;
    const aIsMidInstall = new Promise<void>((res) => (reachedA = res));
    const mk = (slow: boolean) => ({
      copySource: (dir: string) => writeFileSync(path.join(dir, "package.json"), "{}"),
      npmCi: async (dir: string) => {
        mkdirSync(path.dirname(packPaths(dir).claudeBin), { recursive: true });
        writeFileSync(packPaths(dir).claudeBin, "#!/bin/sh\n");
        writeFileSync(packPaths(dir).adapterBin, "#!/bin/sh\n");
        writeFileSync(path.join(dir, "partial"), "half-done npm ci");
        if (slow) {
          reachedA();
          await gateA; // A waits here, mid-install, until B has finished
        }
      },
      claudeVersion: async () => "2.1.316 (Claude Code)",
      // The canary needs this installer's own half-done files: they vanish if another installer wipes the folder.
      canary: async (dir: string) => existsSync(path.join(dir, "partial")) && existsSync(packPaths(dir).claudeBin),
    });
    const a = installPack({ root: r, hash: HASH, version: "2.1.316", steps: mk(true) });
    await aIsMidInstall;
    const b = await installPack({ root: r, hash: HASH, version: "2.1.316", steps: mk(false) });
    releaseA();
    const aOut = await a;
    expect([aOut.installed, b.installed].filter(Boolean)).toHaveLength(1); // one installed, the other found it ready
    expect(readPack(r, HASH)).toMatchObject({ ready: true, version: "2.1.316" });
    expect(readdirSync(r)).toEqual([HASH]); // no temp folder left behind
  });

  it("cleanStalePacks removes an old leftover temp folder but not a young one", () => {
    const r = root();
    const oldTmp = path.join(r, `${HASH}.tmp-1-aaaa`);
    const youngTmp = path.join(r, `${HASH}.tmp-2-bbbb`);
    mkdirSync(oldTmp);
    mkdirSync(youngTmp);
    const t = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(oldTmp, t, t);
    expect(cleanStalePacks(r, path.join(r, HASH))).toEqual([oldTmp]);
    expect(existsSync(youngTmp)).toBe(true);
  });
});

describe("source and version helpers", () => {
  it("reads the shipped lockfile's hash from the source folder, and errors when it's missing", () => {
    const r = root();
    writeFileSync(path.join(r, "package-lock.json"), '{"lockfileVersion":3}');
    expect(sourceLockHash(r)).toBe(lockHash('{"lockfileVersion":3}'));
    expect(() => sourceLockHash(path.join(r, "nope"))).toThrow(/no lockfile/);
  });

  it("parses the version out of claude --version", () => {
    expect(parseClaudeVersion("2.1.316 (Claude Code)\n")).toBe("2.1.316");
    expect(parseClaudeVersion("no version")).toBeNull();
  });
});

describe("a runner with no pack reports Claude absent, not a missing module", () => {
  it("defaultBin for claude with no adapter says Claude isn't installed, in plain words", () => {
    expect(() => defaultBin("claude")).toThrow(/^Claude Code, the program this agent runs on, isn't installed yet, so the run didn't start\. Open the Dashboard\. If a red bar there says your agents can't start, do what it says\. If there is no red bar, Boss Man may still be installing Claude Code: wait 15 minutes, then try again\. Details: no ready Claude pack yet\.$/);
    expect(() => defaultBin("claude")).not.toThrow(/npm|air-gapped/);
    // Given the pack's adapter path (as main.ts passes from a ready pack), it is used as is.
    expect(defaultBin("claude", "/opt/bossman-claude/x/node_modules/.bin/claude-agent-acp")).toBe("/opt/bossman-claude/x/node_modules/.bin/claude-agent-acp");
    expect(defaultBin("opencode")).toBe("opencode");
  });
});

describe("the pack in the repo", () => {
  it("pins exact versions and every package carries an integrity hash", () => {
    const packDir = path.join(__dirname, "..", "claude-pack");
    const pkg = JSON.parse(readFileSync(path.join(packDir, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["@anthropic-ai/claude-code"]).toBe("2.1.316");
    expect(pkg.dependencies["@agentclientprotocol/claude-agent-acp"]).toBe("0.91.0");
    const lock = JSON.parse(readFileSync(path.join(packDir, "package-lock.json"), "utf8")) as { lockfileVersion: number; packages: Record<string, { integrity?: string; resolved?: string }> };
    expect(lock.lockfileVersion).toBe(3);
    // npm ci refuses a package whose bytes don't match its integrity hash: every resolved package must have one.
    const missing = Object.entries(lock.packages).filter(([k, v]) => k && v.resolved && !v.integrity).map(([k]) => k);
    expect(missing).toEqual([]);
  });
});

describe("cleaning stale pack folders (BOS-972, Dougal/Freddy)", () => {
  it("removes only OLD folders without a READY marker, never the kept or a fresh one or a ready one", () => {
    const r = root();
    const keep = packDirFor(r, HASH);
    mkdirSync(keep, { recursive: true });
    const staleHash = lockHash("stale");
    const freshHash = lockHash("fresh");
    const readyOtherHash = lockHash("ready-other");
    const stale = path.join(r, staleHash);
    const fresh = path.join(r, freshHash);
    mkdirSync(stale, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    readyPack(r, readyOtherHash);
    // A stray file that isn't a pack hash name is left alone too.
    writeFileSync(path.join(r, "keep.txt"), "x");
    const old = 2 * 60 * 60_000;
    // Only the stale one is aged: the fresh one keeps its "just created" mtime, as another installer's work would.
    utimesSync(stale, new Date(Date.now() - old), new Date(Date.now() - old));
    const removed = cleanStalePacks(r, keep);
    expect(removed).toEqual([stale]);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(packDirFor(r, readyOtherHash))).toBe(true);
    expect(existsSync(path.join(r, "keep.txt"))).toBe(true);
  });

  it("never throws on a root it can't list (a gone volume): returns nothing", () => {
    expect(cleanStalePacks(path.join(root(), "does-not-exist"), "/x")).toEqual([]);
  });
});

describe("BOS-5077: install failure kinds and watching for a pack that arrives later", () => {
  it("classifies each install step's error into the short kind the launcher names", () => {
    expect(classifyInstallError({ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND registry.npmjs.org" }, "npm")).toBe("network");
    expect(classifyInstallError({ code: "ENOTCACHED", message: "request failed" }, "npm")).toBe("network");
    expect(classifyInstallError({ code: "ENOMEM", message: "spawn ENOMEM" }, "npm")).toBe("memory");
    expect(classifyInstallError({ signal: "SIGKILL", killed: false }, "npm")).toBe("memory");
    expect(classifyInstallError({ killed: true, signal: "SIGTERM", message: "Command failed" }, "npm")).toBe("timeout");
    expect(classifyInstallError(new PackInstallError("canary", "canary failed"), "canary")).toBe("canary");
    expect(classifyInstallError({ message: "boom" }, "version")).toBe("version");
    expect(classifyInstallError({ message: "the pack installed Claude Code 0.0.1, but 2.1.316 is pinned" })).toBe("version");
    expect(classifyInstallError({ message: "something odd" }, "executeOnly")).toBe("error");
    expect(packFaultLine("network", "npm error code ENOTFOUND   lots   of space")).toBe('PACK_FAULT {"kind":"network","detail":"npm error code ENOTFOUND lots of space"}');
  });

  it("names no internet when npm dies with 'Exit handler never called!' and only its log has the network code", () => {
    // What a real offline `npm ci` of the pack printed and logged (npm 10.9.9, BOS-5077).
    const crash = { code: 1, message: "Command failed: npm ci", stderr: "npm error Exit handler never called!\n" };
    const detail = `${crash.message} ${crash.stderr}`;
    const logs = mkdtempSync(path.join(tmpdir(), "bm-npm-logs-"));
    expect(npmCiError(crash, logs, detail).kind).toBe("error");
    writeFileSync(path.join(logs, "2026-12-29T00_00_00_000Z-debug-0.log"), "5 silly fetch manifest zod@4.6.7\n6 http fetch GET https://registry.npmjs.org/npm attempt 1 failed with EAI_AGAIN\n");
    const failed = npmCiError(crash, logs, detail);
    expect(failed.kind).toBe("network");
    expect(failed.message).toContain("EAI_AGAIN");
    // A failure that names its own cause is not re-read from the log.
    expect(npmCiError({ message: "npm error code EINTEGRITY" }, logs, "npm error code EINTEGRITY").kind).toBe("error");
    expect(npmCiError(crash, path.join(logs, "gone"), detail).kind).toBe("error");
  });

  it("calls onReady once when a pack that was missing becomes ready, and stops watching", () => {
    let n = 0;
    const calls: string[] = [];
    let cleared = 0;
    let tick: (() => void) | null = null;
    const reads = (): { ready: false; reason: string } | { ready: true; dir: string; version: string } => {
      n++;
      return n < 2 ? { ready: false, reason: "no READY marker" } : { ready: true, dir: "/opt/bossman-claude/abc", version: "2.1.316" };
    };
    watchClaudePack(reads, (p) => calls.push(p.dir), {
      everyMs: 1,
      setTimer: (fn) => {
        tick = fn;
        return {};
      },
      clearTimer: () => {
        cleared++;
      },
    });
    expect(tick).not.toBeNull();
    tick!();
    expect(calls).toEqual([]);
    tick!();
    expect(calls).toEqual(["/opt/bossman-claude/abc"]);
    expect(cleared).toBe(1);
    // It stops after the first ready reading, even if called again.
    tick!();
    expect(calls).toEqual(["/opt/bossman-claude/abc"]);
    expect(n).toBe(2);
  });
});
