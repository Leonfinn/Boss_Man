// The lines the runner says itself in a run's stream, sent as `agent_message` like the agent's own words. The server tells them
// apart by their wording (BOS-3656), which works with runners already installed: change one and old runners stop being recognised.

export const TOOLS_RETRY_NOTICE = "Boss Man tools didn't load, retrying.";
export const TOOLS_UNREACHABLE_NOTICE = "Boss Man tools could not be reached after a retry; this turn may run without them.";
const DISK_HOLD_HEAD = "The runner's disk is almost full (";
const DISK_HOLD_TAIL = " MB left), so new work waits. Free up space on the host (Settings → Server and runner shows what uses it). Work starts again by itself.";
export const diskHoldNotice = (freeMb: number) => `${DISK_HOLD_HEAD}${freeMb}${DISK_HOLD_TAIL}`;

/** The words around the free MB in each disk line a released runner writes: today's, and that of v0.1.0-beta.1 to beta.4. */
const DISK_HOLD_LINES = [
  [DISK_HOLD_HEAD, DISK_HOLD_TAIL],
  ["Runner disk almost full: ", " MB free; free space and it restarts on its own."],
] as const;

/** Only a whole number between those words (BOS-4624): the runner writes nothing else there, so a reply that quotes them is not a notice. */
const isDiskHoldNotice = (text: string) =>
  DISK_HOLD_LINES.some(([head, tail]) => text.startsWith(head) && text.endsWith(tail) && /^\d+$/.test(text.slice(head.length, -tail.length)));

export const isRunnerNotice = (text: string) => text === TOOLS_RETRY_NOTICE || text === TOOLS_UNREACHABLE_NOTICE || isDiskHoldNotice(text);
