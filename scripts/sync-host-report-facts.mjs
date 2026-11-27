#!/usr/bin/env node
// BOS-2890: keep the "This host" report's facts in ONE piece. scripts/host-deployer.sh (what root runs) and
// scripts/host-report.sh (the reporter that runs without root) each hold the same block, from the "BOS-419" note to the
// "DEPLOYER_FACTS_END" line. Change it in the deployer, run this, and commit both; a test (scripts/host-report.test.sh)
// fails when the two copies differ.
//
//   node scripts/sync-host-report-facts.mjs          copy the deployer's block into host-report.sh
//   node scripts/sync-host-report-facts.mjs --check  exit 1 and print what differs, change nothing
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const deployer = path.join(root, "scripts", "host-deployer.sh");
const report = path.join(root, "scripts", "host-report.sh");
const START = /^# BOS-419 \(DR-008, DR-023, DR-024\): more allowlisted host facts/;
const END = /^# DEPLOYER_FACTS_END/;

/** The block between START and END (both lines included), or null when the markers are missing. */
export function factsBlock(text, file) {
  const lines = text.split("\n");
  const a = lines.findIndex((l) => START.test(l));
  const b = lines.findIndex((l) => END.test(l));
  if (a < 0 || b < a) throw new Error(`${file}: the BOS-419 note and a DEPLOYER_FACTS_END line after it are needed, one each`);
  return lines.slice(a, b + 1).join("\n");
}

// Run as a script only: the sync test imports factsBlock from here (BOS-2890), and importing must write nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
const check = process.argv.includes("--check");
const dep = readFileSync(deployer, "utf8");
const rep = readFileSync(report, "utf8");
const want = factsBlock(dep, "host-deployer.sh");
const have = factsBlock(rep, "host-report.sh");
if (want === have) {
  if (!check) console.log("sync-host-report-facts: the two copies are already the same.");
  process.exit(0);
}
if (check) {
  const w = want.split("\n"), h = have.split("\n");
  let i = 0;
  while (i < w.length && i < h.length && w[i] === h[i]) i++;
  console.error(`sync-host-report-facts: the facts differ at line ${i + 1} of the block.\n  host-deployer.sh: ${w[i] ?? "(end)"}\n  host-report.sh:   ${h[i] ?? "(end)"}\nRun: node scripts/sync-host-report-facts.mjs`);
  process.exit(1);
}
writeFileSync(report, rep.replace(have, want));
console.log("sync-host-report-facts: host-report.sh now holds the deployer's facts block.");
}

