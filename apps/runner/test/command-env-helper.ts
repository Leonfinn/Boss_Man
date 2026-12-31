// Shared by command-env-claude/codex/opencode.test.ts (BOS-4439): starts one run of a stand-in agent program (fake-command-acp.mjs)
// that has a tool server and the model logins of its kind, lets it run one command, and returns what the command could read.
// Names only: the dummy values never reach a log or an assertion message.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-command-acp.mjs");
// Joined, so no key-shaped line shows up for the secret scans (BOS-1932).
export const TOOL_VALUE = ["tool", "login", "dummy", "value", "0001"].join("-");
export const OTHER_NAME = "OWNER_OTHER_SERVICE_KEY";
export const OTHER_VALUE = ["other", "key", "dummy", "0002"].join("-");

// The model logins each kind holds, as granted names with dummy values. SYNTHETIC_API_KEY is left out: a run that has it fetches a model list.
const MODEL_NAMES: Record<string, string[]> = {
  claude: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  opencode: ["OPENROUTER_API_KEY", "OLLAMA_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENCODE_CONFIG_CONTENT"],
};

export type Probe = {
  own: { toolName: boolean; toolValue: boolean; model: string[]; kept: string[] };
  chain: Array<{ depth: number; program: boolean; readable: boolean; toolName?: boolean; toolValue?: boolean; model?: string[] }>;
  files: string[];
};
export type Dump = { kind: string; params: { mcpServers: Array<{ name: string; headers?: Array<{ name: string; value: string }> }> }; claudeConfig: { mcpServers: Record<string, { headers: Record<string, string> }> } | null; configFileDuringRun: boolean | null; ran: boolean | null; status: number | null };

/** The checks every harness shares: the tool login is nowhere a command can read, and everything else still reaches it. */
export function expectToolLoginHidden(r: Awaited<ReturnType<typeof runStandIn>>) {
  expect(r.error).toBeNull();
  expect(r.dump.status).toBe(0);
  const p = r.probe!;
  // In the command's own environment, by name and by value.
  expect(p.own.toolName, `${r.toolSecret} in a command's env`).toBe(false);
  expect(p.own.toolValue, "the tool login's value in a command's env").toBe(false);
  // In /proc/<pid>/environ of every parent up to the agent program (the next one up is the test runner, not part of the run).
  expect(p.chain.some((c) => c.program), "the chain reached the agent program").toBe(true);
  for (const c of p.chain) {
    if (!c.readable) continue;
    expect(c.toolName, `${r.toolSecret} in /proc environ at depth ${c.depth}${c.program ? " (the program)" : ""}`).toBe(false);
    expect(c.toolValue, `the tool login's value in /proc environ at depth ${c.depth}`).toBe(false);
  }
  // In a file under the run's folder or home.
  expect(p.files, "files holding the tool login").toEqual([]);
  // Every other granted variable still reaches the command exactly as before.
  expect(p.own.kept).toEqual([OTHER_NAME]);
  // The tool still works: the program was handed the login as a header, from the runner's own copy of the secret.
  const header = r.dump.claudeConfig ? r.dump.claudeConfig.mcpServers.crawl?.headers.Authorization : r.dump.params.mcpServers.find((s) => s.name === "crawl")?.headers?.find((h) => h.name === "Authorization")?.value;
  expect(header === `Bearer ${TOOL_VALUE}`, "the tool server's header carries the login").toBe(true);
}

export async function runStandIn(kind: "claude" | "codex" | "opencode", opts: { toolSecret?: string; servers?: string[] } = {}) {
  const toolSecret = opts.toolSecret ?? "CRAWL_TEST_TOKEN";
  const folder = mkdtempSync(path.join(tmpdir(), "bm-cmdenv-"));
  const home = path.join(folder, "home");
  const cwd = path.join(folder, "work");
  mkdirSync(home, { recursive: true });
  const dumpFile = path.join(folder, "dump.json");
  const specFile = path.join(folder, "spec.json");
  const outFile = path.join(folder, "probe.json");
  const modelNames = MODEL_NAMES[kind]!;
  const roots = [cwd, home];
  writeFileSync(specFile, JSON.stringify({ out: outFile, toolName: toolSecret, toolValue: TOOL_VALUE, modelNames, keepNames: [OTHER_NAME], roots, adapterPid: 0 }));
  const granted: Record<string, string> = { DUMP: dumpFile, SPEC: specFile, FAKE_KIND: kind, [toolSecret]: TOOL_VALUE, [OTHER_NAME]: OTHER_VALUE };
  for (const n of modelNames) granted[n] = n === "OPENCODE_CONFIG_CONTENT" ? "{}" : `${n.toLowerCase()}-dummy`;
  const events: RunnerEvent[] = [];
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  const manager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH, HOME: home },
    adapterBins: { [kind]: fake },
    resolveEnv: async () => granted,
    log: () => {},
    emit: (e) => (events.push(e), e.type === "run.ended" && done()),
  });
  const servers = (opts.servers ?? ["crawl"]).map((name) => ({ name, url: `http://lan/${name}`, transport: "http", headerName: "Authorization", headerValue: "Bearer {secret}", secretEnv: toolSecret }));
  manager.handle({ type: "run.start", runId: "r1", agentId: "a1", agentKind: kind, model: null, cwd, prompt: "hi", mcpToken: "t", mcpServers: servers } as never);
  await ended;
  manager.shutdown();
  const end = events.find((e) => e.type === "run.ended") as { error?: string } | undefined;
  const read = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
  // A run that ended before the program wrote its record leaves no file: the run's own error is then the answer.
  if (!existsSync(dumpFile)) throw new Error(`the stand-in program never wrote its record; the run ended with: ${end?.error ?? "no error"}`);
  const dump = read<Dump>(dumpFile);
  const probe = dump.ran ? read<Probe>(outFile) : null;
  return { events, error: end?.error ?? null, dump, probe, modelNames, toolSecret };
}
