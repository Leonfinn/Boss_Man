// BOS-4044: before OpenCode starts, the runner closes its config folder so OpenCode runs no plugin install inside the
// agent program (3 to 8+ GB on a new agent's first start, BOS-4037). Three starting states: a new agent, a half-installed
// folder (node_modules, no lock file) and one already set up. The check is the folder's mode bits, not an attempted
// write, so it holds when the tests run as root too.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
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
// The folder under test is closed on purpose: reopen it (and the ones the run test makes) so the clean-up can empty it.
const reopen = (dir: string) => existsSync(dir) && chmodSync(dir, 0o755);
afterEach(() => {
  for (const d of [path.join(xdg, "opencode"), ...["new", "half", "full"].map((s) => path.join(root, s, ".config", "opencode"))]) reopen(d);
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

describe("a run closes the folder before OpenCode starts", () => {
  async function run(agentXdg: string, log: string[]) {
    const dump = path.join(root, "dump.json");
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: agentXdg },
      adapterBins: { opencode: fake },
      resolveEnv: async () => ({ DUMP: dump }),
      log: (m) => log.push(m),
      emit: (e) => (events.push(e), e.type === "run.ended" && done()),
    });
    manager.handle({ type: "run.start", runId: "r1", agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-oc-ws-")), prompt: "hi", mcpToken: "t" } as never);
    await ended;
    manager.shutdown();
    return events;
  }

  it("new, half-installed and set-up folders are all closed when the program starts, and the run still works", async () => {
    for (const setup of ["new", "half", "full"] as const) {
      const agentXdg = path.join(root, setup, ".config");
      mkdirSync(agentXdg, { recursive: true });
      const dir = path.join(agentXdg, "opencode");
      if (setup !== "new") mkdirSync(path.join(dir, "node_modules"), { recursive: true });
      if (setup === "full") writeFileSync(path.join(dir, "bun.lock"), "lock");
      const events = await run(agentXdg, []);
      expect(events.some((e) => e.type === "run.started"), setup).toBe(true);
      expect(noWrite(dir), setup).toBe(true);
      expect(existsSync(path.join(dir, "node_modules")), setup).toBe(setup !== "new");
    }
  });
});
