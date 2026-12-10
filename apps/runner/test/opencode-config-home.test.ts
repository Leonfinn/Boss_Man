// BOS-4044: before OpenCode starts, the runner closes its config folder so OpenCode runs no plugin install inside the
// agent program (3 to 8+ GB on a new agent's first start, BOS-4037). Three starting states: a new agent, a half-installed
// folder (node_modules, no lock file) and one already set up. The check is the folder's mode bits, not an attempted
// write, so it holds when the tests run as root too.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { levelFor, probeLandlock, runnerFence } from "../src/fence.js";
import { probeModels } from "../src/models-probe.js";
import { pruneOpencodeSessions } from "../src/opencode-prune.js";
import { prepareOpencodeConfigHome } from "../src/opencode-config-home.js";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(import.meta.dirname, "fake-opencode.mjs");
const noWrite = (p: string) => (statSync(p).mode & 0o222) === 0;

let root: string;
let xdg: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "bm-oc-cfg-"));
  xdg = path.join(root, ".config");
  mkdirSync(xdg, { recursive: true });
});
// The folders under test are closed on purpose: open every folder again so the clean-up can empty them, even after a failed check.
const reopen = (dir: string) => existsSync(dir) && chmodSync(dir, 0o755);
afterEach(() => {
  spawnSync("chmod", ["-R", "u+w", root], { stdio: "ignore" });
  rmSync(root, { recursive: true, force: true });
});

describe("prepareOpencodeConfigHome", () => {
  it("a new agent: makes the folder, empty, and not writable", () => {
    const r = prepareOpencodeConfigHome(xdg);
    expect(r).toMatchObject({ dir: path.join(xdg, "opencode"), before: "new", closed: true });
    expect(readdirSync(r.dir)).toEqual([]);
    expect(noWrite(r.dir)).toBe(true);
  });

  it("a half-installed folder (node_modules, no lock file): closed as it is, nothing inside touched", () => {
    const dir = path.join(xdg, "opencode");
    mkdirSync(path.join(dir, "node_modules", "@opencode-ai", "plugin"), { recursive: true });
    writeFileSync(path.join(dir, "node_modules", "@opencode-ai", "plugin", "partial.js"), "half");
    const r = prepareOpencodeConfigHome(xdg);
    expect(r.before).toBe("existing");
    expect(noWrite(dir)).toBe(true);
    expect(readFileSync(path.join(dir, "node_modules", "@opencode-ai", "plugin", "partial.js"), "utf8")).toBe("half");
    expect(readdirSync(dir)).toEqual(["node_modules"]);
  });

  it("an already set-up folder: closed as it is, a second call changes nothing", () => {
    const dir = path.join(xdg, "opencode");
    mkdirSync(path.join(dir, "node_modules", "@opencode-ai", "plugin"), { recursive: true });
    writeFileSync(path.join(dir, "package.json"), '{"dependencies":{"@opencode-ai/plugin":"1.0.0"}}');
    writeFileSync(path.join(dir, "bun.lock"), "lock");
    const first = prepareOpencodeConfigHome(xdg);
    const second = prepareOpencodeConfigHome(xdg);
    expect(first.before).toBe("existing");
    expect(second).toMatchObject({ before: "existing", closed: true });
    expect(noWrite(dir)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["bun.lock", "node_modules", "package.json"]);
  });

  it("a link where the folder should be is removed, never followed: the mode of what it points at is unchanged", () => {
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    symlinkSync(elsewhere, path.join(xdg, "opencode"));
    const r = prepareOpencodeConfigHome(xdg);
    expect(r.before).toBe("replaced-link");
    expect(lstatSync(r.dir).isSymbolicLink()).toBe(false);
    expect(noWrite(r.dir)).toBe(true);
    expect(statSync(elsewhere).mode & 0o777).toBe(0o755);
  });

  it("makes the .config folder too when it is missing (a fresh or rebuilt runner's home)", () => {
    const fresh = path.join(root, "fresh-home", ".config");
    const r = prepareOpencodeConfigHome(fresh);
    expect(r).toMatchObject({ dir: path.join(fresh, "opencode"), before: "new", closed: true });
    expect(noWrite(r.dir)).toBe(true);
  });

  it("says so when the runner is root, which ignores the mode", () => {
    expect(prepareOpencodeConfigHome(xdg, { isRoot: true }).closed).toBe(false);
  });
});

describe("the soak script (scripts/opencode-soak/soak.mjs)", () => {
  it("refuses an unprepared first start without a stop of its own, before it does anything else", () => {
    const soak = path.join(import.meta.dirname, "..", "..", "..", "scripts", "opencode-soak", "soak.mjs");
    const r = spawnSync(process.execPath, [soak, "--bin", "/nonexistent/opencode", "--out", path.join(root, "soak-out"), "--unprepared"], { encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--ceiling-mb");
    expect(existsSync(path.join(root, "soak-out"))).toBe(false);
  });
});

/** Makes the three starting states under `config` (a `.config` folder): new (nothing), half-installed and set up. */
function seed(config: string, setup: "new" | "half" | "full") {
  const dir = path.join(config, "opencode");
  if (setup !== "new") mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  if (setup === "full") writeFileSync(path.join(dir, "bun.lock"), "lock");
  return dir;
}

describe("a run closes the folder before OpenCode starts", () => {
  /** One run of the fake OpenCode; the fake records, as it starts, whether its config folder could be written (`configHomeWritable`). */
  async function run(opts: { baseEnv: NodeJS.ProcessEnv; agentId?: string; dump?: string; fence?: ReturnType<typeof runnerFence> }) {
    const dump = opts.dump ?? path.join(root, "dump.json");
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH, ...opts.baseEnv },
      adapterBins: { opencode: fake },
      resolveEnv: async () => ({ DUMP: dump }),
      ...(opts.fence ? { fence: opts.fence } : {}),
      emit: (e) => (events.push(e), e.type === "run.ended" && done()),
    });
    const cwd = path.join(root, "ws", randomUUID());
    mkdirSync(cwd, { recursive: true });
    manager.handle({ type: "run.start", runId: randomUUID(), agentId: opts.agentId ?? "a1", agentKind: "opencode", model: null, cwd, prompt: "hi", mcpToken: "t", ...(opts.fence ? { fence: true } : {}) } as never);
    await ended;
    manager.shutdown();
    const saved = existsSync(dump) ? (JSON.parse(readFileSync(dump, "utf8")) as { configHomeWritable: boolean | null }) : null;
    return { events, saved };
  }

  it("new, half-installed and set-up folders are all closed when the program starts, and the run still works", async () => {
    for (const setup of ["new", "half", "full"] as const) {
      const agentXdg = path.join(root, setup, ".config");
      mkdirSync(agentXdg, { recursive: true });
      const dir = seed(agentXdg, setup);
      const { events, saved } = await run({ baseEnv: { HOME: root, XDG_CONFIG_HOME: agentXdg } });
      expect(events.some((e) => e.type === "run.started"), setup).toBe(true);
      expect(saved?.configHomeWritable, setup).toBe(false);
      expect(noWrite(dir), setup).toBe(true);
      expect(existsSync(path.join(dir, "node_modules")), setup).toBe(setup !== "new");
    }
  });

  it("an unfenced run on a home with no .config yet (a rebuilt runner) makes the folder and closes it first", async () => {
    // HOME only, no XDG_CONFIG_HOME: the folder is <HOME>/.config/opencode, and neither it nor .config is there.
    for (const setup of ["new", "half", "full"] as const) {
      const home = path.join(root, `unfenced-${setup}`);
      mkdirSync(home, { recursive: true });
      if (setup !== "new") seed(path.join(home, ".config"), setup);
      const { events, saved } = await run({ baseEnv: { HOME: home } });
      const dir = path.join(home, ".config", "opencode");
      expect(events.some((e) => e.type === "run.started"), setup).toBe(true);
      expect(saved?.configHomeWritable, setup).toBe(false);
      expect(noWrite(dir), setup).toBe(true);
      reopen(dir);
    }
  });
});

// The production path: ticket and chat runs are fenced, and the agent's own home holds the config folder. Needs the
// runner's sandbox (Landlock), like the other fenced-run tests.
const level = levelFor(probeLandlock().abi).level;
describe.skipIf(level === "unavailable")("a fenced run closes the folder before OpenCode starts (the production path)", () => {
  it("new, half-installed and set-up agent homes are all closed when the program starts", async () => {
    const dataDir = path.join(root, "runner-data");
    const fence = runnerFence(level, dataDir, path.join(root, "workspaces"));
    const sharedHome = path.join(root, "node");
    mkdirSync(sharedHome, { recursive: true });
    for (const setup of ["new", "half", "full"] as const) {
      const agentId = randomUUID();
      const agentHome = path.join(fence.agentsRoot, agentId);
      // "new" is a new agent: no home at all yet. The others have been through an earlier run.
      const dir = path.join(agentHome, ".config", "opencode");
      if (setup !== "new") seed(path.join(agentHome, ".config"), setup);
      // The fake writes its dump inside the fence, so it goes in the agent's own home (made by the run for a new agent).
      const dump = path.join(agentHome, "dump.json");
      const baseEnv = { HOME: sharedHome };
      const events: RunnerEvent[] = [];
      let done!: () => void;
      const ended = new Promise<void>((r) => (done = r));
      const manager = new SessionManager({
        mcpUrl: "http://127.0.0.1:9/mcp",
        baseEnv: { PATH: process.env.PATH, ...baseEnv },
        adapterBins: { opencode: fake },
        resolveEnv: async () => ({ DUMP: dump }),
        fence,
        emit: (e) => (events.push(e), e.type === "run.ended" && done()),
      });
      const cwd = path.join(root, "ws", agentId);
      mkdirSync(cwd, { recursive: true });
      manager.handle({ type: "run.start", runId: randomUUID(), agentId, agentKind: "opencode", model: null, cwd, prompt: "hi", mcpToken: "t", fence: true } as never);
      await ended;
      manager.shutdown();
      const ended2 = events.find((e) => e.type === "run.ended") as { error?: string | null } | undefined;
      expect(events.find((e) => e.type === "run.started"), `${setup}: ${ended2?.error}`).toMatchObject({ fenced: true });
      expect(JSON.parse(readFileSync(dump, "utf8")).configHomeWritable, setup).toBe(false);
      expect(noWrite(dir), setup).toBe(true);
      expect(existsSync(path.join(dir, "node_modules")), setup).toBe(setup !== "new");
      reopen(dir);
    }
  });
});

describe("a model probe closes the folder before OpenCode starts", () => {
  it("gives OpenCode its own closed config folder in the probe's throwaway home, and removes it afterwards", async () => {
    const bin = path.join(import.meta.dirname, "fake-config-home.mjs");
    // The runner's own XDG_CONFIG_HOME (fresh after a rebuild) is not the one used.
    const err = await probeModels("opencode", {}, { adapterBin: bin, baseEnv: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: xdg }, timeoutMs: 10_000 }).catch((e: Error) => e);
    const message = String((err as Error).message);
    const probeXdg = message.match(/xdg=(\S+)/)?.[1] ?? "";
    expect(probeXdg).toMatch(/bm-models-[^/]+\/\.config$/);
    expect(probeXdg).not.toBe(xdg);
    expect(message).toContain("writable=false");
    // The throwaway home, closed folder and all, is gone; and the runner's own folder was not made.
    expect(existsSync(path.dirname(probeXdg))).toBe(false);
    expect(existsSync(path.join(xdg, "opencode"))).toBe(false);
  });
});

describe("the hourly session prune closes the folder before OpenCode starts", () => {
  it("runs OpenCode with a closed config folder of the runner's own state, not the runner's ~/.config", async () => {
    const bin = path.join(root, "opencode");
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${path.join(import.meta.dirname, "fake-opencode-db.mjs")}" "$@"\n`, { mode: 0o755 });
    const data = path.join(root, "data");
    mkdirSync(path.join(data, "opencode"), { recursive: true });
    new DatabaseSync(path.join(data, "opencode", "opencode.db")).close();
    writeFileSync(path.join(data, "opencode", "sessions.json"), "[]");
    const stateDir = path.join(root, "runner-data", "opencode-prune");
    const env = { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: xdg };
    for (const pass of [1, 2]) {
      const r = await pruneOpencodeSessions({ keepDays: 14, dataHomes: [data], stateDir, bin, now: Date.now(), env });
      expect(r, `pass ${pass}`).toMatchObject({ databases: 1, failed: 0 });
    }
    const lines = readFileSync(path.join(data, "opencode", "runs.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { xdgConfigHome: string | null; configHomeWritable: boolean | null });
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).toMatchObject({ xdgConfigHome: path.join(stateDir, "config"), configHomeWritable: false });
    expect(existsSync(path.join(xdg, "opencode"))).toBe(false);
    reopen(path.join(stateDir, "config", "opencode"));
  });
});
