// BOS-4078: the soak script (scripts/opencode-soak/soak.mjs) must end, with the stop named and a non-zero exit, when its
// own guard stops the program during the idle wait. Before the fix it sent session/prompt to a program that had already
// closed and waited for ever. The program here is a stand-in that speaks just enough of the protocol: it opens a
// session, then answers nothing more (as a stuck OpenCode would), and the memory figures come from a made-up cgroup folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const soak = path.join(path.dirname(fileURLToPath(import.meta.url)), "opencode-soak", "soak.mjs");
const hasProc = existsSync("/proc/self/status");
// The ticket's promise: the script ends within 30 seconds of a stop. The stop itself comes within one 2-second sampler
// tick, so this limit catches a script that waits out its idle time (120 s here) or for ever, and leaves a wide margin
// for a slow machine. The run is killed at the limit, so a hang fails the test and does not hang the suite.
const LIMIT_MS = 30_000;

// soak.mjs gives the program only a small environment, so the marker's path is written into the stand-in itself.
const standIn = (marker) => `#!${process.execPath}
const fs = require("node:fs");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
    const m = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");
    if (m.method === "session/new") {
      fs.writeFileSync(${JSON.stringify(marker)}, "open");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } }) + "\\n");
    }
    // session/prompt: no answer, ever.
  }
});
setInterval(() => {}, 1000);
`;

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "soakguard-"));
  const bin = path.join(dir, "opencode");
  const marker = path.join(dir, "marker");
  writeFileSync(bin, standIn(marker));
  chmodSync(bin, 0o755);
  const cgroup = path.join(dir, "cgroup");
  mkdirSync(cgroup);
  writeFileSync(path.join(cgroup, "memory.max"), String(20 * 1024 ** 3));
  const setAnonMb = (mb) => writeFileSync(path.join(cgroup, "memory.stat"), `anon ${mb * 1048576}\nfile 0\n`);
  setAnonMb(100);
  return { dir, bin, cgroup, marker, setAnonMb };
}

// Runs the soak with the stand-in; `onOpen` is called once the stand-in has opened its session.
function runSoak(t, extra, onOpen) {
  return new Promise((resolve) => {
    const out = path.join(t.dir, "out");
    const child = spawn(process.execPath, [soak, "--bin", t.bin, "--out", out, "--idle", "120", "--turns", "1", ...extra], {
      env: { ...process.env, SOAK_CGROUP_DIR: t.cgroup },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const deadline = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, LIMIT_MS);
    // Wait for the event (the session is open), with the same deadline.
    const poll = setInterval(() => {
      if (existsSync(t.marker)) { clearInterval(poll); onOpen?.(); }
    }, 100);
    child.on("close", (code) => {
      clearTimeout(deadline);
      clearInterval(poll);
      let summary = null;
      try { summary = JSON.parse(readFileSync(path.join(out, "run.summary.json"), "utf8")); } catch { /* none written */ }
      resolve({ code, stdout, stderr, timedOut, summary });
    });
  });
}

test("a stop during the idle wait ends the run with the reason and exit 4: the free-memory guard", { skip: !hasProc }, async () => {
  const t = setup();
  try {
    // The container is roomy until the session is open, then fills up: the guard fires inside the idle wait.
    const r = await runSoak(t, ["--min-free-mb", "2500"], () => t.setAnonMb(19_000));
    assert.equal(r.timedOut, false, `the run had to be killed after ${LIMIT_MS} ms: ${r.stderr}`);
    assert.equal(r.code, 4, r.stderr);
    assert.match(r.stderr, /soak: STOPPED: the container had under 2500 MB free/);
    assert.match(r.summary.stopped, /under 2500 MB free/);
    assert.equal(r.summary.error, null);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a stop during the idle wait ends the run with the reason and exit 4: the memory ceiling", { skip: !hasProc }, async () => {
  const t = setup();
  try {
    // 1 MB: any live program is over it, so the first sample after the session opens stops the run.
    const r = await runSoak(t, ["--ceiling-mb", "1"]);
    assert.equal(r.timedOut, false, `the run had to be killed after ${LIMIT_MS} ms: ${r.stderr}`);
    assert.equal(r.code, 4, r.stderr);
    assert.match(r.stderr, /soak: STOPPED: memory passed the 1 MB ceiling/);
    assert.match(r.summary.stopped, /1 MB ceiling/);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});
