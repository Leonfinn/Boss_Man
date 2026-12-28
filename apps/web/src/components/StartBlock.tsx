// BOS-2814: never leave a first task silently stuck. What keeps a company's agents from starting (a working account,
// what pays for the CEO, a connected runner) is read once from the server and shown as a red bar on the Dashboard and
// Decisions, and as a "Not started" line on a task whose assignee can't run. Every message has a button to the fix.
import { useState } from "react";
import { api } from "../api";
import { usePoll } from "../hooks";

export type StartBlockItem = { id: "claude" | "funding" | "runner" | "claudeCode"; label: string; /** BOS-5077: why Claude Code isn't ready, and the retry state. */ reason?: string; kind?: string; gaveUp?: boolean; nextTryAt?: string };
export type StartBlock = {
  items: StartBlockItem[];
  noFunding: string[];
  /** BOS-5077: agents that can't start because Claude Code isn't installed on this runner yet. */
  noClaude?: string[];
  /** BOS-4794: blocked agents' display names, whether the CEO is one, and whether another agent can still start. */
  blockedNames?: string[];
  ceoBlocked?: boolean;
  someCanStart?: boolean;
  claudePack?: { reason: string; trying: boolean; gaveUp: boolean; kind?: string; nextTryAt?: string } | null;
};

/** The missing must-haves for a company, read every 15 s; null until the first read (or if it fails: no bar then). */
export function useStartBlockPoll(companyId: string | undefined): { block: StartBlock | null; reload: () => void } {
  const read = usePoll(
    (signal) =>
      companyId
        ? api<StartBlock>(`/api/companies/${companyId}/start-block`, { signal }).then(
            (b) =>
              Array.isArray(b?.items)
                ? {
                    items: b.items,
                    noFunding: Array.isArray(b.noFunding) ? b.noFunding : [],
                    noClaude: Array.isArray(b.noClaude) ? b.noClaude : [],
                    blockedNames: Array.isArray(b.blockedNames) ? b.blockedNames : [],
                    ceoBlocked: typeof b.ceoBlocked === "boolean" ? b.ceoBlocked : undefined,
                    someCanStart: b.someCanStart === true,
                    claudePack: b.claudePack && typeof b.claudePack === "object" && typeof b.claudePack.reason === "string" ? b.claudePack : null,
                  }
                : null,
            () => null,
          )
        : Promise.resolve(null),
    15_000,
    `start-block-${companyId ?? "none"}`,
  );
  return { block: read.data ?? null, reload: read.reload };
}

export function useStartBlock(companyId: string | undefined): StartBlock | null {
  return useStartBlockPoll(companyId).block;
}

/** BOS-5077: "Try again" for Claude Code: runs the installer beside the runner without restarting it. */
export function RetryClaudeCodeButton({ companyId, onDone, label = "Try again" }: { companyId: string; onDone?: () => void; label?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retry = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/companies/${companyId}/runner/pack/retry`, { method: "POST" });
      onDone?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn primary" disabled={busy} onClick={() => void retry()} data-testid="claude-pack-retry">
        {busy ? "Trying again…" : label}
      </button>
      {error && <small className="error">{error}</small>}
    </>
  );
}

/** "an account to run on and a connected runner", at most two named, then "and 1 more". */
export function missingText(items: StartBlockItem[]): string {
  const named = items.slice(0, 2).map((i) => i.label);
  const more = items.length - named.length;
  return `${named.join(" and ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** The red bar. It has no dismiss button and renders nothing once nothing is missing. */
export function StartBlockBar({ block }: { block: StartBlock | null }) {
  if (!block || block.items.length === 0) return null;
  const names = block.blockedNames ?? [];
  const partial = block.someCanStart === true && names.length > 0;
  const who = names.length === 1 ? names[0]! : names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : "";
  const heading = partial ? `${who.charAt(0).toUpperCase()}${who.slice(1)} can't start yet.` : "Your agents can't start yet.";
  // The wizard only sets the CEO's account; another agent's account is changed on the Agents page (BOS-4794 review).
  // Agents can't connect the runner, so only link there when the account is the one thing missing.
  const fixAgents = names.length > 0 && block.ceoBlocked === false && block.items.every((i) => i.id === "claude");
  const claude = block.items.find((i) => i.id === "claudeCode");
  return (
    <div className="banner start-block" role="alert" data-testid="start-block-bar">
      <span>
        <strong>{heading}</strong> Missing: {missingText(block.items)}.{claude?.reason ? ` ${claude.reason}` : ""}
      </span>
      <a className="btn primary" href={fixAgents ? "#/agents" : "#/setup"}>{fixAgents ? "Agents" : "Finish setting up"}</a>
    </div>
  );
}

/** Why this agent can't run, with the fix link, or null when it can. BOS-5077 adds "Try again" for a missing Claude Code. */
export function notStartedReason(block: StartBlock | null, agentId: string | null | undefined, agentName: string | null | undefined, companyId: string): { text: string; link: string; linkText: string; action?: "retryClaudeCode" } | null {
  if (!block || !agentId) return null;
  const who = agentName ?? "The assignee";
  if (block.noFunding.includes(agentId)) {
    // The wizard only sets the CEO's account; a worker's account is changed on the Agents page (BOS-4794 review).
    const fixAgents = block.ceoBlocked === false;
    return { text: `Not started: ${who} has no working account to run on yet.`, link: fixAgents ? "#/agents" : "#/setup", linkText: fixAgents ? "Agents" : "Connect one" };
  }
  if (block.noClaude?.includes(agentId)) {
    const reason = block.claudePack?.reason ?? block.items.find((i) => i.id === "claudeCode")?.reason ?? "Claude Code isn't installed on this runner yet.";
    return { text: `Not started: ${who} can't start yet. ${reason}`, link: `#/settings/${companyId}/runner`, linkText: "Try again", action: "retryClaudeCode" };
  }
  if (block.items.some((i) => i.id === "runner")) return { text: `Not started: the runner isn't connected.`, link: `#/settings/${companyId}/runner`, linkText: "Start it" };
  return null;
}
