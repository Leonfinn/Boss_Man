// BOS-4549 (DR-098 way A): the commands a Google run (agy) starts get a fence of their own, inside the run's fence.
//
// The run's fence grants agy its own run folder (`<agyDir>`: the run's copy of the Google sign-in in
// `gemini/antigravity-cli`, and Boss Man's and the company's tool-server logins in `gemini/config/mcp_config.json`), because
// agy reads and refreshes the sign-in and watches the config while it runs. agy starts every shell command as `bash -c ...`
// found on PATH (it ignores $SHELL; BOS-4451, real agy 1.5.23), so before this every command could read both files, and agy's
// own /proc/<pid>/environ and /proc/<pid>/mem.
//
// Here the run's PATH starts with a folder holding a `bash` of our own. It:
//   1. takes its own folder out of PATH, so a shell the command starts is the real one and inherits the same inner fence
//      (no second layer per nested shell: Linux allows 16, and BOS-4451 measured 20-deep nesting this way);
//   2. takes out of the environment GEMINI_API_KEY, GOOGLE_API_KEY, every ANTIGRAVITY_* name (agy sets
//      ANTIGRAVITY_CSRF_TOKEN and ANTIGRAVITY_LS_ADDRESS for its commands: with both, a command could ask agy's own language
//      server, which runs in the outer fence, to read files for it) and the run's tool-server login names;
//   3. starts the fence helper with the run's own rules minus `<agyDir>` and the agy binary's folder, plus `brain/` (agy's
//      artifacts and long command output, which the model reads back with commands) read-write, and the real shell inside it.
// A Landlock domain inside agy's own means the kernel refuses /proc/<agy>/environ and mem to the command (a process may only
// read another's memory when it is in the same domain or a child of the reader's).
//
// --no-scope: every top-level command gets its own inner domain. With scoping on, a command could not signal, or connect to an
// abstract unix socket of, a process an earlier command started (a dev server, a browser), which ordinary work does.
// What scoping would add for agy itself is covered elsewhere: agy's language server is reached over TCP with its CSRF token,
// which this wrapper keeps from every command, and the canary (agy-canary.ts) checks that the token is in no command's
// environment, in no process's command line and in no file a command can read, and that the server refuses a call without it.
//
// The wrapper fails closed: anything wrong (no fence helper, no real shell) ends the command before it runs, never unfenced.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CommandEnvError } from "./command-env.js";
import { FENCE_HELPER, type FenceRules } from "./fence.js";

/** Names taken out of every command's environment besides the run's tool-server logins. ANTIGRAVITY_ is a prefix: all of them go. */
export const AGY_COMMAND_STRIP = ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
export const AGY_COMMAND_STRIP_PREFIX = "ANTIGRAVITY_";
/** The folder agy keeps a conversation's artifacts and long command output in; the one part of agy's folder commands keep. */
export const agyBrainDir = (agyDir: string) => path.join(agyDir, "gemini", "antigravity-cli", "brain");
/** Where the run's own `bash` and `sh` live: inside `<agyDir>`, so no command can change them (the inner fence leaves it out). */
export const agyWrapperDir = (agyDir: string) => path.join(agyDir, "wrapper");

const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/**
 * The inner fence's rules: the run's rules with `<agyDir>` and the binary's folder (and anything inside them) taken out and
 * `brain/` added. A rule that covers `<agyDir>` from above (an ancestor) can't be narrowed, so the run doesn't start.
 */
export function agyInnerRules(outer: FenceRules, agyDir: string, binDir: string): FenceRules {
  const agy = path.resolve(agyDir);
  const bin = path.resolve(binDir);
  const keep = (list: string[]) =>
    list.filter((raw) => {
      const p = path.resolve(raw);
      if (inside(p, agy) || inside(p, bin)) return false;
      if (inside(agy, p)) throw new CommandEnvError(`the run's fence grants ${p}, which holds the run's Google sign-in copy, so the agent's commands can't be kept from it`);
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
 * inside the inner fence. Exported for the tests.
 */
export function agyWrapperScript(o: { perl: string; shell: string; wrapperDir: string; rules: FenceRules; stripNames: string[] }): string {
  for (const n of o.stripNames) if (!NAME.test(n)) throw new CommandEnvError("a tool server in this run's list has a login name Boss Man can't read, so it can't keep it from the agent's commands");
  const flags = [...o.rules.ro.flatMap((p) => ["--ro", p]), ...o.rules.rw.flatMap((p) => ["--rw", p]), ...o.rules.roFiles.flatMap((p) => ["--rofile", p]), ...o.rules.rwFiles.flatMap((p) => ["--rwfile", p])];
  return `#!${o.perl}
# BOS-4549: this Google run's commands start here (see apps/runner/src/agy-command-fence.ts). Paths only, no secret.
use strict;
use warnings;
my $wrap = ${q(o.wrapperDir)};
$ENV{PATH} = join(':', grep { $_ ne $wrap && $_ ne "$wrap/" } split(/:/, $ENV{PATH} // '', -1));
delete $ENV{$_} for (${[...AGY_COMMAND_STRIP, ...o.stripNames].map(q).join(", ")});
delete $ENV{$_} for grep { index($_, ${q(AGY_COMMAND_STRIP_PREFIX)}) == 0 } keys %ENV;
my @fence = (${flags.map(q).join(", ")});
exec { ${q(o.perl)} } ${q(o.perl)}, ${q(FENCE_HELPER)}, '--no-scope', @fence, '--', ${q(o.shell)}, @ARGV
  or die "agy command fence: couldn't start the fence helper ($!), so the command was not run\\n";
`;
}

/**
 * Writes the run's `bash` and `sh` into `<agyDir>/wrapper` and returns the folder to put first on agy's PATH. Throws
 * CommandEnvError (the run doesn't start) when it can't be done safely.
 */
export function writeAgyCommandFence(o: { outer: FenceRules; agyDir: string; binDir: string; stripNames: string[]; perl?: string; bash?: string }): { dir: string; rules: FenceRules } {
  const rules = agyInnerRules(o.outer, o.agyDir, o.binDir);
  const perl = o.perl ?? firstExisting(["/usr/bin/perl", "/bin/perl"]);
  if (!perl) throw new CommandEnvError("this machine has no perl, so the agent's commands can't be fenced");
  const bash = o.bash ?? firstExisting(["/bin/bash", "/usr/bin/bash"]);
  if (!bash) throw new CommandEnvError("this machine has no bash, which Google's agy starts the agent's commands with");
  mkdirSync(agyBrainDir(o.agyDir), { recursive: true, mode: 0o700 });
  const dir = agyWrapperDir(o.agyDir);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { mode: 0o700 });
  // Only `bash`: agy starts its commands with it (BOS-4451), and the runner itself starts agy through `sh` and `perl` found on
  // this same PATH (no-core.ts, fence.ts), which must stay the real ones. The canary fails if an agy version stops using bash.
  const file = path.join(dir, "bash");
  writeFileSync(file, agyWrapperScript({ perl, shell: bash, wrapperDir: dir, rules, stripNames: o.stripNames }), { mode: 0o500 });
  chmodSync(file, 0o500);
  return { dir, rules };
}
