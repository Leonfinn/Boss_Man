#!/usr/bin/env node
// BOS-4404: a stand-in ACP adapter that answers initialize and then never answers session/new, as a start stuck in
// session open looks from the runner.
import readline from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} } });
  // session/new and anything else: no answer, ever.
});
