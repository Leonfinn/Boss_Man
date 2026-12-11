import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  LIGHT_LIMIT_SHARE,
  LIGHT_MARGIN_BYTES,
  LIGHT_MAX_FILES,
  LIGHT_MAX_NEED_BYTES,
  LIGHT_MIN_NEED_BYTES,
  LIGHT_NEED_BYTES,
  LIGHT_RUN_PEAK_BYTES,
  REFUSAL,
  cgroupMemoryLimit,
  decide,
  lightBlocker,
  lightNeedBytes,
  lineBanner,
  memoryLimitBytes,
  parseArgs,
  slotCommand,
  slotFolder,
} from "./vitest-guard.mjs";

const GB = 1024 ** 3;

const agent = { CLAUDECODE: "1" };

test("agent session: a whole-package run is refused", () => {
  assert.equal(decide(["run"], agent), "refuse");
  assert.equal(decide([], agent), "refuse");
  assert.equal(decide(["run", "--reporter", "dot"], agent), "refuse");
  assert.equal(decide(["run", "-t", "some name"], agent), "refuse");
  assert.equal(decide(["--run"], { BOSSMAN_AGENT_SESSION: "1" }), "refuse");
});

test("agent session: vitest related over app.ts, main.ts or mcp.ts is refused", () => {
  for (const f of ["src/app.ts", "src/main.ts", "src/mcp.ts", "app.ts"]) assert.equal(decide(["related", "--run", f], agent), "refuse", f);
  assert.equal(decide(["related", "--run", "src/foo.ts", "src/app.ts"], agent), "refuse");
  assert.equal(decide(["related", "--run"], agent), "refuse");
});

test("agent session: named test files are allowed, queued behind the check lock", () => {
  assert.equal(decide(["run", "test/a.test.ts"], agent), "slot");
  assert.equal(decide(["run", "--reporter", "dot", "test/a.test.ts", "test/b.test.ts"], agent), "slot");
  assert.equal(decide(["test/a.test.ts"], agent), "slot");
  assert.equal(decide(["related", "--run", "src/foo.ts"], agent), "slot");
  assert.equal(decide(["run", "--changed"], agent), "slot");
  assert.equal(decide(["run", "test/a.test.ts"], { ...agent, BOSSMAN_VITEST_NO_SLOT: "1" }), "allow");
});

test("agent session: other commands and --help are allowed", () => {
  assert.equal(decide(["list"], agent), "allow");
  assert.equal(decide(["--help"], agent), "allow");
});

test("the merge gate, check-all's own runs, the force override and humans are unaffected", () => {
  for (const env of [{}, { ...agent, BOSSMAN_MERGE_CHECK: "1" }, { ...agent, BOSSMAN_CHECK_CHILD: "1" }, { ...agent, CHECK_ALL_FORCE: "1" }]) {
    assert.equal(decide(["run"], env), "allow", JSON.stringify(env));
    assert.equal(decide(["related", "--run", "src/app.ts"], env), "allow", JSON.stringify(env));
    assert.equal(decide(["run", "test/a.test.ts"], env), "allow", JSON.stringify(env));
  }
});

test("parseArgs skips option values", () => {
  assert.deepEqual(parseArgs(["run", "-c", "x.ts", "a.test.ts"]).files, ["a.test.ts"]);
  assert.equal(parseArgs(["related", "src/a.ts"]).command, "related");
});

test("slotCommand quotes every argument", () => {
  assert.equal(slotCommand("/a b", "/n", "/v.mjs", ["run", "it's.test.ts"]), `cd '/a b' && '/n' '/v.mjs' 'run' 'it'\\''s.test.ts'`);
});

test("slotFolder distinguishes different commands/packages/filters while deduping equivalent runs (BOS-4057)", () => {
  const server = "/repo/apps/server";
  const web = "/repo/apps/web";
  const shared = "/repo/packages/shared";

  // Different files in the same package, or same file in different packages, never share a key.
  assert.notEqual(slotFolder(server, ["run", "test/a.test.ts"]), slotFolder(server, ["run", "test/b.test.ts"]));
  assert.notEqual(slotFolder(server, ["run", "test/a.test.ts"]), slotFolder(web, ["run", "test/a.test.ts"]));

  // Same file with different -t / --testNamePattern (e.g. check-guards.sh owner-figures vs claim-wording) never share a key.
  const ownerFigures = slotFolder(shared, ["run", "test/owner-figures-wording.test.ts", "-t", "(R43, BOS-2583)"]);
  const claimWording = slotFolder(shared, ["run", "test/owner-figures-wording.test.ts", "-t", "(R60, BOS-2737)"]);
  assert.notEqual(ownerFigures, claimWording);
  assert.equal(
    ownerFigures,
    slotFolder(shared, ["run", "--testNamePattern=(R43, BOS-2583)", "test/owner-figures-wording.test.ts"]),
  );

  // Equivalent invocations of the same command share one key (BOS-558 dedupe).
  assert.equal(slotFolder(server, ["run", "test/a.test.ts"]), slotFolder(server, ["run", "./test/a.test.ts"]));
  assert.equal(slotFolder(server, ["run", "test/a.test.ts"]), slotFolder(server, ["run", `${server}/test/a.test.ts`]));
  assert.equal(slotFolder(server, ["run", "test/a.test.ts"]), slotFolder(server, ["--run", "test/a.test.ts"]));
  assert.equal(slotFolder(server, ["run", "test/a.test.ts"]), slotFolder(server, ["run", "--reporter", "dot", "test/a.test.ts"]));
  assert.equal(
    slotFolder(server, ["run", "test/a.test.ts", "test/b.test.ts"]),
    slotFolder(server, ["run", "./test/b.test.ts", "test/a.test.ts"]),
  );

  // Related targets, --changed refs, and repo-root vitest vs plain repo-root check-quick stay distinct.
  assert.notEqual(slotFolder(server, ["related", "--run", "src/a.ts"]), slotFolder(server, ["related", "--run", "src/b.ts"]));
  assert.notEqual(slotFolder(server, ["run", "--changed"]), slotFolder(server, ["run", "--changed=origin/main"]));
  assert.notEqual(slotFolder("/repo", ["run", "test/a.test.ts"]), "/repo");

  // Single-line, no leading/trailing whitespace (compatible with check-slot.sh `read -r` and slotlog), bounded & collision-free.
  const multiline = slotFolder(server, ["run", "test/a.test.ts", "-t", "line1\nline2\t "]);
  const trimmed = slotFolder(server, ["run", "test/a.test.ts", "-t", "line1 line2"]);
  assert.ok(!/[\r\n\t]/.test(multiline), multiline);
  assert.equal(multiline, multiline.trim());
  assert.notEqual(multiline, trimmed);

  const manyA = Array.from({ length: 20 }, (_, i) => `test/very-long-test-file-name-${i}.test.ts`);
  const manyB = [...manyA.slice(0, -1), "test/very-long-test-file-name-99.test.ts"];
  const keyA = slotFolder(server, ["run", ...manyA]);
  const keyB = slotFolder(server, ["run", ...manyB]);
  assert.notEqual(keyA, keyB);
  assert.ok(keyA.length <= server.length + 150, `key too long: ${keyA.length}`);

  // Symlinked cwd resolves to its physical path, matching check-slot.sh's pwd -P.
  const dir = mkdtempSync(join(tmpdir(), "vg-sym-"));
  try {
    const real = join(dir, "real");
    const link = join(dir, "link");
    mkdirSync(real);
    symlinkSync(real, link);
    assert.equal(slotFolder(real, ["run", "test/a.test.ts"]), slotFolder(link, ["run", "test/a.test.ts"]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lineBanner says only a second waiting run of the same command replaces this one", () => {
  const msg = lineBanner("test reason");
  assert.match(msg, /A second waiting run of the same command in this folder replaces this one\./);
});

// End to end through a stub "vitest" that loads the guard the way a config does.
test("guardVitest: refuses with the message, and runs named files inside the check slot", () => {
  const dir = mkdtempSync(join(tmpdir(), "vg-"));
  try {
    const guard = join(import.meta.dirname, "vitest-guard.mjs");
    const stub = join(dir, "vitest.mjs");
    writeFileSync(stub, `import { guardVitest } from ${JSON.stringify(guard)};\nguardVitest();\nconsole.log("RAN " + process.argv.slice(2).join(" "));\n`);
    const run = (args, env) =>
      spawnSync(process.execPath, [stub, ...args], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ...env },
      });
    const refused = run(["run"], agent);
    assert.equal(refused.status, 2);
    assert.ok(refused.stderr.includes(REFUSAL));
    assert.ok(!refused.stdout.includes("RAN"));
    // Gate and force override: runs.
    assert.match(run(["run"], { ...agent, BOSSMAN_MERGE_CHECK: "1" }).stdout, /RAN run/);
    assert.match(run(["run"], { ...agent, CHECK_ALL_FORCE: "1" }).stdout, /RAN run/);
    // Named files go through check-all.sh's slot (its lock and proof files are private to this test); the stub runs inside it with the child marker.
    // a.test.ts does not exist, so it is a filter, not a file: no quick lane, and the run says why before it waits.
    const named = run(["run", "a.test.ts"], { ...agent, CHECK_ALL_LOCK: join(dir, "lock"), CHECK_ALL_PAIR_PROOF: join(dir, "proof"), BOSSMAN_CHECK_STORE: "off" });
    assert.equal(named.status, 0, named.stdout + named.stderr);
    assert.match(named.stdout, /RAN run a\.test\.ts/);
    assert.match(named.stderr, /vitest-guard: this run waits in the merge gate's check line because "a\.test\.ts" is not a test file path/);
    assert.match(named.stderr, /To run now instead: name at most 3 test files by path/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lightBlocker: only a one-off run of 1 to 3 existing test files takes the quick lane", () => {
  const files = new Set(["/w/test/a.test.ts", "/w/test/b.spec.mjs", "/w/test/c.test.tsx", "/w/test/d.test.ts", "/w/src/x.ts"]);
  const isFile = (p) => files.has(p);
  const lb = (args) => lightBlocker(args, "/w", isFile);
  assert.equal(lb(["run", "test/a.test.ts"]), "");
  assert.equal(lb(["test/a.test.ts", "test/b.spec.mjs", "test/c.test.tsx"]), "");
  assert.equal(lb(["run", "--reporter", "dot", "-t", "some name", "/w/test/a.test.ts"]), "");
  assert.match(lb(["run", "test/a.test.ts", "test/b.spec.mjs", "test/c.test.tsx", "test/d.test.ts"]), /names 4 files/);
  assert.equal(LIGHT_MAX_FILES, 3);
  assert.match(lb(["run", "a"]), /"a" is not a test file path/); // a bare word is a filter
  assert.match(lb(["run", "test/missing.test.ts"]), /not a test file path/);
  assert.match(lb(["run", "src/x.ts"]), /not a test file path/);
  assert.match(lb(["related", "--run", "src/x.ts"]), /`vitest related`/);
  assert.match(lb(["watch", "test/a.test.ts"]), /`vitest watch`/);
  assert.match(lb(["run", "--changed", "test/a.test.ts"]), /--changed/);
  assert.match(lb(["run", "--maxWorkers", "4", "test/a.test.ts"]), /worker count/);
  assert.match(lb(["run", "--maxWorkers=4", "test/a.test.ts"]), /worker count/);
});

test("cgroupMemoryLimit and memoryLimitBytes read cgroup v2/v1 limits and fall back to host RAM", () => {
  const fs = (files = {}) => (p) => files[p];
  assert.equal(cgroupMemoryLimit(fs()), undefined);
  assert.equal(cgroupMemoryLimit(fs({ "/sys/fs/cgroup/memory.max": "max\n" })), undefined);
  assert.equal(cgroupMemoryLimit(fs({ "/sys/fs/cgroup/memory.max": "0\n" })), undefined);
  assert.equal(cgroupMemoryLimit(fs({ "/sys/fs/cgroup/memory.max": `${9 * GB}\n` })), 9 * GB);
  assert.equal(cgroupMemoryLimit(fs({ "/sys/fs/cgroup/memory/memory.limit_in_bytes": `${12 * GB}\n` })), 12 * GB);
  assert.equal(cgroupMemoryLimit(fs({ "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n" })), undefined);

  assert.equal(memoryLimitBytes({ BOSSMAN_CHECK_MEMORY_LIMIT: String(9 * GB) }, fs(), () => 40 * GB), 9 * GB);
  assert.equal(memoryLimitBytes({ BOSSMAN_CHECK_MEMORY_LIMIT: "0" }, fs({ "/sys/fs/cgroup/memory.max": `${9 * GB}\n` }), () => 40 * GB), 9 * GB);
  assert.equal(memoryLimitBytes({}, fs({ "/sys/fs/cgroup/memory.max": `${9 * GB}\n` }), () => 40 * GB), 9 * GB);
  assert.equal(memoryLimitBytes({}, fs({ "/sys/fs/cgroup/memory.max": "max\n" }), () => 16 * GB), 16 * GB);
});

test("lightNeedBytes sizes from the runner's limit, floored at peak + margin and capped at 6.5 GB", () => {
  assert.equal(LIGHT_MIN_NEED_BYTES, LIGHT_RUN_PEAK_BYTES + LIGHT_MARGIN_BYTES);
  assert.equal(LIGHT_MIN_NEED_BYTES, 2 * GB);
  assert.equal(LIGHT_MAX_NEED_BYTES, 6.5 * GB);
  assert.equal(LIGHT_NEED_BYTES, LIGHT_MAX_NEED_BYTES);

  // Small runners (4 GiB, 9 GiB): never drop below one run's peak + margin, and 9 GiB opens at 2 GiB free.
  assert.equal(lightNeedBytes(4 * GB), LIGHT_MIN_NEED_BYTES);
  assert.equal(lightNeedBytes(9 * GB), LIGHT_MIN_NEED_BYTES);
  assert.ok(2 * GB >= lightNeedBytes(9 * GB), "9 GiB runner with 2 GiB free must open the quick lane");

  // Medium runners scale with LIGHT_LIMIT_SHARE of the runner's limit.
  assert.equal(lightNeedBytes(16 * GB), Math.round(16 * GB * LIGHT_LIMIT_SHARE));
  assert.equal(lightNeedBytes(25 * GB), Math.round(25 * GB * LIGHT_LIMIT_SHARE));

  // Large or unknown runners cap at LIGHT_MAX_NEED_BYTES (one run + a full check's peak).
  assert.equal(lightNeedBytes(40 * GB), LIGHT_MAX_NEED_BYTES);
  assert.equal(lightNeedBytes(undefined), LIGHT_MAX_NEED_BYTES);
  assert.equal(lightNeedBytes(0), LIGHT_MAX_NEED_BYTES);
});

// The quick lane end to end: a stub "vitest" in a package folder with a real test file. Places and the check line use private locks.
test("guardVitest: a one-file run sizes its memory threshold from the runner's limit; low memory or busy places send it to the line, saying why", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vg-"));
  const holders = [];
  try {
    const guard = join(import.meta.dirname, "vitest-guard.mjs");
    const pkg = join(dir, "pkg");
    mkdirSync(join(pkg, "test"), { recursive: true });
    writeFileSync(join(pkg, "test", "a.test.ts"), "");
    const stub = join(dir, "vitest.mjs");
    writeFileSync(
      stub,
      `import { guardVitest } from ${JSON.stringify(guard)};\nguardVitest();\nconsole.log("RAN " + process.argv.slice(2).join(" ") + " workers=" + (process.env.BOSSMAN_TEST_WORKERS ?? "-") + " light=" + (process.env.BOSSMAN_VITEST_LIGHT ?? "-") + " child=" + (process.env.BOSSMAN_CHECK_CHILD ?? "-"));\n`,
    );
    const lock = join(dir, "lock");
    const base = { ...agent, CHECK_ALL_LOCK: lock, CHECK_ALL_PAIR_PROOF: join(dir, "proof"), BOSSMAN_CHECK_STORE: "off" };
    const plenty = String(LIGHT_NEED_BYTES + GB);
    const run = (env) =>
      new Promise((done) => {
        const c = spawn(process.execPath, [stub, "run", "test/a.test.ts"], { cwd: pkg, env: { PATH: process.env.PATH, ...env } });
        let stdout = "";
        let stderr = "";
        c.stdout.on("data", (d) => (stdout += d));
        c.stderr.on("data", (d) => (stderr += d));
        c.on("close", (status) => done({ status, stdout, stderr }));
      });

    // 9 GiB runner with 2 GiB free: runs straight away in a quick place, one worker, not through check-all (BOS-4045).
    const smallOk = await run({ ...base, BOSSMAN_CHECK_MEMORY_LIMIT: String(9 * GB), BOSSMAN_CHECK_FREE_MEMORY: String(2 * GB) });
    assert.equal(smallOk.status, 0, smallOk.stdout + smallOk.stderr);
    assert.match(smallOk.stdout, /RAN run test\/a\.test\.ts workers=1 light=1 child=-/);
    assert.ok(!smallOk.stderr.includes("check line"), smallOk.stderr);

    // 9 GiB runner below one run's measured peak + margin (1.9 GiB free): still waits in the check line so it never OOMs.
    const smallTight = await run({
      ...base,
      BOSSMAN_CHECK_MEMORY_LIMIT: String(9 * GB),
      BOSSMAN_CHECK_FREE_MEMORY: String(Math.round(1.9 * GB)),
    });
    assert.equal(smallTight.status, 0, smallTight.stdout + smallTight.stderr);
    assert.match(smallTight.stdout, /RAN run test\/a\.test\.ts workers=- light=- child=1/);
    assert.match(smallTight.stderr, /because the runner has 1\.9 GB free and a quick run needs 2\.0 GB \(one run's 1\.5 GB peak plus 0\.5 GB margin\)/);

    // Very small (4 GiB) runner with 1.5 GiB free: floor still holds, so it waits rather than pushing the runner OOM.
    const tinyTight = await run({
      ...base,
      BOSSMAN_CHECK_MEMORY_LIMIT: String(4 * GB),
      BOSSMAN_CHECK_FREE_MEMORY: String(Math.round(1.5 * GB)),
    });
    assert.equal(tinyTight.status, 0, tinyTight.stdout + tinyTight.stderr);
    assert.match(tinyTight.stdout, /RAN run test\/a\.test\.ts workers=- light=- child=1/);
    assert.match(tinyTight.stderr, /because the runner has 1\.5 GB free and a quick run needs 2\.0 GB/);

    // 25 GiB runner: needs 5.0 GB (20% of limit); 4.5 GB waits, 5.0 GB runs at once.
    const medLow = await run({
      ...base,
      BOSSMAN_CHECK_MEMORY_LIMIT: String(25 * GB),
      BOSSMAN_CHECK_FREE_MEMORY: String(Math.round(4.5 * GB)),
    });
    assert.equal(medLow.status, 0, medLow.stdout + medLow.stderr);
    assert.match(medLow.stdout, /RAN run test\/a\.test\.ts workers=- light=- child=1/);
    assert.match(medLow.stderr, /because the runner has 4\.5 GB free and a quick run needs 5\.0 GB \(20% of the runner's 25\.0 GB limit/);

    const medOk = await run({
      ...base,
      BOSSMAN_CHECK_MEMORY_LIMIT: String(25 * GB),
      BOSSMAN_CHECK_FREE_MEMORY: String(5 * GB),
    });
    assert.equal(medOk.status, 0, medOk.stdout + medOk.stderr);
    assert.match(medOk.stdout, /RAN run test\/a\.test\.ts workers=1 light=1 child=-/);
    assert.ok(!medOk.stderr.includes("check line"), medOk.stderr);

    // 40 GiB runner: capped at 6.5 GB; 4.0 GB waits, 7.5 GB runs at once.
    const bigLow = await run({
      ...base,
      BOSSMAN_CHECK_MEMORY_LIMIT: String(40 * GB),
      BOSSMAN_CHECK_FREE_MEMORY: String(4 * GB),
    });
    assert.equal(bigLow.status, 0, bigLow.stdout + bigLow.stderr);
    assert.match(bigLow.stdout, /RAN run test\/a\.test\.ts workers=- light=- child=1/);
    assert.match(bigLow.stderr, /because the runner has 4\.0 GB free and a quick run needs 6\.5 GB/);

    const bigOk = await run({
      ...base,
      BOSSMAN_CHECK_MEMORY_LIMIT: String(40 * GB),
      BOSSMAN_CHECK_FREE_MEMORY: plenty,
    });
    assert.equal(bigOk.status, 0, bigOk.stdout + bigOk.stderr);
    assert.match(bigOk.stdout, /RAN run test\/a\.test\.ts workers=1 light=1 child=-/);
    assert.ok(!bigOk.stderr.includes("check line"), bigOk.stderr);

    // Both places held by other runs: it says it is waiting, then goes to the line after the (shortened) wait.
    for (const k of [1, 2]) {
      // One process holds the lock (exec keeps the pid), so killing it frees the place and leaves nothing behind.
      const h = spawn("bash", ["-c", 'exec 9>"$1"; flock 9; exec sleep 60', "holder", `${lock}.light.${k}`], { stdio: "ignore" });
      holders.push(h);
    }
    // Wait for the event, not a fixed sleep: both places are taken when flock -n can't get them (deadline 20 s).
    const deadline = Date.now() + 20_000;
    const taken = (k) => spawnSync("flock", ["-n", `${lock}.light.${k}`, "true"]).status !== 0;
    while (!(taken(1) && taken(2))) {
      assert.ok(Date.now() < deadline, "the holders never took both places");
      await new Promise((r) => setTimeout(r, 50));
    }
    const busy = await run({
      ...base,
      BOSSMAN_CHECK_MEMORY_LIMIT: String(40 * GB),
      BOSSMAN_CHECK_FREE_MEMORY: plenty,
      BOSSMAN_VITEST_LIGHT_WAIT: "0",
    });
    assert.equal(busy.status, 0, busy.stdout + busy.stderr);
    assert.match(busy.stdout, /child=1/);
    assert.match(busy.stderr, /because both quick-run places stayed busy/);
  } finally {
    for (const h of holders) h.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

// BOS-4057 end to end through check-all.sh + check-slot.sh: a second waiting vitest or guard run for a different test
// from the same checkout must not drop the first waiter, while a duplicate of the same command still replaces it (BOS-558).
test("guardVitest: different waiting runs from the same checkout keep their queue places; a duplicate command still replaces the older waiter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vg-slot-"));
  const procs = [];
  const waitFor = async (cond, msg, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
      assert.ok(Date.now() < deadline, msg);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  try {
    const guard = join(import.meta.dirname, "vitest-guard.mjs");
    const pkgA = join(dir, "pkg-a");
    const pkgB = join(dir, "pkg-b");
    mkdirSync(join(pkgA, "test"), { recursive: true });
    mkdirSync(join(pkgB, "test"), { recursive: true });
    writeFileSync(join(pkgA, "test", "a.test.ts"), "");
    writeFileSync(join(pkgA, "test", "b.test.ts"), "");
    writeFileSync(join(pkgB, "test", "a.test.ts"), "");
    const stub = join(dir, "vitest.mjs");
    writeFileSync(
      stub,
      `import { guardVitest } from ${JSON.stringify(guard)};\nguardVitest();\nconsole.log("RAN " + process.cwd() + " :: " + process.argv.slice(2).join(" "));\n`,
    );
    const lock = join(dir, "lock");
    const qdir = `${lock}.queue`;
    const slotlog = `${lock}.slotlog`;
    const base = {
      ...agent,
      CHECK_ALL_LOCK: lock,
      CHECK_ALL_PAIR_PROOF: join(dir, "proof"),
      BOSSMAN_CHECK_STORE: "off",
      // Force the check line (below the 2.0 GiB quick-lane floor) so real test files queue like on a busy runner.
      BOSSMAN_CHECK_MEMORY_LIMIT: String(9 * GB),
      BOSSMAN_CHECK_FREE_MEMORY: String(1 * GB),
    };
    const holdSlot = async () => {
      const h = spawn("bash", ["-c", 'exec 9>"$1"; flock 9; exec sleep 60', "holder", `${lock}.slot.1`], { stdio: "ignore" });
      procs.push(h);
      await waitFor(() => spawnSync("flock", ["-n", `${lock}.slot.1`, "true"]).status !== 0, "holder never took slot 1");
      return () => h.kill("SIGKILL");
    };
    const startRun = (cwd, args) => {
      const c = spawn(process.execPath, [stub, ...args], { cwd, env: { PATH: process.env.PATH, ...base } });
      procs.push(c);
      const state = { stdout: "", stderr: "", status: null };
      c.stdout.on("data", (d) => (state.stdout += d));
      c.stderr.on("data", (d) => (state.stderr += d));
      const done = new Promise((resolveDone) => c.on("close", (status) => {
        state.status = status;
        resolveDone(state);
      }));
      return { state, done };
    };
    const queueCount = () => {
      try {
        return readdirSync(qdir).filter((f) => f.startsWith("1-")).length;
      } catch {
        return 0;
      }
    };

    // 1. Different test files in the same package, a second -t filter on the same file, and another package all wait together.
    let release = await holdSlot();
    const w1 = startRun(pkgA, ["run", "test/a.test.ts"]);
    await waitFor(() => w1.state.stdout.includes("waiting for a free check slot"), `w1 never queued: ${w1.state.stdout}${w1.state.stderr}`);
    const w2 = startRun(pkgA, ["run", "test/b.test.ts"]);
    await waitFor(() => w2.state.stdout.includes("waiting for a free check slot"), `w2 never queued: ${w2.state.stdout}${w2.state.stderr}`);
    const w3 = startRun(pkgA, ["run", "test/a.test.ts", "-t", "(R43, BOS-2583)"]);
    await waitFor(() => w3.state.stdout.includes("waiting for a free check slot"), `w3 never queued: ${w3.state.stdout}${w3.state.stderr}`);
    const w4 = startRun(pkgB, ["run", "test/a.test.ts"]);
    await waitFor(() => w4.state.stdout.includes("waiting for a free check slot"), `w4 never queued: ${w4.state.stdout}${w4.state.stderr}`);

    assert.equal(queueCount(), 4, `expected 4 distinct waiting runs in queue, got ${queueCount()}`);
    assert.equal(w1.state.status, null, `w1 was dropped prematurely: ${w1.state.stderr}`);
    assert.equal(w2.state.status, null, `w2 was dropped prematurely: ${w2.state.stderr}`);
    assert.equal(w3.state.status, null, `w3 was dropped prematurely: ${w3.state.stderr}`);
    release();

    const [r1, r2, r3, r4] = await Promise.all([w1.done, w2.done, w3.done, w4.done]);
    for (const [label, r, want] of [
      ["w1", r1, /RAN .*pkg-a :: run test\/a\.test\.ts/],
      ["w2", r2, /RAN .*pkg-a :: run test\/b\.test\.ts/],
      ["w3", r3, /RAN .*pkg-a :: run test\/a\.test\.ts -t \(R43, BOS-2583\)/],
      ["w4", r4, /RAN .*pkg-b :: run test\/a\.test\.ts/],
    ]) {
      assert.equal(r.status, 0, `${label} failed (exit ${r.status}): ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, want);
      assert.ok(!r.stderr.includes("replaced by a newer check"), `${label} was unexpectedly replaced: ${r.stderr}`);
    }
    // Slotlog stays single-line per event and records each distinct folder key.
    const logLines = readFileSync(slotlog, "utf8").trim().split("\n");
    const starts = logLines.filter((l) => l.includes(" start "));
    assert.equal(starts.length, 4, `expected 4 slotlog start lines:\n${logLines.join("\n")}`);
    assert.ok(starts.some((l) => l.includes(`folder=${slotFolder(pkgA, ["run", "test/a.test.ts"])}`)));
    assert.ok(starts.some((l) => l.includes(`folder=${slotFolder(pkgA, ["run", "test/b.test.ts"])}`)));
    assert.ok(starts.some((l) => l.includes(`folder=${slotFolder(pkgA, ["run", "test/a.test.ts", "-t", "(R43, BOS-2583)"])}`)));
    assert.ok(starts.some((l) => l.includes(`folder=${slotFolder(pkgB, ["run", "test/a.test.ts"])}`)));

    // 2. Duplicate waiting run of the SAME command in the same folder still replaces the older waiter (BOS-558).
    release = await holdSlot();
    const dupOld = startRun(pkgA, ["run", "test/a.test.ts"]);
    await waitFor(() => dupOld.state.stdout.includes("waiting for a free check slot"), `dupOld never queued: ${dupOld.state.stdout}${dupOld.state.stderr}`);
    const dupNew = startRun(pkgA, ["run", "./test/a.test.ts"]);
    const oldRes = await dupOld.done;
    assert.equal(oldRes.status, 75, `older duplicate should exit 75, got ${oldRes.status}: ${oldRes.stdout}${oldRes.stderr}`);
    assert.match(oldRes.stderr, /replaced by a newer check of this folder/);
    assert.equal(queueCount(), 1, `expected 1 queue entry after duplicate replacement, got ${queueCount()}`);
    release();
    const newRes = await dupNew.done;
    assert.equal(newRes.status, 0, `newer duplicate failed: ${newRes.stdout}${newRes.stderr}`);
    assert.match(newRes.stdout, /RAN .*pkg-a :: run \.\/test\/a\.test\.ts/);
  } finally {
    for (const p of procs) p.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
