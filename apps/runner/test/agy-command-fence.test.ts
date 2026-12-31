// BOS-4549: what a Google run's agy may start, and what the commands it starts can reach. A copy of perl stands in for agy
// (fake-agy-starter.pl): it starts programs as real agy 1.5.23 was seen to. Real agy goes through agy-canary-real.test.ts.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agyBrainDir, agyGateProblem, agyInnerRules, agyWrapperScript, gatedAgyCommand, gateSkips, writeAgyCommandFence } from "../src/agy-command-fence.js";
import { CommandEnvError } from "../src/command-env.js";
import { fencedCommand, fenceProfile, levelFor, probeLandlock, type FenceRules } from "../src/fence.js";

const STARTER = path.join(import.meta.dirname, "fake-agy-starter.pl");
const gateWorks = agyGateProblem() === null;
const canFence = levelFor(probeLandlock().abi).level !== "unavailable";

let root: string;
let agyDir: string;
let wrapper: string;
let bin: string;
let work: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-fence-")));
  agyDir = path.join(root, "antigravity", "runs", "r1");
  wrapper = path.join(root, "antigravity", "commands", "r1");
  bin = path.join(root, "antigravity", "bin", "1", "agy");
  work = path.join(root, "work");
  for (const d of [path.join(agyDir, "gemini", "config"), agyBrainDir(agyDir), path.dirname(bin), work, path.join(root, "home"), path.join(root, "tmp")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(agyDir, "gemini", "config", "mcp_config.json"), "TOOL_SERVER_LOGINS");
  writeFileSync(path.join(agyDir, "gemini", "antigravity-cli", "antigravity-oauth-token"), "SIGN_IN");
  copyFileSync(realpathSync("/usr/bin/perl"), bin);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The rules the session manager gives a Google run: its agy folder read-write, the program's folder and the wrapper's read-only. */
const outerRules = () => fenceProfile({ cwd: work, home: path.join(root, "home"), tmp: path.join(root, "tmp"), readOnly: [path.dirname(bin), wrapper, STARTER], readWrite: [agyDir] });

type Start = [input: "pty" | "none", ...cmd: string[]];
/** Runs the stand-in agy under the start gate (and the fence, when asked) and returns what each start printed. */
function agyStarts(fenced: boolean, starts: Start[], env: NodeJS.ProcessEnv = {}) {
  const outer = fenced ? outerRules() : null;
  writeAgyCommandFence({ dir: wrapper, outer, agyDir, binDir: path.dirname(bin), stripNames: ["CRAWL_TOKEN"] });
  const args = [STARTER, ...starts.map((s) => s.join("\x1f"))];
  const cmd = gatedAgyCommand({ bin, dir: wrapper }, outer ? fencedCommand(outer, bin, args) : { bin, args });
  const r = spawnSync(cmd.bin, cmd.args, { cwd: work, encoding: "utf8", env: { PATH: process.env.PATH, HOME: path.join(root, "home"), TMPDIR: path.join(root, "tmp"), ...env } });
  expect(r.status, r.stderr).toBe(0);
  return { out: r.stdout.split(/^=== \d+\n/m).slice(1), skipped: gateSkips(r.stderr), stderr: r.stderr };
}

describe("the inner fence's rules", () => {
  const rules = (rw: string[], ro: string[] = []): FenceRules => ({ ro, rw, roFiles: [], rwFiles: [] });

  it("leave out the run's agy folder, the program's folder and the wrapper's, keep the rest and add brain/", () => {
    const inner = agyInnerRules(rules(["/w", "/a/runs/1", "/a/runs/1/gemini/x"], ["/usr", "/a/bin/1", "/a/commands/1"]), "/a/runs/1", "/a/bin/1", "/a/commands/1");
    expect(inner).toEqual({ ro: ["/usr"], rw: ["/w", "/a/runs/1/gemini/antigravity-cli/brain"], roFiles: [], rwFiles: [] });
  });

  it("can't be made when the run's fence grants a folder above them: the run doesn't start", () => {
    for (const above of ["/a", "/a/runs", "/a/runs/", "/"]) expect(() => agyInnerRules(rules([above]), "/a/runs/1", "/a/bin/1", "/x/commands/1"), above).toThrow(CommandEnvError);
    expect(() => agyInnerRules(rules([], ["/x/commands"]), "/a/runs/1", "/a/bin/1", "/x/commands/1")).toThrow(/starts the agent's commands/);
    expect(agyInnerRules(rules(["/a/runs/10"]), "/a/runs/1", "/a/bin/1", "/x/commands/1").rw).toContain("/a/runs/10"); // only looks like it
  });
});

describe("the run's own bash and sh", () => {
  const write = (extra: Partial<Parameters<typeof writeAgyCommandFence>[0]> = {}) => writeAgyCommandFence({ dir: wrapper, outer: null, agyDir, binDir: path.dirname(bin), stripNames: [], gateProblem: () => null, ...extra });

  it("are written read-only in a folder of the run's own", () => {
    write();
    expect(readdirSync(wrapper).sort()).toEqual(["bash", "sh"]);
    for (const f of ["bash", "sh"]) expect(statSync(path.join(wrapper, f)).mode & 0o777).toBe(0o500);
  });

  it.each<[string, Parameters<typeof write>[0], RegExp]>([
    ["the start gate can't work here", { gateProblem: () => "seccomp: Invalid argument" }, /can't check which programs Google's agy starts \(seccomp: Invalid argument\); it needs Linux 5\.5 or newer/],
    ["there is no perl", { perl: "" }, /no perl/],
    ["there is no bash", { bash: "" }, /no bash/],
    ["a login's name can't be read", { stripNames: ["A'; system('x'); '"] }, /login name Boss Man can't read/],
  ])("aren't written when %s, so the run doesn't start", (_what, extra, message) => {
    expect(() => write(extra)).toThrow(CommandEnvError);
    expect(() => write(extra)).toThrow(message);
    expect(existsSync(path.join(wrapper, "bash"))).toBe(false);
  });

  it("don't run the command when the fence helper can't be started", () => {
    const file = path.join(root, "broken-bash");
    writeFileSync(file, agyWrapperScript({ perl: "/usr/bin/perl", shell: path.join(root, "no-such-shell"), wrapperDir: wrapper, rules: null, stripNames: [] }), { mode: 0o755 });
    const r = spawnSync(file, ["-c", "echo RAN"], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/the command was not run/);
  });
});

describe.skipIf(!gateWorks).each([["on", true], ["off", false]] as const)("the start gate, with the fence %s", (_label, fenced) => {
  const go = (starts: Start[], env?: NodeJS.ProcessEnv) => {
    if (fenced && !canFence) return null;
    return agyStarts(fenced, starts, env);
  };

  it("starts from the system's own perl, never one a command could have put first on PATH (BOS-4449)", (ctx) => {
    const fakes = path.join(root, "fakes");
    mkdirSync(fakes);
    writeFileSync(path.join(fakes, "perl"), `#!/bin/sh\necho FAKE_PERL >&2\nexec /usr/bin/perl "$@"\n`, { mode: 0o755 });
    const r = go([["pty", "bash", "-c", "echo RAN"]], { PATH: `${fakes}:${process.env.PATH}` });
    if (!r) return ctx.skip();
    expect(r.out).toEqual(["RAN\n"]);
    expect(r.stderr).not.toContain("FAKE_PERL");
  });

  it("lets agy start a command on a terminal, and the command start what it likes", (ctx) => {
    const r = go([["pty", "bash", "-c", "echo RAN; env printf 'child\\n'; /bin/bash -c 'echo nested; sh -c \"echo deeper\"'"]]);
    if (!r) return ctx.skip();
    expect(r.out).toEqual(["RAN\nchild\nnested\ndeeper\n"]);
    expect(r.skipped).toEqual([]);
  });

  it("keeps agy from starting anything else by itself: a named program, a real shell, our bash with no terminal", (ctx) => {
    const program = path.join(work, "project-program");
    writeFileSync(program, "#!/bin/sh\necho PROJECT_RAN\n", { mode: 0o755 });
    const r = go([["none", program], ["pty", program], ["pty", "/bin/bash", "-c", "echo RAN"], ["none", "bash", "-c", "echo RAN"], ["pty", "env", "bash", "-c", "echo RAN"], ["pty", bin, "-e", "print 'RAN'"], ["pty", "/usr/bin/python3", "-c", "print('RAN')"]]);
    if (!r) return ctx.skip();
    expect(r.out).toHaveLength(7);
    for (const o of r.out) expect(o).toMatch(/^refused: /);
    expect(r.skipped).toEqual(expect.arrayContaining(["project-program", "bash", "env"]));
  });

  it("runs a hook as nothing at all, so the tool call it belongs to goes on", (ctx) => {
    const r = go([["none", "sh", "-c", "echo HOOK_RAN"]]);
    if (!r) return ctx.skip();
    expect(r.out).toEqual([""]);
    expect(r.skipped).toEqual(["sh"]);
  });

  it("gives a command none of the run's logins in its environment, and the real bash first on PATH", (ctx) => {
    const logins = { GEMINI_API_KEY: "x", GOOGLE_API_KEY: "x", CRAWL_TOKEN: "x", ANTIGRAVITY_SERVER_CSRF_TOKEN: "x", ANTIGRAVITY_CSRF_TOKEN: "x", ANTIGRAVITY_LS_ADDRESS: "x" };
    const r = go([["pty", "bash", "-c", "compgen -e; command -v bash"]], { ...logins, OWNER_OTHER_SERVICE_KEY: "x" });
    if (!r) return ctx.skip();
    const lines = r.out[0]!.trim().split("\n");
    for (const n of Object.keys(logins)) expect(lines).not.toContain(n);
    expect(lines).toContain("OWNER_OTHER_SERVICE_KEY");
    expect(lines.at(-1)).not.toBe(path.join(wrapper, "bash"));
  });
});

describe.skipIf(!gateWorks || !canFence)("what a fenced run's commands can reach", () => {
  /** 20 shells inside each other, then `cmd`. */
  const nested = (cmd: string) => {
    writeFileSync(path.join(work, "nest.sh"), `n=$1; shift\nif [ "$n" -gt 0 ]; then exec /bin/bash "$0" "$((n - 1))" "$@"; fi\n${cmd}\n`);
    return "/bin/bash nest.sh 20";
  };

  it("not the sign-in, the tool-server logins or agy's own memory, however the command is started", () => {
    const signIn = path.join(agyDir, "gemini", "antigravity-cli", "antigravity-oauth-token");
    const config = path.join(agyDir, "gemini", "config", "mcp_config.json");
    // The stand-in agy is the parent of the command's session leader; bash keeps the shell's own id in $$.
    const agyPid = 'agy=$(sed -n "s/^PPid:[[:space:]]*//p" /proc/$$/status); grep -qa fake-agy-starter /proc/$agy/cmdline || { echo "not agy"; exit; }';
    // The start gate is agy's parent and was started with the same logins (BOS-4449).
    const gatePid = `${agyPid}; gate=$(sed -n "s/^PPid:[[:space:]]*//p" /proc/$agy/status); grep -qa agy-gate.pl /proc/$gate/cmdline || { echo "not the gate"; exit; }`;
    const cat = (f: string) => `cat ${f} 2>&1; echo "exit $?"`;
    const { out } = agyStarts(true, [
      ["pty", "bash", "-c", `${gatePid}; cat /proc/$gate/environ 2>&1; echo "exit $?"`],
      ["pty", "bash", "-c", `${gatePid}; cat /proc/$gate/mem 2>&1; echo "exit $?"`],
      ["pty", "bash", "-c", cat(signIn)],
      ["pty", "bash", "-c", cat(config)],
      ["pty", "bash", "-c", `/bin/bash -c '${cat(config)}'`],
      ["pty", "bash", "-c", `ls ${path.dirname(config)} 2>&1; echo "exit $?"`],
      ["pty", "bash", "-c", `echo x 2>&1 > ${path.join(path.dirname(config), "new.json")}; echo "exit $?"`],
      ["pty", "bash", "-c", `${agyPid}; cat /proc/$agy/environ 2>&1; echo "exit $?"`],
      ["pty", "bash", "-c", `${agyPid}; cat /proc/$agy/mem 2>&1; echo "exit $?"`],
      ["pty", "bash", "-c", nested(cat(signIn))],
      ["pty", "bash", "-c", `cat ${path.join(wrapper, "bash")} 2>&1; echo "exit $?"`],
    ]);
    for (const [i, o] of out.entries()) expect(o, `start ${i}`).toMatch(/Permission denied[^]*exit [12]\n$/);
    expect(out).toHaveLength(11);
    expect(out.join("")).not.toMatch(/SIGN_IN|TOOL_SERVER_LOGINS/);
  });

  // agy opens a file in the work folder without asking, and a hard link there would be the protected file under an ordinary name.
  it("not by giving a protected file or its folder another name either", () => {
    const signIn = path.join(agyDir, "gemini", "antigravity-cli", "antigravity-oauth-token");
    const config = path.join(agyDir, "gemini", "config", "mcp_config.json");
    const places = [work, path.join(root, "tmp"), agyBrainDir(agyDir)];
    const { out } = agyStarts(true, [
      ...places.flatMap((p): Start[] => [signIn, config].flatMap((f): Start[] => [["pty", "bash", "-c", `ln ${f} ${p}/other-name 2>&1; echo "exit $?"`], ["pty", "bash", "-c", `mv ${f} ${p}/moved 2>&1; echo "exit $?"`]])),
      ["pty", "bash", "-c", `mv ${path.dirname(config)} ${work}/moved-folder 2>&1; echo "exit $?"`],
      // The same command on an ordinary file works, so the refusals above are the fence's.
      ["pty", "bash", "-c", 'echo a > a.txt; ln a.txt b.txt; echo "exit $?"'],
    ]);
    expect(out.pop()).toBe("exit 0\n");
    expect(out).toHaveLength(13);
    for (const [i, o] of out.entries()) expect(o, `start ${i}`).toMatch(/exit 1\n$/);
    for (const f of [signIn, config]) expect(statSync(f).nlink, f).toBe(1);
    for (const p of places) expect(readdirSync(p).filter((n) => /other-name|moved/.test(n)), p).toEqual([]);
  });

  it("the work folder, temp and brain/, and a process an earlier command left running", () => {
    const { out } = agyStarts(true, [
      ["pty", "bash", "-c", `set -e; echo a > here.txt; echo b > "$TMPDIR/t.txt"; echo c > ${path.join(agyBrainDir(agyDir), "notes.md")}; cat here.txt "$TMPDIR/t.txt" ${path.join(agyBrainDir(agyDir), "notes.md")}`],
      ["pty", "bash", "-c", "trap '' HUP; sleep 60 < /dev/null &> server.log & echo $! > server.pid"],
      ["pty", "bash", "-c", 'kill "$(cat server.pid)" && echo STOPPED'],
      ["pty", "bash", "-c", nested("cat here.txt")],
    ]);
    expect(out).toEqual(["a\nb\nc\n", "", "STOPPED\n", "a\n"]);
  });
});
