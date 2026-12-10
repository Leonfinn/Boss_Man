#!/usr/bin/env node
// A stand-in for `opencode acp`: records its argv, the config it was given and the model it was told to use.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
// The runner asks `opencode --version` to pick the permission shape (BOS-3540): answer as the pinned 2.x would.
if (process.argv.slice(2).includes("--version")) {
  process.stdout.write("v2.4.4\n");
  process.exit(0);
}
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const dump = { argv: process.argv.slice(2), config: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "null"), autoupdateOff: process.env.OPENCODE_DISABLE_AUTOUPDATE, browserArgs: process.env.AGENT_BROWSER_ARGS ?? null, runnerOnly: process.env.SOME_RUNNER_ONLY_SETTING ?? null, model: null, effort: null, mcpServers: null, skillText: null };
// BOS-4044: whether OpenCode's config folder could be written when this program started (null: no such folder yet).
try {
  // Like OpenCode: $XDG_CONFIG_HOME, or ~/.config when it isn't set.
  dump.configHomeWritable = (statSync(path.join(process.env.XDG_CONFIG_HOME ?? path.join(process.env.HOME ?? "/nonexistent", ".config"), "opencode")).mode & 0o222) !== 0;
} catch {
  dump.configHomeWritable = null;
}
// BOS-2264: what a real OpenCode would find in the config's skills.paths: the named skill's SKILL.md, read while the run is live.
try {
  const folder = dump.config?.skills?.paths?.[0];
  if (folder && process.env.FAKE_SKILL) dump.skillText = readFileSync(path.join(folder, process.env.FAKE_SKILL, "SKILL.md"), "utf8");
} catch {
  dump.skillText = "unreadable";
}
// Like OpenCode, the effort option lists the current model's variants.
const options = [
  { id: "model", name: "Model", category: "model", currentValue: "a/one", options: [{ value: "a/one", name: "One" }, { value: "b/two", name: "Two" }, ...(process.env.FAKE_MODELS ? JSON.parse(process.env.FAKE_MODELS).map((v) => ({ value: v, name: v })) : [])] },
  { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
];
const save = () => writeFileSync(process.env.DUMP, JSON.stringify(dump));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: "opencode-login" }], agentCapabilities: { mcpCapabilities: JSON.parse(process.env.MCP_CAPS ?? "{}") } } });
  else if (msg.method === "session/new") (dump.mcpServers = msg.params.mcpServers), send({ id: msg.id, result: { sessionId: "s1", configOptions: options } });
  else if (msg.method === "session/set_config_option") (dump[msg.params.configId === "effort" ? "effort" : "model"] = msg.params.value), save(), send({ id: msg.id, result: { configOptions: options } });
  else if (msg.method === "session/prompt") {
    save();
    // BOS-3540: a 2.x OpenCode answers each prompt with the WHOLE turn's tokens (every model call summed), the shape
    // the runner must record. The test sets FAKE_PROMPT_USAGES to one entry per prompt; with none set it answers bare.
    const scripted = process.env.FAKE_PROMPT_USAGES ? JSON.parse(process.env.FAKE_PROMPT_USAGES) : null;
    const turn = scripted ? (scripted.shift() ?? null) : null;
    send({ id: msg.id, result: { stopReason: "end_turn", ...(turn ? { usage: turn } : {}) } });
  }
  else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
