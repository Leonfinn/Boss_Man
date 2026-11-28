#!/usr/bin/env node
// BOS-2890: keep the "This host" report's facts in ONE piece. scripts/host-deployer.sh (what root runs) and
// scripts/host-report.sh (the reporter that runs without root) each hold the same block, from the "BOS-419" note to the
// "DEPLOYER_FACTS_END" line. Change it in the deployer, run this, and commit both; a test (scripts/host-report.test.sh)
// fails when the two copies differ.
//
// In the reporter the block sits where a one-line placeholder says so: a comment line that says
// "POS_LINE (a line the sync replaces with the deployer's block)." and names BOTH markers it stands for. So a scan of
// the file never takes part of an earlier copy for the block's start (the placeholder is what it replaces), and it
// never nests a copy inside a copy: run it twice and the file is unchanged.
//
//   node scripts/sync-host-report-facts.mjs          copy the deployer's block into host-report.sh
//   node scripts/sync-host-report-facts.mjs --check  exit 1 and say so, change nothing
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url"; // pathToFileURL: the run-as-a-script check below
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const deployer = path.join(root, "scripts", "host-deployer.sh");
const report = path.join(root, "scripts", "host-report.sh");
const START = /^# BOS-419 \(DR-008, DR-023, DR-024\): more allowlisted host facts/;
const END = /^# DEPLOYER_FACTS_END/;
const PLACEHOLDER = "POS_LINE";

/** The block between START and END (both lines included); throws when a marker is missing or in the wrong order. */
export function factsBlock(text, file) {
  const lines = text.split("\n");
  const a = lines.findIndex((l) => START.test(l));
  const b = lines.findIndex((l) => END.test(l));
  if (a < 0 || b < a) throw new Error(`${file}: the BOS-419 note and a DEPLOYER_FACTS_END line after it are needed, one each`);
  return lines.slice(a, b + 1).join("\n");
}

/** The reporter as it should be: the deployer's block right after its "# POS_LINE" line, which is kept as the place
 *  a later sync fills (so the file can be synced again and again, and a template can be put back). Throws when the
 *  placeholder, or the BOS-419 note that follows it, is not there. */
export function withBlock(reportText, block) {
  const lines = reportText.split("\n");
  const at = lines.findIndex((l) => l.startsWith(`# ${PLACEHOLDER}`));
  if (at < 0) throw new Error(`host-report.sh: needs one "# ${PLACEHOLDER}" line to put the facts block where it goes`);
  // What is there now: the block, when the line after the placeholder is its note; it runs to the line before the
  // reporter's own note ("The machine's own name and, for the folders ...").
  let have = 0;
  if (START.test(lines[at + 1] ?? "")) {
    let i = at + 1;
    while (i < lines.length && !lines[i].startsWith("# The machine's own name and, for the folders")) i++;
    have = i - (at + 1);
  }
  return [...lines.slice(0, at + 1), ...block.split("\n"), ...lines.slice(at + 1 + have)].join("\n");
}

// Run as a script only: the sync test imports these from here (BOS-2890), and importing must write nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = process.argv.includes("--check");
  const dep = readFileSync(deployer, "utf8");
  const rep = readFileSync(report, "utf8");
  const want = factsBlock(dep, "host-deployer.sh");
  const next = withBlock(rep, want);
  if (next === rep) {
    if (!check) console.log("sync-host-report-facts: the two copies are already the same.");
    process.exit(0);
  }
  if (check) {
    console.error("sync-host-report-facts: host-report.sh does not hold the deployer's facts block.\nRun: node scripts/sync-host-report-facts.mjs");
    process.exit(1);
  }
  writeFileSync(report, next);
  console.log("sync-host-report-facts: host-report.sh now holds the deployer's facts block.");
}
