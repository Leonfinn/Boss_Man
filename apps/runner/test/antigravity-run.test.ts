// BOS-3379: a whole Google run through the session manager, with the stand-in agy (test/fake-agy.mjs): the run starts
// agy's own ACP mode with its own folder, Boss Man's tools in agy's config file, auto-update off and the chosen model;
// a signed-out agy ends the run with the sign-in marker the server holds work on; the run's folder is gone afterwards.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGY_SIGNIN_NEEDED, type RunnerEvent } from "@boss-man/shared";
import type { AgyVerdict } from "../src/agy-server-check.js";
import { Antigravity } from "../src/antigravity.js";
import { levelFor, probeLandlock } from "../src/fence.js";
import { SessionManager } from "../src/session-manager.js";
import { agyInMode, type AgyMode } from "./agy-modes.js";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agy.mjs");
const TOKEN = ["bm_run", "agy-run-token-for-test-0003"].join("_"); // joined: no key-shaped line for the secret scans (BOS-1932)
const RUN = "11111111-2222-3333-4444-555555555555";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "agy-run-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const AGENT = "66666666-7777-4888-9999-aaaaaaaaaaaa"; // the fence takes only a UUID
// The run's agy folder, worked out by hand: Antigravity.runDir() would make it again.
const runFolder = () => path.join(dir, "antigravity", "runs", RUN);

/** agy's program, in a folder of its own as the installed one is (the run's fence grants that folder). */
function standIn(mode: AgyMode): string {
  mkdirSync(path.join(dir, "bin"), { recursive: true });
  return agyInMode(path.join(dir, "bin"), mode);
}

async function run(opts: { signedIn: boolean; bin?: string; agentKind?: string; granted?: Record<string, string>; mcpServers?: unknown[]; serverCheckTimeoutMs?: number; prompt?: string; fenced?: boolean; commandCheck?: (bin: string) => Promise<AgyVerdict>; programCheck?: boolean }) {
  const events: RunnerEvent[] = [];
  const logs: string[] = [];
  const level = opts.fenced ? levelFor(probeLandlock().abi).level : "unavailable";
  const agy = new Antigravity({ root: path.join(dir, "antigravity"), binOverride: opts.bin ?? standIn("enforces"), emit: (r) => events.push(r), serverCheckTimeoutMs: opts.serverCheckTimeoutMs, fence: level, commandCheck: opts.commandCheck });
  if (opts.signedIn) {
    mkdirSync(agy.store(), { recursive: true });
    writeFileSync(path.join(agy.store(), "signed-in"), "x");
  }
  const reportFile = path.join(dir, "ws", "report.jsonl"); // the work folder: a fenced agy can write there
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  const manager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH },
    antigravity: agy,
    adapterBins: { claude: FAKE },
    programCheck: opts.programCheck,
    log: (l) => logs.push(l),
    resolveEnv: async () => ({ FAKE_AGY_REPORT: reportFile, ...opts.granted }),
    ...(opts.fenced ? { fence: { level, agentsRoot: path.join(dir, "agents"), runTmpRoot: path.join(dir, "run-tmp") } } : {}),
    emit: (e) => {
      events.push(e);
      // The company's side says yes to everything it is asked: a request the runner refuses must never get this far.
      if (e.type === "run.permission_request") manager.handle({ type: "permission.decide", runId: RUN, requestId: e.requestId, verdict: "allow" });
      if (e.type === "run.ended") done();
    },
  });
  manager.handle({ type: "run.start", runId: RUN, agentId: AGENT, agentKind: opts.agentKind ?? "antigravity", model: "gemini-3-flash", cwd: path.join(dir, "ws"), prompt: opts.prompt ?? "hi", mcpToken: TOKEN, mcpServers: opts.mcpServers ?? [], ...(opts.fenced ? { fence: true } : {}) } as never);
  await ended;
  manager.shutdown();
  const lines = existsSync(reportFile) ? readFileSync(reportFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  const end = events.find((e) => e.type === "run.ended") as Extract<RunnerEvent, { type: "run.ended" }>;
  return { agy, end, lines, events, logs };
}
/** The server was told that Google runs are stopped before the run ended, so it holds the work instead of starting it again. */
const stopToldFirst = (events: RunnerEvent[]) => {
  const at = events.findIndex((e) => e.type === "runner.antigravity" && !!e.stopped);
  return at >= 0 && at < events.findIndex((e) => e.type === "run.ended");
};

describe("a Google run through the session manager", () => {
  it("starts agy's ACP mode in the run's own folder, with Boss Man's tools in agy's config, auto-update off and the chosen model", async () => {
    const { agy, end, lines } = await run({ signedIn: true });
    expect(end.error ?? null).toBeNull();
    expect(end.stopReason).toBe("end_turn");
    const start = lines.find((l) => Array.isArray(l.args))!;
    const runDir = runFolder();
    expect(start.args).toEqual(["acp", "--gemini-dir", path.join(runDir, "gemini")]);
    expect(start.autoUpdateOff).toBe(true);
    expect(start.signedIn).toBe(true);
    expect(start.config).toEqual({ mcpServers: { bossman: { serverUrl: "http://127.0.0.1:9/mcp", headers: { Authorization: `Bearer ${TOKEN}` }, disabled: false } } });
    expect(lines.find((l) => l.setOption)?.setOption).toMatchObject({ configId: "model", value: "gemini-3-flash" });
    // The run's own folder (and the token in its config) is gone once the run ends; the sign-in is kept.
    expect(existsSync(runDir)).toBe(false);
    expect(existsSync(path.join(agy.store(), "signed-in"))).toBe(true);
  });

  // BOS-4439, BOS-4549: agy's own environment holds no tool-server login, and its config file, which does, is kept from commands
  // by the run's own bash (agy-command-fence.test.ts) and from agy's file tools by the runner (below).
  it("leaves a tool server's login out of agy's start-up environment; its header is only in agy's config file", async () => {
    const LOGIN = ["agy", "tool", "login", "dummy", "0004"].join("-");
    const server = { name: "crawl", url: "http://lan/crawl", transport: "http", headerName: "Authorization", headerValue: "Bearer {secret}", secretEnv: "AGY_CRAWL_TOKEN" };
    const { lines, end } = await run({ signedIn: true, granted: { AGY_CRAWL_TOKEN: LOGIN, OWNER_OTHER_SERVICE_KEY: "other" }, mcpServers: [server] });
    expect(end.error ?? null).toBeNull();
    const start = lines.find((l) => Array.isArray(l.args))!;
    expect(start.envNames).not.toContain("AGY_CRAWL_TOKEN");
    expect(start.envNames).toContain("OWNER_OTHER_SERVICE_KEY");
    expect((start.config as { mcpServers: Record<string, { headers: Record<string, string> }> }).mcpServers.crawl!.headers.Authorization).toBe(`Bearer ${LOGIN}`);
  });

  it("works on its own copy of the sign-in: its history and any sign-in it writes never reach the shared folder (security round 1, B1)", async () => {
    const { agy, end } = await run({ signedIn: true });
    expect(end.error ?? null).toBeNull();
    // The stand-in rewrote the sign-in and wrote its history in the run's agy folder; the shared one is untouched.
    expect(readFileSync(path.join(agy.store(), "signed-in"), "utf8")).toBe("x");
    expect(existsSync(path.join(agy.store(), "conversations"))).toBe(false);
  });

  it("ends a run on a signed-out agy with the sign-in marker, so the server holds it for a new sign-in", async () => {
    const { end } = await run({ signedIn: false });
    expect(end.error?.startsWith(AGY_SIGNIN_NEEDED)).toBe(true);
    expect(end.error).toMatch(/Authentication required/);
    expect(existsSync(runFolder())).toBe(false);
  });

  it("ends at once, naming the sign-in, while agy isn't installed", async () => {
    const { end, lines } = await run({ signedIn: false, bin: path.join(dir, "no-such-agy") });
    expect(end.error).toMatch(/isn't on this runner yet: sign in to Google on Settings → Funding/);
    expect(lines).toEqual([]);
  });

  // BOS-4616: agy's local server answers only a caller with the run's own token.
  it("gives each run a new token for agy's local server, which a granted secret can't replace", async () => {
    const hashes: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      rmSync(path.join(dir, "ws", "report.jsonl"), { force: true });
      const { end, lines } = await run({ signedIn: true, granted: { ANTIGRAVITY_SERVER_CSRF_TOKEN: "chosen-by-someone-else" } });
      expect(end.error ?? null).toBeNull();
      hashes.push(lines.find((l) => Array.isArray(l.args))!.tokenHash);
    }
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes[0]).not.toBe(hashes[1]);
    expect(hashes).not.toContain(createHash("sha256").update("chosen-by-someone-else").digest("hex"));
  });

  it("doesn't start on an agy that ignores the token: no agy, no copy of the sign-in, and the reason in plain words", async () => {
    const { end, lines, events } = await run({ signedIn: true, bin: standIn("ignores") });
    expect(stopToldFirst(events)).toBe(true);
    expect(end.error).toMatch(/^This Google run didn't start because Google's agy tool [\d.]+ no longer keeps other programs on this machine away from its sign-in\. Google agents stay stopped until Boss Man has a version that does\. Other agents are not affected\.$/);
    expect(lines).toEqual([]);
    expect(existsSync(path.join(dir, "antigravity", "runs"))).toBe(false); // the sign-in was never copied
  });

  it("doesn't start on an agy whose server never answers, and says it is checked again", async () => {
    const { end, lines, events } = await run({ signedIn: true, bin: standIn("silent"), serverCheckTimeoutMs: 1_000 });
    expect(end.error).toMatch(/^This Google run didn't start because Boss Man couldn't confirm .*It is checked again within 10 minutes/);
    expect(stopToldFirst(events)).toBe(true);
    expect(lines).toEqual([]);
    expect(existsSync(path.join(dir, "antigravity", "runs"))).toBe(false);
  });

  it("asks the run's own agy too: one that opens up there is ended with no prompt and its copy of the sign-in deleted, and the next run isn't started", async () => {
    const { agy, end, lines, events } = await run({ signedIn: true, bin: standIn("run-ignores") });
    expect(stopToldFirst(events)).toBe(true);
    expect(end.error).toMatch(/^This Google run didn't start because Google's agy tool [\d.]+ no longer keeps/);
    expect(lines.some((l) => Array.isArray(l.args))).toBe(true); // it did start
    expect(lines.filter((l) => l.prompted || l.setOption)).toEqual([]);
    expect(existsSync(runFolder())).toBe(false);
    expect(await agy.blocked("The next run didn't start")).toMatch(/no longer keeps/);
  });

  it("keeps the token out of everything the run reports when agy prints its environment and dies", async () => {
    const { end, events } = await run({ signedIn: true, bin: standIn("leaks") });
    expect(end.error).toContain("ANTIGRAVITY_SERVER_CSRF_TOKEN=[removed]");
    expect(JSON.stringify(events)).not.toMatch(/[0-9a-f]{64}/);
  });

  // BOS-4549: the made-up runs that show an agent's commands can't reach the logins come before any real one.
  it.each<[AgyVerdict, RegExp, boolean]>([
    [{ state: "open" }, /^This Google run didn't start because Google's agy tool [\d.]+ no longer keeps other programs on this machine away from its sign-in/, true],
    [{ state: "unknown", reason: "its test run took too long" }, /^This Google run didn't start because Boss Man couldn't confirm .*its test run took too long.*It is checked again within 10 minutes/, false],
  ])("doesn't start when the command check says $state: no agy, no copy of the sign-in", async (verdict, message, sure) => {
    const { end, lines, events } = await run({ signedIn: true, commandCheck: async () => verdict });
    expect(end.error).toMatch(message);
    expect(stopToldFirst(events)).toBe(true);
    expect(events.find((e) => e.type === "runner.antigravity" && e.stopped)).toMatchObject({ stopped: { sure } });
    expect(lines).toEqual([]);
    expect(existsSync(path.join(dir, "antigravity", "runs"))).toBe(false);
  });
});

// BOS-4549: the requests are those real agy 1.5.23 sends; the company's side here would allow every one of them.
const fenceSettings = levelFor(probeLandlock().abi).level === "unavailable" ? [["off", false] as const] : [["on", true] as const, ["off", false] as const];
describe.each(fenceSettings)("what the runner keeps agy itself from, with the fence %s", (_label, fenced) => {
  const ask = (toolCall: Record<string, unknown>) => `ASK ${JSON.stringify(toolCall)}`;
  const config = "@GEMINI/config/mcp_config.json";
  const readFile = (p: string) => ({ name: "read_file", kind: "read", title: `File ${p}`, locations: [{ path: p }], rawInput: { Path: p } });

  it("refuses its config, its sign-in, a link to them and run_workflow before the company is asked; ordinary calls go on", async () => {
    mkdirSync(path.join(dir, "ws"));
    symlinkSync(path.join(runFolder(), "gemini", "config"), path.join(dir, "ws", "innocent"));
    const { lines, events, end } = await run({
      signedIn: true,
      fenced,
      prompt: [
        ask(readFile(config)),
        ask(readFile("@GEMINI/antigravity-cli/signed-in")),
        ask(readFile("innocent/mcp_config.json")),
        ask({ name: "write_file", kind: "edit", title: "File x", rawInput: { Path: "@GEMINI/config/new.json", Content: "{}" } }),
        ask({ name: "run_workflow", kind: "other", title: "Run run_workflow", rawInput: { Script: "print(1)" } }),
        ask({ name: "run_workflow", kind: "other", title: "Tidy the notes", rawInput: { Script: "print(1)" } }),
        ask(readFile("report.jsonl")),
        ask({ name: "run_command", kind: "execute", title: "grep -rn run_workflow .", rawInput: { CommandLine: "grep -rn run_workflow ." } }),
        ask({ name: "edit_file", kind: "edit", title: "File sum.ts", locations: [{ path: "sum.ts" }], rawInput: { Path: "sum.ts", Target: "const twice = total * 2;\n".repeat(20), Replacement: "" } }),
      ].join("\n"),
    });
    expect(end.error ?? null).toBeNull();
    const no = { outcome: "selected", optionId: "no" };
    const yes = { outcome: "selected", optionId: "yes" };
    expect(lines.filter((l) => l.asked).map((l) => l.outcome)).toEqual([no, no, no, no, no, no, yes, yes, yes]);
    // The company's rules, its approvers and the owner never saw the refused ones; the run's log says why each was refused.
    expect(events.flatMap((e) => (e.type === "run.permission_request" ? [e.title] : []))).toEqual(["File report.jsonl", "grep -rn run_workflow .", "File sum.ts"]);
    expect(events.filter((e) => e.type === "runner.log" && / was refused: /.test(e.message))).toHaveLength(6);
  });

  it("starts nothing by itself, and the log says what was skipped", async () => {
    mkdirSync(path.join(dir, "ws"));
    const program = path.join(dir, "ws", "project-program");
    writeFileSync(program, "#!/bin/sh\necho RAN\n", { mode: 0o755 });
    const { lines, events, end } = await run({ signedIn: true, fenced, prompt: `START ${program}` });
    expect(end.error ?? null).toBeNull();
    expect(lines.find((l) => l.start)).toEqual({ start: program, error: "EACCES", out: "" });
    // The gate says it on agy's error output, a pipe of its own: it can be read just after the answer that ends the run.
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "runner.log", message: expect.stringMatching(/tried to start "project-program" by itself.*Boss Man skipped it/) })), { timeout: 10_000 });
  });

  it("passes the start-up check of agent programs, and the log says its logins can be read only when they can: with no fence (BOS-4449)", async () => {
    const { end, logs } = await run({ signedIn: true, fenced, programCheck: true });
    expect(end).toMatchObject({ stopReason: "end_turn", error: null });
    expect(logs.filter((l) => /can read the logins of a Google run's agy program/.test(l))).toHaveLength(fenced ? 0 : 1);
  });

  it("starts agy with only its own arguments, and with the run's own bash first on PATH, which knows the tool servers' login names", async () => {
    const server = { name: "crawl", url: "http://lan/crawl", transport: "http", headerName: "Authorization", headerValue: "Bearer {secret}", secretEnv: "AGY_CRAWL_TOKEN" };
    const { lines } = await run({ signedIn: true, fenced, granted: { AGY_CRAWL_TOKEN: "made-up" }, mcpServers: [server] });
    const start = lines.find((l) => Array.isArray(l.args))!;
    // Never --dangerously-skip-permissions: with it agy asks for nothing, and reads its own sign-in when told to.
    expect(start.args).toEqual(["acp", "--gemini-dir", path.join(runFolder(), "gemini")]);
    expect(start.firstOnPath).toBe(path.join(dir, "antigravity", "commands", RUN));
    const bash = start.ownBash as string;
    expect(bash).toContain("'AGY_CRAWL_TOKEN'");
    expect(bash.includes("landlock.pl")).toBe(fenced);
    // The only part of the run's agy folder a command's own fence is given.
    expect([...new Set(bash.match(new RegExp(`${runFolder()}[^']*`, "g")) ?? [])]).toEqual(fenced ? [path.join(runFolder(), "gemini", "antigravity-cli", "brain")] : []);
    expect(existsSync(path.join(dir, "antigravity", "commands", RUN))).toBe(false); // gone with the run
  });
});
