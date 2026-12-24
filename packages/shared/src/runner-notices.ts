// The lines the runner says itself in a run's stream, sent as `agent_message` like the agent's own words. The server tells them
// apart by their wording (BOS-3656), which works with runners already installed: change one and old runners stop being recognised.

export const TOOLS_RETRY_NOTICE = "Boss Man tools didn't load, retrying.";
export const TOOLS_UNREACHABLE_NOTICE = "Boss Man tools could not be reached after a retry; this turn may run without them.";
const DISK_HOLD_HEAD = "The runner's disk is almost full (";
const DISK_HOLD_TAIL = " MB left), so new work waits. Free up space on the host (Settings → Server and runner shows what uses it). Work starts again by itself.";
export const diskHoldNotice = (freeMb: number) => `${DISK_HOLD_HEAD}${freeMb}${DISK_HOLD_TAIL}`;

export const isRunnerNotice = (text: string) =>
  text === TOOLS_RETRY_NOTICE || text === TOOLS_UNREACHABLE_NOTICE || (text.startsWith(DISK_HOLD_HEAD) && text.endsWith(DISK_HOLD_TAIL));
