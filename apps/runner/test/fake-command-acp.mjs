#!/usr/bin/env node
// A stand-in agent program for the "commands see no login" tests (BOS-4439). FAKE_KIND picks the harness it plays: claude,
// codex or opencode. At session/new it records what the runner handed over (session set-up, or Claude's private config file);
// at session/prompt it runs one command the way that harness runs commands, and the command writes what it could read:
//   opencode: through $SHELL (the runner points that at its wrapper), like OpenCode;
//   codex:    with the variables named in CODEX_CONFIG's shell_environment_policy.exclude left out, like Codex;
//   claude:   with its own environment, like Claude Code (it passes none of its model logins on, so those names are left out).
// DUMP: where the record goes. SPEC: the probe's spec file. No value is ever printed.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const here = path.dirname(fileURLToPath(import.meta.url));
const dump = { kind: process.env.FAKE_KIND, params: null, claudeConfig: null, configFileDuringRun: null, ran: null, status: null };
const save = () => writeFileSync(process.env.DUMP, JSON.stringify(dump));
const without = (env, names) => Object.fromEntries(Object.entries(env).filter(([k]) => !names.includes(k)));

function runCommand() {
  const spec = JSON.parse(readFileSync(process.env.SPEC, "utf8"));
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(here, "command-probe.mjs"))} ${JSON.stringify(process.env.SPEC)}`;
  writeFileSync(process.env.SPEC, JSON.stringify({ ...spec, adapterPid: process.pid }));
  let r;
  if (process.env.FAKE_KIND === "opencode") r = spawnSync(process.env.SHELL ?? "/bin/sh", ["-c", command], { env: process.env });
  else if (process.env.FAKE_KIND === "codex") {
    const exclude = JSON.parse(process.env.CODEX_CONFIG ?? "{}").shell_environment_policy?.exclude ?? [];
    r = spawnSync("/bin/sh", ["-c", command], { env: without(process.env, exclude) });
  } else r = spawnSync("/bin/sh", ["-c", command], { env: without(process.env, ["CLAUDE_CODE_OAUTH_TOKEN"]) });
  dump.ran = true;
  dump.status = r.status;
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { mcpCapabilities: { http: true, sse: true } } } });
  else if (msg.method === "session/new") {
    dump.params = msg.params;
    const file = msg.params._meta?.claudeCode?.options?.extraArgs?.["mcp-config"];
    if (file) dump.claudeConfig = JSON.parse(readFileSync(file, "utf8"));
    dump.configFile = file ?? null;
    save();
    send({ id: msg.id, result: { sessionId: "s1", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    dump.configFileDuringRun = dump.configFile ? existsSync(dump.configFile) : null;
    runCommand();
    save();
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
