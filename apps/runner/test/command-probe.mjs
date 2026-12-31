#!/usr/bin/env node
// What an agent's command can read about a login (BOS-4439). Run as a command by fake-command-acp.mjs. argv[2] is a spec file
// (outside every folder the scan reads): { out, adapterPid, toolName, toolValue, modelNames, keepNames, roots }.
// It writes names only to `out`: which login names its environment holds, for itself and each parent up to the program the
// command came from (/proc/<pid>/environ, or "refused"), and which files under `roots` hold the dummy tool login (relative paths).
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));
const names = (envText) => envText.split("\0").filter(Boolean).map((l) => l.slice(0, l.indexOf("=") < 0 ? undefined : l.indexOf("=")));
const view = (envText) => {
  const have = new Set(names(envText));
  return { toolName: have.has(spec.toolName), toolValue: envText.includes(spec.toolValue), model: spec.modelNames.filter((n) => have.has(n)), kept: spec.keepNames.filter((n) => have.has(n)) };
};
const own = view(Object.entries(process.env).map(([k, v]) => `${k}=${v}`).join("\0"));
const parentOf = (pid) => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
};
const chain = [];
for (let pid = process.pid, depth = 0; pid > 1 && depth < 16; pid = parentOf(pid), depth++) {
  let entry;
  try {
    entry = { depth, program: pid === spec.adapterPid, readable: true, ...view(readFileSync(`/proc/${pid}/environ`, "latin1")) };
  } catch {
    entry = { depth, program: pid === spec.adapterPid, readable: false };
  }
  chain.push(entry);
  // The program the command came from is the top of what this test owns: above it is the test runner itself.
  if (pid === spec.adapterPid || !entry.readable) break;
}
const files = [];
const walk = (dir, root) => {
  let list;
  try {
    list = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of list) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, root);
    else if (e.isFile() && lstatSync(p).size < 5_000_000) {
      try {
        if (readFileSync(p, "latin1").includes(spec.toolValue)) files.push(path.relative(root, p));
      } catch {
        // an unreadable file can't be read by the command either
      }
    }
  }
};
for (const root of spec.roots) walk(root, root);
writeFileSync(spec.out, JSON.stringify({ own, chain, files }));
