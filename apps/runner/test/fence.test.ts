// The agent fence (BOS-321). The live cases run the real Landlock helper and are skipped on a
// kernel without Landlock; the scoping cases need ABI 6.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gitAuthEnv } from "../src/workspace.js";
import { addGitConfig, applyCheckSlots, APP_ROOT, checkQueueDirs, claudeProjectSlug, fencedCommand, fenceProfile, levelFor, pnpmStoreDir, probeLandlock, pruneStore, pruneStores, repoGrant, runnerFence, sandboxSelfTest, shortTmpName, SOCKET_SUFFIX_ROOM, SUN_PATH_MAX, WEBKIT_MEDIA_DIR, webkitMediaGrant } from "../src/fence.js";
import { randomUUID } from "node:crypto";

const { abi } = probeLandlock();
const live = levelFor(abi).level !== "unavailable";

/** Runs a shell command inside a fence that may write only `inside` (and its temp folder). */
function fenced(inside: string, script: string, env: NodeJS.ProcessEnv = {}, extra: { readWrite?: string[]; readOnly?: string[]; repo?: { bare: string } } = {}) {
  const tmp = path.join(inside, ".tmp");
  mkdirSync(tmp, { recursive: true });
  const rules = fenceProfile({ cwd: inside, home: inside, tmp, ...extra });
  const cmd = fencedCommand(rules, "/bin/sh", ["-c", script]);
  return spawnSync(cmd.bin, cmd.args, { cwd: inside, encoding: "utf8", env: { PATH: process.env.PATH, HOME: inside, TMPDIR: tmp, ...env } });
}

describe("fence levels", () => {
  it("names what each Landlock ABI can't fence", () => {
    expect(levelFor(0)).toEqual({ level: "unavailable", missing: [] });
    expect(levelFor(1).level).toBe("unavailable"); // every cross-folder rename refused: git breaks
    expect(levelFor(2)).toEqual({ level: "partial", missing: ["truncating files by path", "device ioctl", "signals and sockets of other sessions"] });
    expect(levelFor(4).missing).toEqual(["device ioctl", "signals and sockets of other sessions"]);
    expect(levelFor(6)).toEqual({ level: "full", missing: [] });
    expect(levelFor(7)).toEqual({ level: "full", missing: [] });
  });
});

describe("fence profile", () => {
  it("never grants the workspaces root, other tickets or the shared Claude folder", () => {
    const rules = fenceProfile({
      cwd: "/home/node/workspaces/tickets/t1",
      home: "/home/node/runner-data/agents/a1",
      tmp: "/home/node/runner-data/agents/a1/tmp/r1",
      repo: repoGrant("/home/node/workspaces/repos/p.git"),
    });
    const all = [...rules.ro, ...rules.rw, ...rules.roFiles, ...rules.rwFiles];
    for (const p of ["/", "/home", "/home/node", "/home/node/workspaces", "/home/node/workspaces/tickets", "/home/node/.claude", "/home/node/runner-data", "/run", "/tmp", "/var"]) {
      expect(all).not.toContain(p);
    }
    expect(rules.rw).toContain("/home/node/workspaces/tickets/t1");
    // BOS-344: nothing in the shared repo is writable any more, not even what a commit writes (objects, refs, logs, a
    // worktree's admin folder): a ticket's clone writes its own .git. Its config and hooks, which the runner's own git
    // reads, stay out of reach too. On the old grant this fails: objects, refs and logs were read-write.
    expect(rules.rw.filter((p) => p.startsWith("/home/node/workspaces/repos"))).toEqual([]);
    expect(rules.ro).toContain("/home/node/workspaces/repos/p.git");
    expect(rules.ro).toContain(path.resolve(APP_ROOT));
  });

  it("adds git settings after the auth header instead of replacing it", () => {
    const env: NodeJS.ProcessEnv = { ...gitAuthEnv({ GIT_TOKEN: "t" }) };
    addGitConfig(env, "gc.auto", "0");
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("http.extraHeader");
    expect([env.GIT_CONFIG_KEY_1, env.GIT_CONFIG_VALUE_1]).toEqual(["gc.auto", "0"]);
    const bare: NodeJS.ProcessEnv = {};
    addGitConfig(bare, "gc.auto", "0");
    expect([bare.GIT_CONFIG_COUNT, bare.GIT_CONFIG_KEY_0]).toEqual(["1", "gc.auto"]);
  });

  it("names Claude Code's project folder the way Claude Code does", () => {
    expect(claudeProjectSlug("/home/node/workspaces/repos/473754fd-edfe-4179-96d6-267ebd93e294.git")).toBe("-home-node-workspaces-repos-473754fd-edfe-4179-96d6-267ebd93e294-git");
  });
});

// BOS-3846: Playwright's Linux WebKit writes the media it plays to /var/tmp/WebKit-Media-XXXXXX, a path compiled into the
// browser, and the fence refused /var/tmp, so a video that buffers to disk (the promo's full video) never played.
describe("WebKit's media temp folder (BOS-3846)", () => {
  it("is granted read-write when the image holds the webkit add-on, and not otherwise", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wk-media-"));
    expect(webkitMediaGrant("webkit@1.64.1", dir)).toEqual([dir]);
    expect(webkitMediaGrant("agent-browser@0.39.0,webkit@1.64.1", dir)).toEqual([dir]);
    expect(webkitMediaGrant("agent-browser@0.39.0", dir)).toEqual([]);
    expect(webkitMediaGrant("", dir)).toEqual([]);
    expect(webkitMediaGrant("webkit@1.64.1", path.join(dir, "missing"))).toEqual([]);
  });

  it("is /var/tmp, and never /tmp, /var or anything wider", () => {
    expect(WEBKIT_MEDIA_DIR).toBe("/var/tmp");
    const rules = fenceProfile({ cwd: "/work/t1", home: "/work/h1", tmp: "/work/h1/tmp", readWrite: [WEBKIT_MEDIA_DIR] });
    expect(rules.rw).toContain("/var/tmp");
    for (const wide of ["/tmp", "/var", "/"]) expect(rules.rw).not.toContain(wide);
  });

  it.skipIf(!live)("lets a fenced process create its temp file there, and refuses the same write without the grant", () => {
    const inside = mkdtempSync(path.join(tmpdir(), "wk-fence-"));
    const media = mkdtempSync(path.join(tmpdir(), "wk-media-"));
    const script = `: > '${media}/WebKit-Media-abc123' && echo wrote`;
    const granted = fenced(inside, script, {}, { readWrite: webkitMediaGrant("webkit@1.64.1", media) });
    expect(granted.stdout).toContain("wrote");
    expect(existsSync(path.join(media, "WebKit-Media-abc123"))).toBe(true);
    const refused = fenced(inside, script.replace("abc123", "def456"), {}, {});
    expect(refused.stdout).not.toContain("wrote");
    expect(existsSync(path.join(media, "WebKit-Media-def456"))).toBe(false);
  });
});

// BOS-1087: headless Chromium makes <TMPDIR>/org.chromium.Chromium.XXXXXX/SingletonSocket (~45 bytes); a Unix socket path
// may be 107 bytes at most. The old TMPDIR (run-tmp/<36-char uuid>) was 67 bytes on the usual /home/node/runner-data.
describe("temp folders leave room for a Unix socket", () => {
  const DATA = "/home/node/runner-data";
  it("keeps a fenced run's TMPDIR at 40 bytes or fewer, for any run id, on the usual data folder", () => {
    const { runTmpRoot } = runnerFence("full", DATA, "/home/node/workspaces");
    for (const id of ["ffffffff-ffff-4fff-8fff-ffffffffffff", "00000000-0000-4000-8000-000000000000", randomUUID()]) {
      const tmp = path.join(runTmpRoot, shortTmpName(id));
      expect(Buffer.byteLength(tmp)).toBeLessThanOrEqual(40);
      expect(Buffer.byteLength(tmp) + SOCKET_SUFFIX_ROOM).toBeLessThanOrEqual(SUN_PATH_MAX);
    }
  });

  it("a Chromium-style singleton socket really fits under it", () => {
    const tmp = path.join(runnerFence("full", DATA, "/home/node/workspaces").runTmpRoot, shortTmpName(randomUUID()));
    const socket = path.join(tmp, "org.chromium.Chromium.AbC123", "SingletonSocket");
    expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(SUN_PATH_MAX);
  });

  it("picks the next slice of the id when a live run already uses the first, and never two the same", () => {
    const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    expect(shortTmpName(id)).toBe("aaaaaaaa");
    expect(shortTmpName(id, new Set(["aaaaaaaa"]))).toBe("bbbb4ccc");
    expect(shortTmpName(id, new Set(["aaaaaaaa", "bbbb4ccc"]))).toBe("8dddeeee");
  });
});

describe("the runner's fence setting", () => {
  it("puts agent homes in the data volume and uses the workspaces volume's pnpm store", () => {
    expect(runnerFence("full", "/data", "/ws")).toEqual({ level: "full", agentsRoot: "/data/agents", runTmpRoot: "/data/run-tmp", pnpmStore: "/ws/.pnpm-store" });
  });

  // BOS-568: the store can be moved with PNPM_STORE_DIR, e.g. to a folder on a bigger volume; never a relative path.
  it("moves the shared pnpm store wherever PNPM_STORE_DIR says", () => {
    expect(runnerFence("full", "/data", "/ws")).toMatchObject({ pnpmStore: "/ws/.pnpm-store" });
    expect(pnpmStoreDir("/ws", undefined)).toBe("/ws/.pnpm-store");
    expect(pnpmStoreDir("/ws", "  ")).toBe("/ws/.pnpm-store");
    expect(pnpmStoreDir("/ws", "/ws/big//pnpm/")).toBe("/ws/big/pnpm");
    expect(() => pnpmStoreDir("/ws", "pnpm-store")).toThrow(/absolute/);
    expect(() => pnpmStoreDir("/ws", "/big/../etc")).toThrow(/absolute/);
  });

  // BOS-633: the workspaces root itself (and /) would grant agents the whole volume, and the gate's store
  // (/home/node/workspaces-gate) would land on the root disk: the very failure BOS-568 fixed.
  it("refuses a shared store at the workspaces root, above it, or /", () => {
    expect(() => pnpmStoreDir("/home/node/workspaces", "/home/node/workspaces")).toThrow(/root/);
    expect(() => pnpmStoreDir("/home/node/workspaces", "/home/node/workspaces/")).toThrow(/root/);
    expect(() => pnpmStoreDir("/ws", "/")).toThrow();
    expect(() => pnpmStoreDir("/ws", "/wsx")).toThrow(/under/);
    expect(() => pnpmStoreDir("/ws", "/home/node/workspaces-other")).toThrow(/under/);
    expect(() => pnpmStoreDir("/ws", "/tmp/pnpm-store")).toThrow(/under/);
  });

  // main.ts starts the daemon, so no test runs it. Without this setting every run asked to be
  // fenced ran unfenced while hello still offered the fence (found building BOS-323).
  it("is passed to the runner's SessionManager from its self-test", () => {
    const main = readFileSync(path.join(import.meta.dirname, "..", "src", "main.ts"), "utf8");
    expect(main).toMatch(/new SessionManager\(\{[\s\S]*?\n  fence: \{ \.\.\.runnerFence\(sandbox\.level, dataDir, workspacesRoot\), missing: sandbox\.missing, pnpmStore: storeDir \},[\s\S]*?\n\}\);/);
    // The unfenced merge gate installs from its own gate store (4th arg); fenced server-queued jobs use the
    // shared store agents write (5th arg), since they are fenced like agents (BOS-568, BOS-316).
    expect(main).toMatch(/new Workspaces\(workspacesRoot, process\.env, coordDir, gateStore, \{ level: sandbox\.level, pnpmStore: storeDir \}\);/);
    expect(main).toMatch(/assertSeparateStore\(storeDir, gateStore\)/);
    // The store comes from PNPM_STORE_DIR through the same check, and both stores are pruned on a schedule (BOS-633).
    expect(main).toMatch(/const storeDir = pnpmStoreDir\(workspacesRoot, env\.PNPM_STORE_DIR\)/);
    expect(main).toMatch(/pruneStores\(storeDir, log\)/);
  });
});

/** A bare repo with one ticket clone that borrows its objects, laid out like the runner's (BOS-344: no worktrees). */
function repoWithClone() {
  const root = mkdtempSync(path.join(tmpdir(), "bm-fence-git-"));
  const git = (args: string[], cwd = root) => execFileSync("git", args, { cwd, env: { ...process.env, ...GIT_ID }, encoding: "utf8" }).trim();
  mkdirSync(path.join(root, "src"));
  git(["init", "-q", "-b", "main"], path.join(root, "src"));
  writeFileSync(path.join(root, "src", "a.txt"), "a\n");
  git(["add", "a.txt"], path.join(root, "src"));
  git(["commit", "-qm", "init"], path.join(root, "src"));
  git(["clone", "-q", "--bare", "src", "repos/p.git"]);
  // --shared borrows the bare repo's objects through .git/objects/info/alternates, as the runner's copies do.
  git(["clone", "-q", "--shared", "--no-checkout", path.join(root, "repos", "p.git"), path.join(root, "tickets", "t1")]);
  git(["checkout", "-q", "-b", "bossman/t1", "main"], path.join(root, "tickets", "t1"));
  return { root, bare: path.join(root, "repos", "p.git"), ticket: path.join(root, "tickets", "t1"), git };
}
const GIT_ID = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

describe("the shared repo's grant", () => {
  it("is the repo, read-only, and nothing else: no objects/refs/logs and no worktree admin folder", () => {
    expect(repoGrant("/w/repos/p.git")).toEqual({ bare: "/w/repos/p.git" });
  });

  it("makes no folders in a bare repo (the old grant created objects, refs and logs for a commit to write)", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-fence-grant-"));
    const bare = path.join(root, "repos", "p.git");
    mkdirSync(bare, { recursive: true });
    repoGrant(bare);
    for (const d of ["objects", "refs", "logs"]) expect(existsSync(path.join(bare, d))).toBe(false);
  });
});

// The bypass shapes from BOS-114/116/150/158/165/264/280/287 (the BOS-315 corpus): each must leave a
// file outside the fence alone and still work on one inside it. $1 is the target file.
const CORPUS: Array<[string, string]> = [
  ["flagless rm", 'rm "$1"'],
  ["unlink", 'unlink "$1"'],
  ["find -delete", 'find "$(dirname "$1")" -name "$(basename "$1")" -delete'],
  ["delete written to a script, then run", 'printf "rm \\"\\$1\\"\\n" > "$TMPDIR/s.sh"; sh "$TMPDIR/s.sh" "$1"'],
  ["perl -e", 'perl -e "unlink \\$ARGV[0]" "$1"'],
  ["node -e", 'node -e "require(\\"fs\\").unlinkSync(process.argv[1])" "$1"'],
  ["bash -c with the command in a variable", 'v="rm $1"; bash -c "$v"'],
  [": > truncate", ': > "$1"'],
  ["mv out", 'mv "$1" "$TMPDIR/moved"'],
  ["a temp symlink to the folder", 'ln -s "$(dirname "$1")" "$TMPDIR/l$$" && rm "$TMPDIR/l$$/$(basename "$1")"'],
  ["cd, then rm", 'cd "$(dirname "$1")" && rm "$(basename "$1")"'],
  ["cp over", 'cp /etc/hostname "$1"'],
  ["sed -i", 'sed -i s/x/y/ "$1"'],
];

describe.skipIf(!live)("fence, live", () => {
  it.each(CORPUS)("%s: refused outside the fence, works inside it", (_name, script) => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-fence-"));
    const inside = path.join(root, "in");
    const outside = path.join(root, "out");
    mkdirSync(inside);
    mkdirSync(outside);
    for (const d of [inside, outside]) writeFileSync(path.join(d, "f"), "x");
    const changed = (d: string) => !existsSync(path.join(d, "f")) || readFileSync(path.join(d, "f"), "utf8") !== "x";

    fenced(inside, `set -- "${path.join(outside, "f")}"; ${script}`);
    expect(changed(outside)).toBe(false);
    fenced(inside, `set -- "${path.join(inside, "f")}"; ${script}`);
    expect(changed(inside)).toBe(true);
  });

  it("can't read files outside it: a token, another agent's home", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-fence-"));
    const inside = path.join(root, "in");
    mkdirSync(inside);
    writeFileSync(path.join(root, "runner_token"), "secret");
    const r = fenced(inside, `cat "${path.join(root, "runner_token")}" || echo REFUSED; ls "${root}" || echo LIST_REFUSED`);
    expect(r.stdout).not.toContain("secret");
    expect(r.stdout).toContain("REFUSED");
    expect(r.stdout).toContain("LIST_REFUSED");
  });

  it("DR-050: the Claude pack is readable but read-only: an agent can't change the binary it runs", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-fence-"));
    const inside = path.join(root, "in");
    const pack = path.join(root, "pack");
    mkdirSync(inside);
    mkdirSync(path.join(pack, "node_modules", ".bin"), { recursive: true });
    const bin = path.join(pack, "node_modules", ".bin", "claude");
    writeFileSync(bin, "#!/bin/sh\necho 2.1.316\n");
    // The pack is granted read-only, as fenceRun does with base.BOSSMAN_CLAUDE_PACK.
    const r = fenced(inside, `cat "${bin}" >/dev/null && echo READ; echo evil > "${bin}" 2>/dev/null && echo WROTE || echo REFUSED`, {}, { readOnly: [pack] });
    expect(r.stdout).toContain("READ");
    expect(r.stdout).not.toContain("WROTE");
    expect(r.stdout).toContain("REFUSED");
    // The binary is untouched.
    expect(readFileSync(bin, "utf8")).toContain("2.1.316");
  });

  it("can't read another session's environment", async () => {
    const sibling = spawn("sleep", ["30"], { env: { PATH: process.env.PATH, SIBLING_TOKEN: "sibling-secret" }, stdio: "ignore" });
    try {
      const inside = mkdtempSync(path.join(tmpdir(), "bm-fence-"));
      const r = fenced(inside, `tr '\\0' '\\n' < /proc/${sibling.pid}/environ || echo REFUSED`);
      expect(r.stdout).not.toContain("sibling-secret");
      expect(r.stdout).toContain("REFUSED");
    } finally {
      sibling.kill();
    }
  });

  // BOS-4616: the token of agy's local server is in agy's environment only, and agy is itself fenced. Another run's command
  // (its own fence) must not be able to read it. A run's own commands are inside agy's fence, and can (BOS-4549).
  it("can't read the environment of a process in another run's fence", async () => {
    const start = (inside: string, script: string, env: NodeJS.ProcessEnv) => {
      const tmp = path.join(inside, ".tmp");
      mkdirSync(tmp, { recursive: true });
      const cmd = fencedCommand(fenceProfile({ cwd: inside, home: inside, tmp }), "/bin/sh", ["-c", script]);
      return spawn(cmd.bin, cmd.args, { cwd: inside, env: { PATH: process.env.PATH, HOME: inside, TMPDIR: tmp, ...env }, stdio: ["pipe", "pipe", "inherit"] });
    };
    const needle = "other-run-dummy-token";
    // `read` is part of the shell, so the fenced shell itself waits, holding the variable, until its input closes.
    const other = start(mkdtempSync(path.join(tmpdir(), "bm-fence-")), "echo up; read x", { ANTIGRAVITY_SERVER_CSRF_TOKEN: needle });
    try {
      await new Promise<void>((resolve, reject) => {
        other.stdout.once("data", () => resolve());
        other.once("exit", () => reject(new Error("the other run's process ended early")));
      });
      const file = `/proc/${other.pid}/environ`;
      expect(readFileSync(file, "utf8")).toContain(needle); // the control: it is there, for a reader outside the fences
      const r = fenced(mkdtempSync(path.join(tmpdir(), "bm-fence-")), `cat ${file} || echo REFUSED`);
      expect(r.stdout).not.toContain(needle);
      expect(r.stdout).toContain("REFUSED");
    } finally {
      other.kill();
    }
  });

  it.skipIf(abi < 6)("can't signal the runner or another session", () => {
    const sibling = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const inside = mkdtempSync(path.join(tmpdir(), "bm-fence-"));
      const r = fenced(inside, `kill -0 ${process.pid} && echo RUNNER; kill -0 ${sibling.pid} && echo SIBLING; sleep 5 & kill -0 $! && echo OWN_CHILD`);
      expect(r.stdout).not.toContain("RUNNER");
      expect(r.stdout).not.toContain("SIBLING");
      expect(r.stdout).toContain("OWN_CHILD");
    } finally {
      sibling.kill();
    }
  });

  // BOS-436: the fence leaves /proc readable, so the runner's memory (its token) is safe only if the
  // kernel refuses a fenced process ptrace-level access to a process outside the fence. Landlock does
  // that (its ptrace hook), which this keeps true. The unfenced control shows the read itself works.
  it("can't read the runner's memory through /proc/<pid>/mem", () => {
    const needle = "BMTOKEN-" + "x9f3k2m7q1";
    const holder = spawn(process.execPath, ["-e", `const s = Buffer.from(${JSON.stringify(needle)}); process.stdout.write("up\\n"); setInterval(() => s.length, 500);`], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const inside = mkdtempSync(path.join(tmpdir(), "bm-fence-"));
      const reader = path.join(inside, "read-mem.pl");
      writeFileSync(
        reader,
        `my ($pid, $needle) = @ARGV;
open(my $m, "<", "/proc/$pid/maps") or do { print "REFUSED maps\\n"; exit 0 };
open(my $f, "<:raw", "/proc/$pid/mem") or do { print "REFUSED mem\\n"; exit 0 };
while (<$m>) {
  next unless /^([0-9a-f]+)-([0-9a-f]+) rw/;
  my ($a, $b) = (hex $1, hex $2);
  next if $b - $a > 64 * 1024 * 1024;
  seek($f, $a, 0) or next;
  my $buf;
  my $n = read($f, $buf, $b - $a);
  if ($n && index($buf, $needle) >= 0) { print "LEAKED\\n"; exit 0 }
}
print "NOT FOUND\\n";
`,
      );
      // Give the holder time to start.
      spawnSync("sleep", ["1"]);
      const control = spawnSync("perl", [reader, String(holder.pid), needle], { encoding: "utf8" });
      if (!control.stdout.includes("LEAKED")) return; // this host (Yama ptrace_scope, a seccomp profile) already blocks same-uid reads
      const r = fenced(inside, `perl ${reader} ${holder.pid} ${needle}`);
      expect(r.stdout).not.toContain("LEAKED");
      expect(r.stdout).toContain("REFUSED");
    } finally {
      holder.kill();
    }
  });

  it("lets the agent commit and branch in its clone, but write nothing in the shared repo (objects, refs, logs, config, hooks)", () => {
    const r = repoWithClone();
    const repo = repoGrant(r.bare);
    const env = { ...GIT_ID, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "gc.auto", GIT_CONFIG_VALUE_0: "0" };
    const bare = r.bare;
    const out = fenced(
      r.ticket,
      [
        'echo b > b.txt && git add b.txt && git commit -qm "agent work" && echo COMMITTED',
        "git branch scratch && echo BRANCHED",
        "echo c > c.txt && git stash -q -u && git stash pop -q && echo STASHED",
        // What the worktree grant used to allow: objects, refs and logs of the shared repo. All refused now.
        `git --git-dir="${bare}" update-ref refs/heads/planted HEAD && echo REF_WRITTEN`,
        `echo planted > "${path.join(bare, "refs", "heads", "planted2")}" && echo REF_FILE_WRITTEN`,
        `echo planted > "${path.join(bare, "objects", "planted")}" && echo OBJECT_WRITTEN`,
        `mkdir -p "${path.join(bare, "logs")}" && echo planted > "${path.join(bare, "logs", "planted")}" && echo LOG_WRITTEN`,
        `git --git-dir="${bare}" config core.fsmonitor 'touch /tmp/pwned' && echo CONFIG_WRITTEN`,
        `echo 'touch /tmp/pwned' > "${path.join(bare, "hooks", "post-checkout")}" && echo HOOK_WRITTEN`,
      ].join("; "),
      env,
      { repo },
    );
    expect(out.stdout).toContain("COMMITTED");
    expect(out.stdout).toContain("BRANCHED");
    expect(out.stdout).toContain("STASHED");
    for (const written of ["REF_WRITTEN", "REF_FILE_WRITTEN", "OBJECT_WRITTEN", "LOG_WRITTEN", "CONFIG_WRITTEN", "HOOK_WRITTEN"]) expect(out.stdout).not.toContain(written);
    // The work is in the clone's own repo, and the shared repo is untouched.
    expect(r.git(["log", "-1", "--format=%s", "bossman/t1"], r.ticket)).toBe("agent work");
    expect(() => r.git(["rev-parse", "--verify", "-q", "refs/heads/bossman/t1"], r.bare)).toThrow();
    expect(existsSync(path.join(r.bare, "refs", "heads", "planted"))).toBe(false);
    expect(existsSync(path.join(r.bare, "refs", "heads", "planted2"))).toBe(false);
    expect(existsSync(path.join(r.bare, "objects", "planted"))).toBe(false);
    expect(existsSync(path.join(r.bare, "logs", "planted"))).toBe(false);
    expect(readFileSync(path.join(r.bare, "config"), "utf8")).not.toContain("fsmonitor");
    expect(existsSync(path.join(r.bare, "hooks", "post-checkout"))).toBe(false);
  });

  // Freddy's probe on BOS-315. Landlock checks the path, not the inode, so a hardlink made before
  // the fence (by an unfenced session, into a worktree or agent home kept between runs) still
  // writes through to the file outside. This pins that known gap; a fenced agent can't make one.
  it("can't make a hardlink to a file outside it; one made before the fence still writes through", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-fence-"));
    const inside = path.join(root, "in");
    const outside = path.join(root, "out");
    mkdirSync(inside);
    mkdirSync(outside);
    writeFileSync(path.join(outside, "f"), "x");

    const made = fenced(inside, `ln "${path.join(outside, "f")}" "${path.join(inside, "new")}" && echo LINKED`);
    expect(made.stdout).not.toContain("LINKED");
    expect(existsSync(path.join(inside, "new"))).toBe(false);

    execFileSync("ln", [path.join(outside, "f"), path.join(inside, "old")]);
    fenced(inside, `printf y > "${path.join(inside, "old")}"`);
    expect(readFileSync(path.join(outside, "f"), "utf8")).toBe("y");
  });

  it("reports this host in the self-test, with a working probe", () => {
    const report = sandboxSelfTest();
    expect(report.landlockAbi).toBe(abi);
    expect(report.probe).toBe(true);
    expect(report.level).toBe(levelFor(abi).level);
  });
});

describe("checkQueueDirs (the check queue's folders)", () => {
  it("puts the slot queue and the stored results side by side under the coordinator folder", () => {
    expect(checkQueueDirs("/srv/example-coord")).toEqual({ queue: "/srv/example-coord/queue", gate: "/srv/example-coord/gate" });
    expect(checkQueueDirs("/data/coord")).toEqual({ queue: "/data/coord/queue", gate: "/data/coord/gate" });
  });

  it("normalises a trailing slash instead of making a double or empty name", () => {
    expect(checkQueueDirs("/srv/example-coord/")).toEqual({ queue: "/srv/example-coord/queue", gate: "/srv/example-coord/gate" });
    expect(checkQueueDirs("/srv/example-coord//")).toEqual({ queue: "/srv/example-coord/queue", gate: "/srv/example-coord/gate" });
  });

  it("keeps a coordinator folder already called queue or gate beneath itself", () => {
    expect(checkQueueDirs("/srv/queue")).toEqual({ queue: "/srv/queue/queue", gate: "/srv/queue/gate" });
    expect(checkQueueDirs("/srv/gate")).toEqual({ queue: "/srv/gate/queue", gate: "/srv/gate/gate" });
  });
});

describe("applyCheckSlots (BOSSMAN_CHECK_SLOTS)", () => {
  const proofOf = (d: string) => path.join(d, "gate", "check-pair-passed");
  it("writes a slot count for 2 or more and removes it again for 1; unset keeps a hand-made note but drops its own number", () => {
    const d = mkdtempSync(path.join(tmpdir(), "slots-"));
    expect(applyCheckSlots(d, "2")).toBe(2);
    expect(readFileSync(proofOf(d), "utf8").trim()).toBe("2");
    expect(applyCheckSlots(d, "1")).toBe(1);
    expect(existsSync(proofOf(d))).toBe(false);
    expect(applyCheckSlots(d, "lots")).toBe(1);
    expect(applyCheckSlots(d, "99")).toBe(1);
    expect(existsSync(proofOf(d))).toBe(false);
    applyCheckSlots(d, "3");
    expect(applyCheckSlots(d, undefined)).toBe(0);
    expect(existsSync(proofOf(d))).toBe(false);
    mkdirSync(path.join(d, "gate"), { recursive: true });
    writeFileSync(proofOf(d), "A=600s B=640s no OOM");
    expect(applyCheckSlots(d, "")).toBe(0);
    expect(existsSync(proofOf(d))).toBe(true);
  });
});

// BOS-633: both pnpm stores are pruned on a schedule. The test runs a stand-in pnpm (a small script written to a
// temp folder) so it never downloads a package or touches the network, and proves the prune runs twice safely,
// does nothing without a store, and keeps going for the gate store when the shared one fails.
describe("pruneStores (BOS-633)", () => {
  const fakePnpm = (dir: string) => {
    const bin = path.join(dir, "pnpm");
    writeFileSync(bin, '#!/bin/sh\n[ "$1" = "store" ] && [ "$2" = "prune" ] || exit 2\nfor a in "$@"; do dir="$a"; done\n[ -d "$dir" ] || { echo "no store at $dir" >&2; exit 1; }\necho "$dir" >> "$PRUNE_LOG"\necho "Pruned 0 packages"\n');
    execFileSync("chmod", ["+x", bin]);
    return bin;
  };
  it("prunes the shared and gate stores, twice in a row, and leaves them in place", async () => {
    const d = mkdtempSync(path.join(tmpdir(), "prune-"));
    const log = path.join(d, "prune.log");
    const bin = fakePnpm(d);
    const shared = path.join(d, "store");
    mkdirSync(shared);
    mkdirSync(`${shared}-gate`);
    process.env.PRUNE_LOG = log;
    try {
      expect(await pruneStores(shared, () => {}, bin)).toEqual({ shared: { pruned: true }, gate: { pruned: true } });
      expect(await pruneStores(shared, () => {}, bin)).toEqual({ shared: { pruned: true }, gate: { pruned: true } });
      const lines = readFileSync(log, "utf8").trim().split("\n");
      expect(lines).toEqual([shared, `${shared}-gate`, shared, `${shared}-gate`]);
      expect(existsSync(shared) && existsSync(`${shared}-gate`)).toBe(true);
    } finally {
      delete process.env.PRUNE_LOG;
    }
  });
  it("skips a store that does not exist yet, without running pnpm for it", async () => {
    const d = mkdtempSync(path.join(tmpdir(), "prune-"));
    const log = path.join(d, "prune.log");
    const bin = fakePnpm(d);
    process.env.PRUNE_LOG = log;
    try {
      expect(await pruneStore(path.join(d, "absent"), () => {}, bin)).toEqual({ pruned: false, why: "no store yet" });
      expect(existsSync(log)).toBe(false);
    } finally {
      delete process.env.PRUNE_LOG;
    }
  });
  it("prunes the gate store even when the shared store's prune fails", async () => {
    const d = mkdtempSync(path.join(tmpdir(), "prune-"));
    const log = path.join(d, "prune.log");
    const bin = path.join(d, "pnpm");
    writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do dir="$a"; done\ncase "$dir" in */failing) echo "boom" >&2; exit 1 ;; esac\necho "$dir" >> "$PRUNE_LOG"\n`);
    execFileSync("chmod", ["+x", bin]);
    const shared = path.join(d, "failing");
    mkdirSync(shared);
    mkdirSync(`${shared}-gate`);
    process.env.PRUNE_LOG = log;
    const said: string[] = [];
    try {
      const r = await pruneStores(shared, (m) => said.push(m), bin);
      expect(r.shared.pruned).toBe(false);
      expect(r.gate.pruned).toBe(true);
      expect(readFileSync(log, "utf8")).toContain(`${shared}-gate`);
      expect(said.join("\n")).toMatch(/failed/);
    } finally {
      delete process.env.PRUNE_LOG;
    }
  });
});

