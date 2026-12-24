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
  // AppArmor profile, BOS-4032) prints the shell's own reason and OOM_SCORE_REFUSED on stderr and the command still starts.
  return {
    bin: START_SHELL,
    args: ["-c", `ulimit -c 0 || exit 1; { echo ${score} > /proc/self/oom_score_adj; } || echo ${OOM_SCORE_REFUSED} >&2; exec "$@"`, "sh", launch.bin, ...launch.args],
  };
}

/** The line the wrapper prints on stderr when the host refused the out-of-memory score (BOS-4449). */
export const OOM_SCORE_REFUSED = "BOSSMAN_OOM_SCORE_REFUSED";

/**
 * Takes the wrapper's refusal lines out of a program's stderr (BOS-4449): the shell's own "cannot create
 * /proc/self/oom_score_adj: <reason>" and the marker. Returns the rest, and the reason when the write was refused.
 */
export function takeOomRefusal(chunk: string): { rest: string; refused: string | null } {
  if (!chunk.includes(OOM_SCORE_REFUSED) && !chunk.includes("/proc/self/oom_score_adj")) return { rest: chunk, refused: null };
  let refused: string | null = null;
  const kept: string[] = [];
  for (const line of chunk.split("\n")) {
    if (line.includes("/proc/self/oom_score_adj")) {
      refused = /oom_score_adj:\s*(.+)$/.exec(line)?.[1]?.trim() || refused || "refused";
      continue;
    }
    if (line.trim() === OOM_SCORE_REFUSED) {
      refused ??= "refused";
      continue;
    }
    kept.push(line);
  }
  return { rest: kept.join("\n"), refused };
}

/**
 * takeOomRefusal over a program's stderr as it arrives. The shell's reason and the marker are two writes, so they may come as
 * two chunks (Rod, BOS-4449 round 3): it looks on until the marker, or until the program's own first output. The reason is
 * returned once.
 */
export function oomRefusalReader(): (chunk: string) => { rest: string; refused: string | null } {
  let done = false;
  let told = false;
  return (chunk) => {
    if (done) return { rest: chunk, refused: null };
    const { rest, refused } = takeOomRefusal(chunk);
    done = chunk.includes(OOM_SCORE_REFUSED) || (refused === null && rest.length > 0);
    const first = refused !== null && !told;
    told ||= first;
    return { rest, refused: first ? refused : null };
  };
}
