// scripts/opencode-soak/job.mjs (BOS-4047): the hand-started soak job, run here against a stand-in for OpenCode that
// takes a set amount of memory and then waits. Run: node --test scripts/opencode-soak-job.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const job = path.join(path.dirname(fileURLToPath(import.meta.url)), "opencode-soak", "job.mjs");
const dir = mkdtempSync(path.join(tmpdir(), "soak-job-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// The stand-in program. Each start reads its turn from the file "modes" beside it ("settle,runaway": the last one
// repeats): settle takes 60 MB, runaway takes 600 MB, both BEFORE the first answer, so the soak's first reading
// sees it whatever the machine's speed. It writes the log lines and folders the job counts, and a real (small) snapshot.
const FAKE = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
if (process.argv[2] === "--version") { console.log("0.0.0-stand-in"); process.exit(0); }
const modes = fs.readFileSync(path.join(__dirname, "modes"), "utf8").trim().split(",");
const countFile = path.join(__dirname, "count");
const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0;
fs.writeFileSync(countFile, String(n + 1));
const mode = modes[Math.min(n, modes.length - 1)];
const log = path.join(process.env.XDG_DATA_HOME, "opencode", "log");
fs.mkdirSync(log, { recursive: true });
fs.writeFileSync(path.join(log, "made-up.log"), "INFO creating instance\\nINFO creating instance\\n" + (mode === "settle" ? "ERROR background dependency install failed\\n" : ""));
try { fs.mkdirSync(path.join(process.env.XDG_CONFIG_HOME, "opencode", "node_modules"), { recursive: true }); } catch {}
if (process.env.OPENCODE_AUTO_HEAP_SNAPSHOT) require("node:v8").writeHeapSnapshot(path.join(log, "heap-1-made-up.heapsnapshot"));
const hold = [];
for (let i = 0; i < (mode === "runaway" ? 600 : 60); i++) hold.push(Buffer.alloc(1048576, 1));
// Nothing below reads the array, so without this a garbage collection may free the memory before the first reading.
globalThis.hold = hold;
const answers = { initialize: { protocolVersion: 1 }, "session/new": { sessionId: "made-up-session" }, "session/prompt": { stopReason: "end_turn" } };
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id !== undefined && answers[m.method]) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: answers[m.method] }) + "\\n");
});
`;
function setUp(name, modes) {
  const d = path.join(dir, name);
  const bin = path.join(d, "bin", "opencode");
  mkdirSync(path.join(d, "bin"), { recursive: true });
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  writeFileSync(path.join(d, "bin", "modes"), modes);
  return { bin, out: path.join(d, "out"), report: path.join(d, "report.md") };
}
// A 400 MB stop: the settling stand-in (60 MB and the program itself) stays under it, the runaway (600 MB) passes it.
function run(part, at, extra = []) {
  const r = spawnSync(process.execPath, [job, part, "--bin", at.bin, "--out", at.out, "--report", at.report, "--ceiling-mb", "400", "--settle", "1", "--idle", "1", "--min-free-mb", "0", ...extra], { encoding: "utf8" });
  return { ...r, report: existsSync(at.report) ? readFileSync(at.report, "utf8") : "" };
}

test("fresh: stops at the first start that runs away, reads its snapshot, and leaves no folders or snapshots behind", () => {
  const at = setUp("fresh", "settle,runaway,settle");
  const r = run("fresh", at, ["--starts", "5"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.report, /\| 1 \| \d+ \| 0\.\d\d \| \d+ \| \d+ \| ran to the end \| node_modules \| 2 \| 1 \| written \|/);
  assert.match(r.report, /\| 2 \| \d+ \| 0\.\d\d \| \d+ \| \d+ \| stopped: memory passed the 400 MB ceiling \| node_modules \| 2 \| 0 \| written \|/);
  assert.doesNotMatch(r.stdout, /fresh-03/);
  assert.match(r.report, /\*\*Fresh starts: 2 starts made, 1 ran away \(passed the 400 MB stop\)\. Highest peak \d+ MB \(0\.\d\d GB\); 0 passed 14 GB\. Peaks in MB: \d+, \d+\.\*\*/);
  assert.match(r.report, /### Memory snapshot: start 2 \(fresh-02\), which ran away/);
  assert.match(r.report, /#### The \d+ classes holding the most/);
  assert.match(r.report, /### Start 2 \(fresh-02\): memory over time/);
  // The line GitHub shows on the run's page carries the same verdict.
  assert.match(r.stdout, /^::notice title=OpenCode soak fresh::Fresh starts: 2 starts made, 1 ran away/m);
  assert.match(r.stdout, /^::notice title=Memory snapshot \(fresh-02\)::.*JavaScript memory [\d.,]+ MB\. Biggest: /m);
  assert.deepEqual(readdirSync(at.out).filter((n) => /\.(data|home|cwd)$|heapsnapshot/.test(n)), []);
});

test("fresh: with no runaway every start is made and the verdict says none ran away", () => {
  const at = setUp("calm", "settle");
  const r = run("fresh", at, ["--starts", "2", "--no-snapshot"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.report, /\*\*Fresh starts: 2 starts made, 0 ran away/);
  assert.match(r.report, /Memory snapshots: off/);
  assert.match(r.report, /\| 2 \| \d+ \| 0\.\d\d \| \d+ \| \d+ \| ran to the end \| node_modules \| 2 \| 1 \| none \|/);
  assert.doesNotMatch(r.report, /### Memory snapshot:/);
});

test("left-out: the .opencode start, a half-installed pair and the second version each get a verdict with figures", () => {
  // In order: the .opencode start settles; the pair's first start is stopped mid-way and its second settles; the second version settles.
  const at = setUp("left-out", "settle,runaway,settle,settle");
  const r = run("left-out", at, ["--bin6", at.bin, "--half-starts", "1", "--v6-starts", "1", "--no-snapshot"]);
  assert.equal(r.status, 0, r.stderr);
  // Prepared as the runner prepares it: the config folder is closed, so the stand-in could add nothing to it.
  assert.match(r.report, /\*\*Repo with a \.opencode folder: not reproduced\. Peak \d+ MB \(0\.\d\d GB\) at \d+ s, 3 of 3 prompts done, ran to the end; OpenCode added to the \.opencode folder: nothing\./);
  assert.match(r.report, /\| 1 \| stopped: memory passed the 400 MB ceiling \(peak \d+ MB\) \| node_modules \| \d+ \| 0\.\d\d \| \d+ \| \d+ \| ran to the end \| node_modules \| none \|/);
  assert.match(r.report, /\*\*Half-installed config folder: not reproduced\. 1 of 1 first starts left a part-filled folder; second-start peaks in MB: \d+; 0 ran away\./);
  assert.match(r.report, /\*\*Fresh starts on the second version: 1 start made, 0 ran away/);
  assert.deepEqual(readdirSync(at.out).filter((n) => /\.(data|home|cwd)$/.test(n)), []);
});

test("long: a home is set up first, then the session runs to its time limit and the report gives memory over time", () => {
  const at = setUp("long", "settle");
  const r = run("long", at, ["--minutes", "0.05", "--no-snapshot"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.report, /- Setting up, try 1: peak \d+ MB at \d+ s, last \d+ MB, ran to the end; config folder after: node_modules\./);
  assert.match(r.report, /\| 0 \| \d+ \| \d+ \| \d+ \| 0 \|/);
  assert.match(r.report, /\*\*Long session: ran \d+ minutes \(0\.0 hours; 0\.05 asked\), \d+ turns, 0 model requests, (stopped: the 0\.05-minute limit|ran to the end)\. Peak \d+ MB/);
  assert.match(r.report, /It did not pass the stop\./);
});

test("overlap: the second program starts on the first one's home while the first is still going, each with half the stop", () => {
  // The first program settles; the second, started once the first has given a memory reading and the gap is over, runs away.
  const at = setUp("overlap", "settle,runaway");
  const r = run("overlap", at, ["--gap", "3", "--pairs", "1", "--no-snapshot"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.report, /Each is stopped at 200 MB \(0\.21 GB\)\*\*, half the stop/);
  // The first was still going when the second started (a figure, not "ended before"), and never passed the 150 MB mark.
  assert.match(r.report, /\| 1 \| first \| 0 \| \d+ \| \d+ \| 0\.\d\d \| \d+ \| never \| ran to the end \| node_modules \| 2 \| 1 \| none \|/);
  assert.match(r.report, /\| 1 \| second \| \d+ \| \| \d+ \| 0\.\d\d \| \d+ \| \d+ \| stopped: memory passed the 200 MB ceiling \| node_modules \| 2 \| 0 \| none \|/);
  assert.match(r.report, /\*\*Two starts on one fresh home, 3 s apart: 1 pair made, each program stopped at 200 MB \(0\.21 GB\)\. The first program ran away in 0, the second in 1\. First programs: MB when the second started: \d+; peaks in MB: \d+; 0 of the 0 that ran away passed 150 MB only after the second had started\. Second programs: peaks in MB: \d+\.\*\*/);
  assert.match(r.report, /### Pair 1, second program \(overlap-1-b\): memory over time, on its own clock/);
  assert.match(r.stdout, /^::notice title=OpenCode soak overlap::Two starts on one fresh home, 3 s apart: 1 pair made/m);
  assert.deepEqual(readdirSync(at.out).filter((n) => /\.(data|home|cwd)$/.test(n)), []);
});

test("refuses to run without a stop, or with a part it does not know", () => {
  const at = setUp("refuse", "settle");
  const noStop = spawnSync(process.execPath, [job, "fresh", "--bin", at.bin, "--out", at.out], { encoding: "utf8" });
  assert.equal(noStop.status, 2);
  assert.match(noStop.stderr, /--ceiling-mb is required/);
  assert.equal(spawnSync(process.execPath, [job, "everything", "--bin", at.bin, "--out", at.out, "--ceiling-mb", "400"], { encoding: "utf8" }).status, 2);
  assert.equal(existsSync(at.out), false);
});
