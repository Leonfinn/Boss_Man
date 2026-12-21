#!/usr/bin/env node
// The soak job for a machine with room (BOS-4047): the unprepared first starts BOS-4037 could not let run on the
// 9 GB company runner, each on a brand-new home, with a memory snapshot read on the spot. Started by hand from
// .github/workflows/opencode-soak.yml on a GitHub machine. NEVER on a company runner: one such start can fill it.
//
//   node job.mjs <fresh|left-out|long|overlap> --bin <opencode> --out <folder> --ceiling-mb <n> [options]
//
//   fresh      up to --starts unprepared starts, no prompt; stops at the first that runs away (passes the ceiling)
//   left-out   what BOS-4037 left out: a start in a repo that holds a .opencode folder, starts on a half-installed
//              config folder, and fresh starts on a second version (--bin6)
//   long       one long session of many small turns on a home an earlier start has set up
//   overlap    the shape of the 8 Dec kills: a start on a brand-new home, and a second start on the SAME home
//              --gap seconds later, while the first is still going. Each of the two is stopped at half the ceiling
//
// Options (defaults in brackets):
//   --ceiling-mb <n>      the soak's own stop: memory of all the run's processes, read every 2 seconds. Required
//   --limit-mb <n|auto>   hold each run in a memory limit of its own (sudo systemd-run --scope), so the kernel stops
//                         the program, not the machine, if the 2-second stop is too slow. auto: the machine's free
//                         memory less 400 MB, and the ceiling is lowered to fit under it. Proven by a self-test first
//   --starts <n>          fresh starts to make at most [20]
//   --no-snapshot         leave OPENCODE_AUTO_HEAP_SNAPSHOT off (writing a snapshot takes memory of its own)
//   --settle <seconds>    how long an idle start is watched [240]
//   --idle <seconds>      the wait before the prompts of the .opencode start [90]
//   --bin6 <opencode>     the second version, for left-out
//   --half-starts <n>     half-installed pairs [3];  --v6-starts <n>  starts on the second version [5]
//   --minutes <n>         length of the long session [250]
//   --gap <seconds>       overlap: how long after the first program is up the second starts [240];  --pairs <n> [3]
//   --min-free-mb <n>     passed to soak.mjs (its guard for a shared container; it does nothing on a plain machine)
//   --report <file>       also append the report (Markdown) to this file
//
// The report holds figures and class names only. A snapshot is read here with heap-summary.mjs and deleted; it and
// OpenCode's logs never leave the machine. MB are the soak's (1,048,576 bytes); GB are 1,000,000,000 bytes.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const part = process.argv[2];
const args = process.argv.slice(3);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const flag = (name) => args.includes(`--${name}`);
const num = (name, dflt) => Number(opt(name, dflt));
const fail = (text) => {
  console.error(`job: ${text}`);
  process.exit(2);
};

if (!["fresh", "left-out", "long", "overlap"].includes(part)) fail("name the part to run: fresh, left-out, long or overlap");
const bin = opt("bin");
if (!bin || !path.isAbsolute(bin) || !existsSync(bin)) fail("--bin must be the full path of an OpenCode program");
const bin6 = opt("bin6");
if (!opt("out")) fail("--out <folder> is required");
const out = path.resolve(opt("out"));
let ceiling = num("ceiling-mb", NaN);
if (!(ceiling > 0)) fail("--ceiling-mb is required: these are unprepared starts, which can pass 8 GB (read README.md first)");
const starts = num("starts", 20);
const settle = num("settle", 240);
const idle = num("idle", 90);
const minutes = num("minutes", 250);
const halfStarts = num("half-starts", 3);
const v6Starts = num("v6-starts", 5);
const gap = num("gap", 240);
const pairs = num("pairs", 3);
const snap = flag("no-snapshot") ? [] : ["--snapshot"];
const reportFile = opt("report");
mkdirSync(out, { recursive: true });

const say = (text = "") => {
  console.log(text);
  if (reportFile) appendFileSync(reportFile, `${text}\n`);
};
// One line a reader finds on the run's page on GitHub without opening the log.
const notice = (title, text) => console.log(`::notice title=${title}::${text.replace(/\s*\n\s*/g, " ")}`);
const fmt = (n) => Math.round(n).toLocaleString("en-GB");
const gb = (mb) => ((mb * 1048576) / 1e9).toFixed(2);
const clean = (s, n) => String(s).replace(/[^\x20-\x7e]/g, " ").replace(/\|/g, "/").slice(0, n);
const meminfo = (key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0) / 1024;
const diskFreeGb = () => {
  const s = statfsSync(out);
  return ((s.bavail * s.bsize) / 1e9).toFixed(1);
};

// ---- the limit ------------------------------------------------------------------------------------
let limitMb = 0;
if (opt("limit-mb") === "auto") {
  limitMb = Math.floor(meminfo("MemAvailable") - 400);
  if (ceiling > limitMb - 500) ceiling = limitMb - 500;
} else if (opt("limit-mb")) {
  limitMb = num("limit-mb");
  if (!(limitMb > ceiling)) fail("--limit-mb must be above --ceiling-mb");
}
// The command, held in a memory limit of its own: past it the kernel kills the biggest process inside (the program
// under test), and nothing outside. No swap inside, so the figures stay memory really in use.
function held(cmd, limit = limitMb) {
  if (!limit) return cmd;
  return ["sudo", "systemd-run", "--scope", "--quiet", "--collect", "-p", `MemoryMax=${limit}M`, "-p", "MemorySwapMax=0", `--uid=${process.getuid()}`, `--gid=${process.getgid()}`, "env", `PATH=${process.env.PATH}`, ...cmd];
}

say(`## OpenCode soak: ${part}`);
say();
say(`- Machine: ${os.cpus().length} CPUs, ${fmt(meminfo("MemTotal"))} MB of memory (${gb(meminfo("MemTotal"))} GB), ${fmt(meminfo("MemAvailable"))} MB free at the start, ${fmt(meminfo("SwapTotal"))} MB of swap; ${diskFreeGb()} GB of disk free.`);
const version = spawnSync(bin, ["--version"], { encoding: "utf8" });
say(`- OpenCode: ${clean((version.stdout ?? "").trim() || "version not read", 40)}${bin6 ? `; second version: ${clean((spawnSync(bin6, ["--version"], { encoding: "utf8" }).stdout ?? "").trim() || "version not read", 40)}` : ""}. Model: the soak's stand-in only.`);
if (ceiling < num("ceiling-mb")) {
  say(`- **The stop was lowered from ${fmt(num("ceiling-mb"))} to ${fmt(ceiling)} MB** (${gb(ceiling)} GB): the machine has no more to give.`);
  console.log(`::warning title=OpenCode soak stop lowered::The stop is ${Math.round(ceiling)} MB (${gb(ceiling)} GB), not the ${num("ceiling-mb")} MB asked for. The machine had ${Math.round(meminfo("MemAvailable"))} MB free.`);
}
if (limitMb) {
  // Proof that the limit holds before anything big starts: a program that takes 1.5 GB, held to 300 MB, must be killed.
  const hog = "const a=[];for(let i=0;i<1500;i++)a.push(Buffer.alloc(1048576,1));console.log('took 1500 MB and was not stopped')";
  const cmd = held([process.execPath, "-e", hog], 300);
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: "utf8" });
  const killed = r.signal === "SIGKILL" || r.status === 137;
  say(`- Stops: the soak stops a run at ${fmt(ceiling)} MB (${gb(ceiling)} GB); each run is also held in a limit of ${fmt(limitMb)} MB of its own (\`systemd-run --scope -p MemoryMax=${limitMb}M -p MemorySwapMax=0\`).`);
  say(`- Limit self-test: a program taking 1,500 MB inside a 300 MB limit ${killed ? "**was killed by the kernel** and this job carried on: a runaway here can only stop the program under test" : `**was not killed** (${clean(r.signal ?? `exit ${r.status}`, 20)}${r.error ? `, ${clean(r.error.message, 80)}` : ""}): the limit does not hold here, so nothing was run`}.`);
  if (!killed) {
    console.error(clean(r.stderr ?? "", 400));
    process.exit(1);
  }
} else {
  say(`- Stops: the soak stops a run at ${fmt(ceiling)} MB (${gb(ceiling)} GB). No limit of its own was asked for (--limit-mb).`);
}
say(`- Memory snapshots: ${snap.length ? "on (OPENCODE_AUTO_HEAP_SNAPSHOT): OpenCode writes one, at most once a minute, while it holds over 2 GB. Writing it takes memory too, so a peak here can be higher than without" : "off"}.`);
say();

// ---- one soak run, and what it left ---------------------------------------------------------------
function soakCmd(label, extra, program = bin, limit = limitMb) {
  const minFree = opt("min-free-mb") === undefined ? [] : ["--min-free-mb", opt("min-free-mb")];
  console.log(`== ${label} ${new Date().toISOString().slice(11, 19)}`);
  return held([process.execPath, path.join(here, "soak.mjs"), "--bin", program, "--out", out, "--label", label, ...minFree, ...extra.map(String)], limit);
}
const csvRows = (label) => {
  const csvFile = path.join(out, `${label}.csv`);
  return existsSync(csvFile) ? readFileSync(csvFile, "utf8").trim().split("\n").slice(1).map((l) => l.split(",").map(Number)) : [];
};
function soak(label, extra, program = bin) {
  const cmd = soakCmd(label, extra, program);
  return soakResult(label, spawnSync(cmd[0], cmd.slice(1), { stdio: ["ignore", "inherit", "inherit"] }));
}
// What a finished soak run left. `limit` and `stop` are the ones the run was given (overlap gives each program half).
function soakResult(label, run, limit = limitMb, stop = ceiling) {
  const csvFile = path.join(out, `${label}.csv`);
  const rows = csvRows(label);
  let peak = 0;
  let peakAt = 0;
  let last = 0;
  for (const r of rows) {
    if (r[5] > peak) [peak, peakAt] = [r[5], r[0]];
    if (r[5] > 0) last = r[5];
  }
  const sumFile = path.join(out, `${label}.summary.json`);
  const s = existsSync(sumFile) ? JSON.parse(readFileSync(sumFile, "utf8")) : null;
  // OpenCode's own log: how often it built its instance, and whether the install said it failed (BOS-4037: the
  // harmless starts logged the failure, the runaway logged nothing). Counted, never printed.
  const logDir = path.join(out, `${label}.data`, "opencode", "log");
  let creating = 0;
  let installFailed = 0;
  const snapshots = [];
  for (const name of existsSync(logDir) ? readdirSync(logDir) : []) {
    const p = path.join(logDir, name);
    if (name.endsWith(".heapsnapshot")) snapshots.push(p);
    else if (name.endsWith(".log")) {
      const text = readFileSync(p, "utf8");
      creating += text.split("creating instance").length - 1;
      installFailed += text.split("dependency install failed").length - 1;
    }
  }
  const limitKill = Boolean(s && !s.stopped && s.exited?.signal === "SIGKILL");
  const ended = !s
    ? `no result written (soak.mjs ended with ${clean(run.signal ?? `exit ${run.status}`, 20)})`
    : s.stopped
      ? `stopped: ${s.stopped}`
      : limitKill
        ? `killed by the kernel${limit ? ` at the ${fmt(limit)} MB limit` : ""}`
        : s.error
          ? `error: ${clean(s.error, 100)}`
          : s.exited
            ? `the program ended by itself (code ${s.exited.code ?? s.exited.signal})`
            : "ran to the end";
  const ranAway = /memory passed/.test(s?.stopped ?? "") || limitKill || (!s && peak > 0.8 * stop);
  // When the samples began, worked back from the last one, to place a snapshot on the run's clock.
  const began = rows.length ? statSync(csvFile).mtimeMs - rows.at(-1)[0] * 1000 : 0;
  return { label, s, rows, peak, peakAt, last, ended, ranAway, creating, installFailed, snapshots, began, config: s?.configFolder?.entries?.map((e) => clean(e, 30)).join(", ") || "empty" };
}
// Read each snapshot a run wrote, then delete it. Returns the Markdown for the report.
function readSnapshots(run, title) {
  let text = "";
  for (const file of run.snapshots) {
    const st = statSync(file);
    const r = spawnSync(process.execPath, [path.join(here, "heap-summary.mjs"), file], { encoding: "utf8", maxBuffer: 16 * 1048576 });
    text += `\n### Memory snapshot: ${title}\n\nWritten ${Math.round((st.mtimeMs - run.began) / 1000)} s into the run (the run's peak, ${fmt(run.peak)} MB, was at ${Math.round(run.peakAt)} s).\n\n`;
    if (r.status === 0) {
      text += `${r.stdout.replace(/^### .*\n/, "")}\n`;
      const top = [...r.stdout.matchAll(/^\| \d+ \| (.+?) \| [\d,]+ \| ([\d.,]+) \| ([\d.]+%) \|$/gm)].slice(0, 5).map((m) => `${m[1]} ${m[2]} MB (${m[3]})`);
      notice(`Memory snapshot (${run.label})`, `${title}: ${(st.size / 1048576).toFixed(0)} MB file, JavaScript memory ${/add up to \*\*([\d.,]+ MB)\*\*/.exec(r.stdout)?.[1] ?? "not read"}. Biggest: ${top.join("; ") || "none listed"}.`);
    } else {
      text += `The snapshot (${(st.size / 1048576).toFixed(0)} MB) could not be read: heap-summary.mjs ended with ${clean(r.signal ?? `exit ${r.status}`, 20)}.\n`;
      console.error(clean(r.stderr ?? "", 400));
    }
    rmSync(file, { force: true });
  }
  return text;
}
// A run's folders hold OpenCode's store, cache and logs: gigabytes on a 14 GB disk, and nothing a report needs.
function tidy(...labels) {
  for (const label of labels) {
    for (const ext of ["data", "home", "cwd"]) {
      const d = path.join(out, `${label}.${ext}`);
      try { chmodSync(path.join(d, "config", "opencode"), 0o755); } catch { /* not there, or open already */ }
      rmSync(d, { recursive: true, force: true });
    }
  }
}
// A run's memory over time, at most 30 lines.
function curve(run) {
  const rows = run.rows.filter((r) => r[5] > 0); // the reading after the stop is of nothing
  const step = Math.ceil(rows.length / 30);
  const lines = rows.filter((_, i) => i % step === 0 || i === rows.length - 1).map((r) => `| ${Math.round(r[0])} | ${fmt(r[3])} | ${fmt(r[5])} |`);
  return ["| Second | Biggest process MB | All processes MB |", "|---:|---:|---:|", ...lines].join("\n");
}
const START_HEAD = ["| Start | Peak MB | Peak GB | Peak at s | Last MB | Ended | Config folder after | \"creating instance\" lines | \"install failed\" lines | Snapshot |", "|---:|---:|---:|---:|---:|---|---|---:|---:|---|"];
const startRow = (n, r) => `| ${n} | ${fmt(r.peak)} | ${gb(r.peak)} | ${Math.round(r.peakAt)} | ${fmt(r.last)} | ${r.ended} | ${r.config} | ${r.creating} | ${r.installFailed} | ${r.snapshots.length ? "written" : "none"} |`;
const idleStart = ["--unprepared", "--turns", 0, "--settle", settle, "--minutes", 8];

// Unprepared idle starts, each on a brand-new home. Returns the runs; the snapshots it read go to `later`.
function freshStarts(prefix, count, program, later, { stopAtRunaway }) {
  const runs = [];
  let snapshotsRead = 0;
  for (const line of START_HEAD) say(line);
  for (let i = 1; i <= count; i++) {
    const label = `${prefix}-${String(i).padStart(2, "0")}`;
    const r = soak(label, [...idleStart, "--ceiling-mb", ceiling, ...snap], program);
    runs.push(r);
    say(startRow(i, r));
    // Every runaway's snapshot is read; of the starts that settled, the first two (they all look alike, and reading takes minutes).
    if (r.snapshots.length && (r.ranAway || snapshotsRead < 2)) {
      later.push(readSnapshots(r, `start ${i} (${label}), which ${r.ranAway ? "ran away" : "settled"}`));
      if (!r.ranAway) snapshotsRead++;
    }
    if (r.ranAway) later.push(`\n### Start ${i} (${label}): memory over time\n\n${curve(r)}\n`);
    tidy(label);
    if (r.ranAway && stopAtRunaway) break;
  }
  return runs;
}
function startsVerdict(name, runs) {
  const ran = runs.filter((r) => r.ranAway);
  const top = runs.reduce((a, r) => (r.peak > a.peak ? r : a), runs[0]);
  const over14 = runs.filter((r) => r.peak * 1048576 >= 14e9).length;
  const text = `${name}: ${runs.length} start${runs.length === 1 ? "" : "s"} made, ${ran.length} ran away (passed the ${fmt(ceiling)} MB stop${limitMb ? " or the limit" : ""}). Highest peak ${fmt(top.peak)} MB (${gb(top.peak)} GB); ${over14} passed 14 GB. Peaks in MB: ${runs.map((r) => Math.round(r.peak)).join(", ")}.`;
  say(`\n**${text}**`);
  notice(`OpenCode soak ${part}`, text);
  return ran.length;
}

// ---- the parts --------------------------------------------------------------------------------------
const later = [];
if (part === "fresh") {
  say(`### Fresh starts, no prompt (up to ${starts}; stops at the first that runs away)`);
  say();
  const runs = freshStarts("fresh", starts, bin, later, { stopAtRunaway: true });
  startsVerdict("Fresh starts", runs);
}

if (part === "left-out") {
  // 1. A start prepared as the runner prepares it (config folder closed), in a repo that holds a .opencode folder.
  say("### A start in a repo that holds a `.opencode` folder (config folder closed, as the runner has it)");
  say();
  const repo = path.join(out, "dotoc.cwd");
  mkdirSync(path.join(repo, ".opencode"), { recursive: true });
  writeFileSync(path.join(repo, ".opencode", ".gitkeep"), "");
  spawnSync("git", ["init", "-q", repo], { stdio: "inherit" });
  const d = soak("dotoc", ["--cwd", repo, "--idle", idle, "--turns", 3, "--steps", 2, "--bytes", 2000, "--settle", Math.min(60, settle), "--ceiling-mb", ceiling, "--minutes", 8, ...snap]);
  const leftInRepo = existsSync(path.join(repo, ".opencode")) ? readdirSync(path.join(repo, ".opencode")).filter((e) => e !== ".gitkeep").map((e) => clean(e, 30)) : [];
  for (const line of START_HEAD) say(line);
  say(startRow(1, d));
  const dProven = d.peak >= 1000 || leftInRepo.includes("node_modules");
  const dText = `Repo with a .opencode folder: ${dProven ? "proven" : "not reproduced"}. Peak ${fmt(d.peak)} MB (${gb(d.peak)} GB) at ${Math.round(d.peakAt)} s, ${d.s?.turnsDone ?? "?"} of 3 prompts done, ${d.ended}; OpenCode added to the .opencode folder: ${leftInRepo.join(", ") || "nothing"}. (The same start without the folder measured 568 MB in BOS-4044; the bar is 1,000 MB or a node_modules folder.)`;
  say(`\n**${dText}**`);
  notice("OpenCode soak left-out 1", dText);
  later.push(readSnapshots(d, "the start in a repo with a .opencode folder"));
  tidy("dotoc");

  // 2. A half-installed config folder: a first start stopped at 1,500 MB, in the middle of its install, then a
  //    second start on the home it left.
  say(`\n### Starts on a half-installed config folder (${halfStarts} pairs: a first start stopped at 1,500 MB, then a start on what it left)`);
  say();
  say("| Pair | First start ended | Config folder after it | Second start: peak MB | Peak GB | Peak at s | Last MB | Ended | Config folder after | Snapshot |");
  say("|---:|---|---|---:|---:|---:|---:|---|---|---|");
  const seconds = [];
  for (let i = 1; i <= halfStarts; i++) {
    const a = soak(`half-${i}-a`, ["--unprepared", "--turns", 0, "--settle", Math.min(60, settle), "--minutes", 3, "--ceiling-mb", Math.min(1500, ceiling)]);
    const b = soak(`half-${i}-b`, [...idleStart, "--home", path.join(out, `half-${i}-a.home`), "--ceiling-mb", ceiling, ...snap]);
    seconds.push({ ...b, half: a.config !== "empty" && /memory passed/.test(a.s?.stopped ?? "") });
    say(`| ${i} | ${a.ended} (peak ${fmt(a.peak)} MB) | ${a.config} | ${fmt(b.peak)} | ${gb(b.peak)} | ${Math.round(b.peakAt)} | ${fmt(b.last)} | ${b.ended} | ${b.config} | ${b.snapshots.length ? "written" : "none"} |`);
    if (i === 1 || b.ranAway) later.push(readSnapshots(b, `second start of pair ${i} (half-installed folder)`));
    if (b.ranAway) later.push(`\n### Half-installed pair ${i}, second start: memory over time\n\n${curve(b)}\n`);
    tidy(`half-${i}-a`, `half-${i}-b`);
  }
  const reallyHalf = seconds.filter((b) => b.half);
  const hProven = reallyHalf.some((b) => b.peak >= 1000);
  const hText = `Half-installed config folder: ${reallyHalf.length === 0 ? "not tested (no first start was stopped mid-install with something in the folder)" : hProven ? "proven" : "not reproduced"}. ${reallyHalf.length} of ${seconds.length} first starts left a part-filled folder; second-start peaks in MB: ${seconds.map((b) => Math.round(b.peak)).join(", ")}; ${seconds.filter((b) => b.ranAway).length} ran away. (A start that skips the install stays under 1,000 MB.)`;
  say(`\n**${hText}**`);
  notice("OpenCode soak left-out 2", hText);

  // 3. Fresh starts on the second version.
  say(`\n### Fresh starts on the second version (${v6Starts}, no prompt)`);
  say();
  if (!bin6 || !existsSync(bin6)) say("**Not run: no second program was given (--bin6).**");
  else {
    const runs = freshStarts("v6", v6Starts, bin6, later, { stopAtRunaway: false });
    startsVerdict("Fresh starts on the second version", runs);
  }
}

if (part === "long") {
  // A home an unprepared start has set up and handed back (BOS-4037's "set-up folder"): up to three tries.
  say("### One long session of small turns on a set-up home");
  say();
  let home = null;
  for (let i = 1; i <= 3 && !home; i++) {
    const r = soak(`setup-${i}`, [...idleStart, "--ceiling-mb", ceiling]);
    say(`- Setting up, try ${i}: peak ${fmt(r.peak)} MB at ${Math.round(r.peakAt)} s, last ${fmt(r.last)} MB, ${r.ended}; config folder after: ${r.config}.`);
    if (r.ended === "ran to the end") home = path.join(out, `setup-${i}.home`);
    else tidy(`setup-${i}`);
  }
  if (!home) {
    say("\n**Long session: not run. No start settled in three tries, so there was no set-up home.**");
    notice("OpenCode soak long", "Not run: no start settled in three tries, so there was no set-up home.");
    process.exit(1);
  }
  // The shape BOS-4037 ran for 40 minutes ("many small turns"): 2 tool calls of 2,000 bytes a turn, a declared context of 200,000.
  const r = soak("long", ["--unprepared", "--home", home, "--turns", 100000, "--steps", 2, "--bytes", 2000, "--text", 2000, "--chunk", 5, "--context", 200000, "--ceiling-mb", ceiling, "--minutes", minutes, ...snap]);
  say();
  say("| Minute | Biggest process MB | All processes MB | Turns done | Model requests |");
  say("|---:|---:|---:|---:|---:|");
  const lastT = r.rows.at(-1)?.[0] ?? 0;
  for (let m = 0; m * 60 <= lastT; m += 30) {
    const row = r.rows.find((x) => x[0] >= m * 60);
    if (row) say(`| ${m} | ${fmt(row[3])} | ${fmt(row[5])} | ${row[1]} | ${row[2]} |`);
  }
  if (r.rows.length) say(`| ${(lastT / 60).toFixed(1)} (end) | ${fmt(r.rows.at(-1)[3])} | ${fmt(r.rows.at(-1)[5])} | ${r.rows.at(-1)[1]} | ${r.rows.at(-1)[2]} |`);
  const ranMinutes = (r.s?.seconds ?? lastT) / 60;
  const text = `Long session: ran ${ranMinutes.toFixed(0)} minutes (${(ranMinutes / 60).toFixed(1)} hours; ${minutes} asked), ${r.s?.turnsDone ?? "?"} turns, ${r.s?.modelRequests ?? "?"} model requests, ${r.ended}. Peak ${fmt(r.peak)} MB (${gb(r.peak)} GB) at ${Math.round(r.peakAt / 60)} min; last ${fmt(r.last)} MB; growth over the second half ${r.s?.mbPer100RequestsSecondHalf ?? "not worked out"} MB per 100 requests; biggest request ${((r.s?.maxRequestBytes ?? 0) / 1e6).toFixed(2)} MB. ${r.ranAway ? "It ran away." : "It did not pass the stop."}`;
  say(`\n**${text}**`);
  notice("OpenCode soak long", text);
  later.push(readSnapshots(r, "the long session"));
  tidy("long", ...[1, 2, 3].map((i) => `setup-${i}`));
}

if (part === "overlap") {
  // Two programs at once must fit under the one stop, so each gets half of it (and half of the limit).
  const half = Math.floor(ceiling / 2);
  const halfLimit = limitMb ? Math.floor(limitMb / 2) : 0;
  // "Past anything a settled start reached": BOS-4037's settled starts peaked at 3,891 MB (4.08 GB) at most.
  const mark = Math.min(4500, Math.round(half * 0.75));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const start = (cmd) =>
    new Promise((resolve) => {
      spawn(cmd[0], cmd.slice(1), { stdio: ["ignore", "inherit", "inherit"] })
        .on("error", (error) => resolve({ status: null, signal: null, error }))
        .on("close", (status, signal) => resolve({ status, signal }));
    });
  const passedAt = (r, shift) => {
    const row = r.rows.find((x) => x[5] >= mark);
    return row ? Math.round(row[0] + shift) : null;
  };
  say(`### Two starts on one brand-new home, the second ${gap} s after the first is up (${pairs} pair${pairs === 1 ? "" : "s"})`);
  say();
  say(`The shape of the 8 Dec kills: each killed program had a later start of the same agent, on the same folder, about 4 minutes after its own. The two programs share a home (config, cache and state); each has a data folder of its own, which the soak needs to tell their processes apart. **Each is stopped at ${fmt(half)} MB (${gb(half)} GB)**${halfLimit ? `, in a limit of ${fmt(halfLimit)} MB of its own` : ""}, half the stop, so the two together fit. Seconds are on the pair's clock: 0 is the first program's first reading.`);
  say();
  say(`| Pair | Program | Started at s | MB when the second started | Peak MB | Peak GB | Peak at s | Passed ${fmt(mark)} MB at s | Ended | Config folder after | "creating instance" lines | "install failed" lines | Snapshot |`);
  say("|---:|---|---:|---:|---:|---:|---:|---:|---|---|---:|---:|---|");
  const done = [];
  for (let i = 1; i <= pairs; i++) {
    const la = `overlap-${i}-a`;
    const lb = `overlap-${i}-b`;
    let aEnded = false;
    const aRun = start(soakCmd(la, ["--unprepared", "--turns", 0, "--settle", gap + settle + Math.min(20, settle), "--minutes", Math.ceil((gap + settle) / 60) + 4, "--ceiling-mb", half, ...snap], bin, halfLimit));
    aRun.then(() => (aEnded = true));
    // The gap is counted from the first program being up (its first memory reading), not from a fixed wait.
    let up = false;
    for (const until = Date.now() + 120000; Date.now() < until && !up && !aEnded; ) {
      await sleep(500);
      up = csvRows(la).some((r) => r[5] > 0);
    }
    // The second starts when the gap is over, or as soon as the first has ended (it is then a start on what was left).
    for (const until = Date.now() + gap * 1000; up && Date.now() < until && !aEnded; ) await sleep(500);
    const bStarted = Date.now();
    const bRun = up ? await start(soakCmd(lb, [...idleStart, "--home", path.join(out, `${la}.home`), "--ceiling-mb", half, ...snap], bin, halfLimit)) : null;
    const a = soakResult(la, await aRun, halfLimit, half);
    const b = bRun ? soakResult(lb, bRun, halfLimit, half) : null;
    const shift = a.began ? ((b?.began || bStarted) - a.began) / 1000 : gap;
    const atSecond = b ? a.rows.find((x) => x[0] >= shift && x[5] > 0)?.[5] : undefined;
    const pair = { a, b, shift, atSecond, aPassed: passedAt(a, 0), bPassed: b ? passedAt(b, shift) : null };
    done.push(pair);
    say(`| ${i} | first | 0 | ${atSecond ? fmt(atSecond) : b ? "ended before" : "no second start"} | ${fmt(a.peak)} | ${gb(a.peak)} | ${Math.round(a.peakAt)} | ${pair.aPassed ?? "never"} | ${a.ended} | ${a.config} | ${a.creating} | ${a.installFailed} | ${a.snapshots.length ? "written" : "none"} |`);
    if (b) say(`| ${i} | second | ${Math.round(shift)} | | ${fmt(b.peak)} | ${gb(b.peak)} | ${Math.round(b.peakAt + shift)} | ${pair.bPassed ?? "never"} | ${b.ended} | ${b.config} | ${b.creating} | ${b.installFailed} | ${b.snapshots.length ? "written" : "none"} |`);
    else say(`| ${i} | second | | | | | | | not started: the first program gave no memory reading in 120 s | | | | |`);
    // Every runaway's snapshot is read, and the first pair's whatever happened.
    for (const [r, name] of [[a, "first"], [b, "second"]]) {
      if (!r) continue;
      if (r.snapshots.length && (r.ranAway || i === 1)) later.push(readSnapshots(r, `pair ${i}, ${name} program (${r.label}), which ${r.ranAway ? "ran away" : "settled"}`));
      if (r.ranAway) later.push(`\n### Pair ${i}, ${name} program (${r.label}): memory over time, on its own clock\n\n${curve(r)}\n`);
    }
    tidy(la, lb);
  }
  const firstRan = done.filter((p) => p.a.ranAway);
  const afterSecond = firstRan.filter((p) => p.b && p.aPassed !== null && p.aPassed > p.shift).length;
  const text = `Two starts on one fresh home, ${gap} s apart: ${done.length} pair${done.length === 1 ? "" : "s"} made, each program stopped at ${fmt(half)} MB (${gb(half)} GB). The first program ran away in ${firstRan.length}, the second in ${done.filter((p) => p.b?.ranAway).length}. First programs: MB when the second started: ${done.map((p) => (p.atSecond ? Math.round(p.atSecond) : "ended before")).join(", ")}; peaks in MB: ${done.map((p) => Math.round(p.a.peak)).join(", ")}; ${afterSecond} of the ${firstRan.length} that ran away passed ${fmt(mark)} MB only after the second had started. Second programs: peaks in MB: ${done.map((p) => (p.b ? Math.round(p.b.peak) : "not started")).join(", ")}.`;
  say(`\n**${text}**`);
  notice("OpenCode soak overlap", text);
}

for (const text of later) if (text) say(text);
say(`\nDisk free at the end: ${diskFreeGb()} GB. Every run's folders and snapshots were deleted on the machine; this report is all that leaves it.`);
