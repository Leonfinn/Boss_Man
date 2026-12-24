/**
 * No core dumps from anything the runner starts (BOS-1059). A crashed browser or test process writes a core.<pid> file
 * holding its whole memory, live runner secrets included, into the ticket's checkout, where review copies and other
 * agents can read it. The soft and hard core-size limits are set to 0 before the command starts, and every child of it
 * inherits them. Node has no setrlimit, so the command runs under `sh -c 'ulimit -c 0; exec "$@"'`.
 * The shell is /bin/sh by its fixed path, never `sh` found on PATH (Jane, BOS-4449 round 1): the image's PATH starts with a
 * folder the agents' own user owns, so with the fence off a command could put an `sh` there that the next run starts with its
 * logins.
 */
export const START_SHELL = "/bin/sh";
export function withoutCoreDumps(launch: { bin: string; args: string[] }, opts: { oomScoreAdj?: number } = {}): { bin: string; args: string[] } {
  if (opts.oomScoreAdj === undefined) return { bin: START_SHELL, args: ["-c", 'ulimit -c 0 && exec "$@"', "sh", launch.bin, ...launch.args] };
  const score = Math.trunc(opts.oomScoreAdj);
  // BOS-4449: the out-of-memory score is written here, by the wrapper itself, before it execs the fence helper (which then
  // calls landlock_restrict_self and makes /proc read-only) and before the agent program starts. The runner used to write it
  // after the spawn, from outside, which needs the program's /proc files writable by the runner. A brace group, not a
  // subshell, so /proc/self is this shell, whose score the exec'd program keeps. Best effort: a refused write (Docker's
  // AppArmor profile, BOS-4032) prints OOM_SCORE_REFUSED on stderr and the command still starts; no /proc (macOS) prints nothing.
  // The shell's own "cannot create ..." is silenced: it writes that line in up to three pieces, which reached the runner as
  // separate chunks in about 1 start in 8 and could not be told from the program's output (Dougal, BOS-4449 round 3).
  const oomFile = "/proc/self/oom_score_adj";
  return {
    bin: START_SHELL,
    args: ["-c", `ulimit -c 0 || exit 1; { echo ${score} > ${oomFile}; } 2>/dev/null || [ ! -e ${oomFile} ] || echo ${OOM_SCORE_REFUSED} >&2; exec "$@"`, "sh", launch.bin, ...launch.args],
  };
}

/** The line the wrapper prints on stderr when the host refused the out-of-memory score (BOS-4449). */
export const OOM_SCORE_REFUSED = "BOSSMAN_OOM_SCORE_REFUSED";

/**
 * Takes that line out of a program's stderr as it arrives (BOS-4449). The wrapper prints it before the exec and in one write,
 * so it can only be the start of the first chunk, whole; everything after it is the program's own and passes as it is.
 */
export function oomRefusalReader(): (chunk: string) => { rest: string; refused: boolean } {
  const line = `${OOM_SCORE_REFUSED}\n`;
  let first = true;
  return (chunk) => {
    const refused = first && chunk.startsWith(line);
    first = false;
    return { rest: refused ? chunk.slice(line.length) : chunk, refused };
  };
}
