// BOS-4549 (DR-098 way A): what a Google run's agy may start, and what its commands can reach.
//
// The run's fence grants agy its own run folder (`<agyDir>`: the run's copy of the Google sign-in in
// `gemini/antigravity-cli`, and Boss Man's and the company's tool-server logins in `gemini/config/mcp_config.json`), because
// agy reads and refreshes the sign-in and watches the config while it runs. Two kinds of program run under agy, and neither may
// read those files, or agy's own /proc/<pid>/environ and /proc/<pid>/mem:
//
// 1. The agent's shell commands. agy starts each one as `bash -c ...` found on PATH (it ignores $SHELL; BOS-4451, real agy
//    1.5.23). agy's PATH starts with a folder holding a `bash` of our own, which:
//      - takes its own folder out of PATH, so a shell the command starts is the real one and inherits the same inner fence
//        (no second layer per nested shell: Linux allows 16, and BOS-4451 measured 20-deep nesting this way);
//      - takes out of the environment GEMINI_API_KEY, GOOGLE_API_KEY, every ANTIGRAVITY_* name and the run's tool-server login
//        names. agy's local language server runs in the outer fence and would read files for a caller that holds the token Boss
//        Man starts agy with (ANTIGRAVITY_SERVER_CSRF_TOKEN, BOS-4616, agy-server-check.ts): the prefix covers that name and
//        the ones agy sets for its commands itself (ANTIGRAVITY_CSRF_TOKEN, ANTIGRAVITY_LS_ADDRESS);
//      - starts the fence helper with the run's own rules minus `<agyDir>`, the agy binary's folder and the wrapper's own, plus
//        `brain/` (agy's artifacts and long command output, which the model reads back with commands) read-write, and the real
//        shell inside it. A Landlock domain inside agy's own means the kernel refuses /proc/<agy>/environ and mem to the
//        command (a process may only read another's memory when it is in the same domain or a child of the reader's).
// 2. Programs a project's own files name (.agents/hooks.json, .agents/mcp_config.json, .agents/plugins). agy starts them by
//    itself with no permission request, in its own fence. The start gate (fence/agy-gate.pl) refuses them: under it agy can
//    start our `bash` on a terminal, as its commands have, and our `sh`, which does nothing (agy runs hooks with it, and a hook
//    that can't start makes every tool call fail).
//
// --no-scope: every top-level command gets its own inner domain. With scoping on, a command could not signal, or connect to an
// abstract unix socket of, a process an earlier command started (a dev server, a browser), which ordinary work does.
//
// Fence off (or a host that can't fence): the gate and the environment part still hold, but there is no inner fence, so a
// command can read what the runner's user can, the run's agy folder included.
//
// All of it fails closed: with no gate, fence helper or real shell, the run or the command doesn't start.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CommandEnvError } from "./command-env.js";
import { FENCE_PERL, fencedCommand, type FenceRules } from "./fence.js";

/** Names taken out of every command's environment besides the run's tool-server logins. ANTIGRAVITY_ is a prefix: all of them go. */
export const AGY_COMMAND_STRIP = ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
export const AGY_COMMAND_STRIP_PREFIX = "ANTIGRAVITY_";
/** The folder agy keeps a conversation's artifacts and long command output in; the one part of agy's folder commands keep. */
export const agyBrainDir = (agyDir: string) => path.join(agyDir, "gemini", "antigravity-cli", "brain");

/** The start gate. Runs outside the run's fence, as agy's parent. */
export const AGY_GATE = fileURLToPath(new URL("./fence/agy-gate.pl", import.meta.url));

/**
 * `command` (the fence helper starting agy, or agy itself) under the start gate, with `dir` first on its PATH. The gate's Perl
 * is started by its fixed path (BOS-4449): it holds the run's logins, and a folder on PATH may be the agents' own to write.
 */
export function gatedAgyCommand(o: { bin: string; dir: string }, command: { bin: string; args: string[] }): { bin: string; args: string[] } {
  return { bin: FENCE_PERL, args: [AGY_GATE, "--bin", o.bin, "--dir", o.dir, "--", command.bin, ...command.args] };
}

/** Why this machine can't run the start gate, or null when it can (it needs Linux 5.5 and perl; Docker's default profiles allow it). */
export function agyGateProblem(perl = FENCE_PERL): string | null {
  const r = spawnSync(perl, [AGY_GATE, "--probe"], { encoding: "utf8", timeout: 10_000 });
  try {
    const out = JSON.parse(r.stdout) as { ok: boolean; error: string | null };
    return out.ok ? null : (out.error ?? "no reason given");
  } catch {
    return r.error ? r.error.message : "its check gave no answer";
  }
}
let gateWorks = false;

/** The programs the gate kept agy from starting, from what it printed (fence/agy-gate.pl, `note_skipped`). */
export const gateSkips = (stderr: string): string[] => [...stderr.matchAll(/agy-gate: skipped ([A-Za-z0-9._-]+)\n/g)].map((m) => m[1]!);

/** agy's own process: the gate's only child (it starts as the fence helper, which becomes agy). Null when it has gone. */
export function gatedAgyPid(gatePid: number): number | null {
  for (const p of readdirSync("/proc")) {
    if (!/^\d+$/.test(p)) continue;
    try {
      // "pid (name) state ppid ...": the name may hold spaces and brackets, so count from the last bracket.
      const stat = readFileSync(`/proc/${p}/stat`, "utf8");
      if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === gatePid) return Number(p);
    } catch {
      // gone between the listing and the read
    }
  }
  return null;
}

const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/**
 * The inner fence's rules: the run's rules with `<agyDir>`, the binary's folder and the wrapper's folder (and anything inside
 * them) taken out and `brain/` added. A rule that covers `<agyDir>` or the wrapper from above (an ancestor) can't be narrowed,
 * so the run doesn't start.
 */
export function agyInnerRules(outer: FenceRules, agyDir: string, binDir: string, wrapperDir: string): FenceRules {
  const agy = path.resolve(agyDir);
  const wrapper = path.resolve(wrapperDir);
  const out = [agy, path.resolve(binDir), wrapper];
  const keep = (list: string[]) =>
    list.filter((raw) => {
      const p = path.resolve(raw);
      if (out.some((d) => inside(p, d))) return false;
      if (inside(agy, p)) throw new CommandEnvError(`the run's fence grants ${p}, which holds the run's Google sign-in copy, so the agent's commands can't be kept from it`);
      if (inside(wrapper, p)) throw new CommandEnvError(`the run's fence grants ${p}, which holds what starts the agent's commands, so they can't be kept from it`);
      return true;
    });
  return { ro: keep(outer.ro), rw: [...keep(outer.rw), agyBrainDir(agy)], roFiles: keep(outer.roFiles), rwFiles: keep(outer.rwFiles) };
}

/** A Perl single-quoted string; a path with a NUL or a line break is refused (no path the runner makes has one). */
function q(s: string): string {
  if (/[\0\n\r]/.test(s)) throw new CommandEnvError("a folder of this run has a name Boss Man can't pass to the command fence");
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const firstExisting = (list: string[]) => list.find((p) => existsSync(p));

/**
 * The wrapper's text: a Perl script (perl-base is in every runner image; the fence helper is Perl too) that runs `shell`
 * inside the inner fence, or just runs it when `rules` is null (a run with no fence). Exported for the tests.
 */
export function agyWrapperScript(o: { perl: string; shell: string; wrapperDir: string; rules: FenceRules | null; stripNames: string[] }): string {
  for (const n of o.stripNames) if (!NAME.test(n)) throw new CommandEnvError("a tool server in this run's list has a login name Boss Man can't read, so it can't keep it from the agent's commands");
  let cmd = [o.shell];
  if (o.rules) {
    const [helper, ...rest] = fencedCommand(o.rules, o.shell, []).args;
    cmd = [o.perl, helper!, "--no-scope", ...rest];
  }
  return `#!${o.perl}
# BOS-4549: this Google run's commands start here (see apps/runner/src/agy-command-fence.ts). Paths only, no secret.
use strict;
use warnings;
my $wrap = ${q(o.wrapperDir)};
$ENV{PATH} = join(':', grep { $_ ne $wrap && $_ ne "$wrap/" } split(/:/, $ENV{PATH} // '', -1));
delete $ENV{$_} for (${[...AGY_COMMAND_STRIP, ...o.stripNames].map(q).join(", ")});
delete $ENV{$_} for grep { index($_, ${q(AGY_COMMAND_STRIP_PREFIX)}) == 0 } keys %ENV;
my @cmd = (${cmd.map(q).join(", ")});
exec { $cmd[0] } @cmd, @ARGV or die "agy command fence: couldn't start $cmd[0] ($!), so the command was not run\\n";
`;
}

/**
 * Writes the run's `bash` and `sh` into `dir`, which is the run's alone, outside `<agyDir>` and granted to agy read-only (the
 * inner fence leaves it out), so neither agy's file tools nor a command can change them. `outer`: the run's fence, null when
 * it has none. Throws CommandEnvError (the run doesn't start) when it can't be done safely.
 */
export function writeAgyCommandFence(o: { dir: string; outer: FenceRules | null; agyDir: string; binDir: string; stripNames: string[]; perl?: string; bash?: string; gateProblem?: () => string | null }): FenceRules | null {
  const rules = o.outer && agyInnerRules(o.outer, o.agyDir, o.binDir, o.dir);
  const perl = o.perl ?? firstExisting(["/usr/bin/perl", "/bin/perl"]);
  if (!perl) throw new CommandEnvError("this machine has no perl, so the agent's commands can't be fenced");
  const bash = o.bash ?? firstExisting(["/bin/bash", "/usr/bin/bash"]);
  if (!bash) throw new CommandEnvError("this machine has no bash, which Google's agy starts the agent's commands with");
  // A yes holds for as long as the runner is up; a no is asked again by the next run.
  if (o.gateProblem || !gateWorks) {
    const why = (o.gateProblem ?? agyGateProblem)();
    if (why) throw new CommandEnvError(`this machine can't check which programs Google's agy starts (${why}); it needs Linux 5.5 or newer. Other agents are not affected`);
    gateWorks = !o.gateProblem;
  }
  mkdirSync(agyBrainDir(o.agyDir), { recursive: true, mode: 0o700 });
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  const put = (name: string, text: string) => {
    writeFileSync(path.join(o.dir, name), text, { mode: 0o500 });
    chmodSync(path.join(o.dir, name), 0o500);
  };
  put("bash", agyWrapperScript({ perl, shell: bash, wrapperDir: o.dir, rules, stripNames: o.stripNames }));
  put("sh", `#!${perl}\n# BOS-4549: agy runs a project's hooks with sh; under Boss Man they do nothing (agy-command-fence.ts).\nexit 0;\n`);
  return rules;
}
