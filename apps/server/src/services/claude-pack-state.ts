// BOS-5077: the facts behind "Claude Code isn't ready on this runner yet", shared by the scheduler, the setup
// start check and (through the writer's wording) the screens. Whether Claude Code is there is decided from what the
// connected runner reports in its hello (`harnessVersions`): a runner without a ready pack reports neither
// `claude-agent-acp` nor `claude-code`. The launcher's `packFault` only says why the last install failed and where
// its automatic retry has got to, so a stale fault can never hold work on a runner where Claude Code works.
export type ClaudePackFault = { reason: string; since: string; kind?: string; attempt?: number; nextTryAt?: string; gaveUp?: boolean };
/** The launcher's Claude Code install facts: the last fault (if any), whether an install is running right now, and whether its last install succeeded. */
export type ClaudePackSnap = { fault: ClaudePackFault | null; installing: boolean; installed: boolean };

/**
 * Whether a runner reports that Claude Code is missing. A runner with no harness report (an older runner) is not
 * judged: never hold work on a fact that was never reported.
 */
export function claudePackMissing(harnessVersions: Record<string, string> | null | undefined): boolean {
  if (!harnessVersions) return false;
  return !("claude-agent-acp" in harnessVersions) && !("claude-code" in harnessVersions);
}

/**
 * A short-lived cache around the launcher's runner list, so a scheduler pass or a page poll asks the launcher once
 * per company every few seconds instead of for every wake.
 */
export function claudePackFaultReader(
  readStatus: (companyId: string) => Promise<{ container?: { packFault?: ClaudePackFault; packInstalling?: boolean; packInstalled?: boolean } | null } | null>,
  opts: { ttlMs?: number; now?: () => Date } = {},
): (companyId: string) => Promise<ClaudePackSnap> {
  const ttlMs = opts.ttlMs ?? 3_000;
  const now = opts.now ?? (() => new Date());
  // shortcut: per-process 3-second cache only; lost on restart, harmless because the next call re-reads the launcher.
  const cache = new Map<string, { at: number; snap: ClaudePackSnap }>();
  return async (companyId: string) => {
    const hit = cache.get(companyId);
    if (hit && now().getTime() - hit.at < ttlMs) return hit.snap;
    let snap: ClaudePackSnap = { fault: null, installing: false, installed: false };
    try {
      const status = await readStatus(companyId);
      snap = { fault: status?.container?.packFault ?? null, installing: status?.container?.packInstalling === true, installed: status?.container?.packInstalled === true };
    } catch {
      snap = { fault: null, installing: false, installed: false };
    }
    cache.set(companyId, { at: now().getTime(), snap });
    return snap;
  };
}

/** Whether the launcher has stopped trying by itself (after its retries, or at once for a missing image). */
export function claudePackGaveUp(fault: ClaudePackFault | null): boolean {
  return fault?.gaveUp === true;
}

/** The owner-facing reason a Claude agent can't start yet. The Writer owns these sentences (see the ticket). */
export function claudePackReason(fault: ClaudePackFault | null): string {
  if (!fault) return "Claude Code isn't installed on this runner yet.";
  const tail = claudePackGaveUp(fault) ? "" : " Boss Man is trying again.";
  return `Claude Code isn't installed on this runner yet (${fault.reason}).${tail}`;
}

/** Shared with start-holds so a held wake's reason maps back to the claude_code hold (BOS-5077 review). */
export const CLAUDE_PACK_HELD_PREFIX = "held: Claude Code isn't installed on this runner yet";

/** The reason kept on a held wake (and shown in internal views). */
export function claudePackHoldReason(fault: ClaudePackFault | null): string {
  return `held: ${claudePackReason(fault)}`.replace(/\.$/, "");
}
