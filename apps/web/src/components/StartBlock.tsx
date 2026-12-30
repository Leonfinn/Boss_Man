// BOS-2814: never leave a first task silently stuck. BOS-5074: the check now returns the shared holds (account,
// funding, runner, the runner's safety gate, pauses, an update hold) from one list with the owner's words and a button
// for each. Shown as a red bar on the Dashboard and Decisions, and as a "Not started" line on a task whose assignee
// can't run.
import { START_HOLD_WORDS, isActHold, startHoldBar, type StartHold, type StartHoldCode } from "@boss-man/shared";
import { api } from "../api";
import { usePoll } from "../hooks";
import { StartHoldAction } from "./StartHoldAction";
import { HoldWords } from "./HoldWords";

export type StartBlockItem = { id: "claude" | "funding" | "runner"; label: string };
export type StartBlock = {
  items: StartBlockItem[];
  noFunding: string[];
  /** BOS-4794: blocked agents' display names, whether the CEO is one, and whether another agent can still start. */
  blockedNames?: string[];
  ceoBlocked?: boolean;
  someCanStart?: boolean;
  /** BOS-5074: the one shared list of holds. */
  holds?: StartHold[];
  /** The company the block is about, so a hold's button can link to its Settings page. */
  companyId?: string;
  companyName?: string;
  /** Reads the block again at once (used after Resume succeeds). */
  reload?: () => void;
};

const isHold = (v: unknown): v is StartHold => !!v && typeof v === "object" && typeof (v as { code?: unknown }).code === "string" && (v as { code: string }).code in START_HOLD_WORDS;

/** The missing must-haves for a company, read every 15 s; null until the first read (or if it fails: no bar then). */
export function useStartBlock(companyId: string | undefined): StartBlock | null {
  const read = usePoll(
    (signal) =>
      companyId
        ? api<StartBlock>(`/api/companies/${companyId}/start-block`, { signal }).then(
            (b) =>
              Array.isArray(b?.items)
                ? {
                    items: b.items,
                    noFunding: Array.isArray(b.noFunding) ? b.noFunding : [],
                    blockedNames: Array.isArray(b.blockedNames) ? b.blockedNames : [],
                    ceoBlocked: typeof b.ceoBlocked === "boolean" ? b.ceoBlocked : undefined,
                    someCanStart: b.someCanStart === true,
                    holds: Array.isArray(b.holds) ? b.holds.filter(isHold) : undefined,
                    companyId,
                    companyName: typeof b.companyName === "string" ? b.companyName : undefined,
                  }
                : null,
            () => null,
          )
        : Promise.resolve(null),
    15_000,
    `start-block-${companyId ?? "none"}`,
  );
  return read.data ? { ...read.data, reload: read.reload } : null;
}

/** "an account to run on and a connected runner", at most two named, then "and 1 more". */
export function missingText(items: StartBlockItem[]): string {
  const named = items.slice(0, 2).map((i) => i.label);
  const more = items.length - named.length;
  return `${named.join(" and ")}${more > 0 ? ` and ${more} more` : ""}`;
}

const LEGACY: ReadonlySet<StartHoldCode> = new Set(["account", "funding", "runner"]);

/** The first fresh (non-setup) hold the bar would show, in the server's order: fence or guard, safety check, company paused. */
export function firstStartHoldBar(block: StartBlock | null, page?: "dashboard" | "decisions"): { hold: StartHold; bar: NonNullable<ReturnType<typeof startHoldBar>> } | null {
  if (!block) return null;
  const companyId = block.companyId ?? "";
  const first = (block.holds ?? []).find((h) => isActHold(h) && !LEGACY.has(h.code) && !(page === "dashboard" && h.code === "company_paused") && !!startHoldBar(h, companyId));
  if (!first) return null;
  return { hold: first, bar: startHoldBar(first, companyId)! };
}

/** The red bar. It has no dismiss button, shows one reason at a time, and renders nothing once nothing is missing. */
export function StartBlockBar({ block, page, onDone }: { block: StartBlock | null; /** "dashboard" leaves out the company-paused line, which the Dashboard already shows (Soo's D). */ page?: "dashboard" | "decisions"; onDone?: () => void }) {
  if (!block) return null;
  const companyId = block.companyId ?? "";
  const hasLegacy = block.items.length > 0;
  const names = block.blockedNames ?? [];
  if (hasLegacy) {
    const partial = block.someCanStart === true && names.length > 0;
    const who = names.length === 1 ? names[0]! : names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : "";
    const heading = partial ? `${who.charAt(0).toUpperCase()}${who.slice(1)} can't start yet.` : "Your agents can't start yet.";
    // The wizard only sets the CEO's account; another agent's account is changed on the Agents page (BOS-4794 review).
    // Agents can't connect the runner, so only link there when the account is the one thing missing.
    const fixAgents = names.length > 0 && block.ceoBlocked === false && block.items.every((i) => i.id === "claude");
    return (
      <div className="banner start-block" role="alert" data-testid="start-block-bar">
        <span>
          <strong>{heading}</strong> Missing: {missingText(block.items)}.
        </span>
        <a className="btn primary" href={fixAgents ? "#/agents" : "#/setup"}>
          {fixAgents ? "Agents" : "Finish setting up"}
        </a>
      </div>
    );
  }
  const first = firstStartHoldBar(block, page);
  if (!first) return null;
  const { hold, bar } = first;
  return (
    <div className="banner start-block" role="alert" data-testid="start-block-bar">
      <span>
        <strong>{bar.heading}</strong>
        <HoldWords text={bar.text ?? ""} />
      </span>
      {bar.button && <StartHoldAction hold={hold} companyId={companyId} className="btn primary" onDone={() => (onDone?.(), block.reload?.())} />}
    </div>
  );
}

/** Why this agent can't run, with the fix link, or null when it can. (The shared server answer is used first; this stays for older servers.) */
export function notStartedReason(block: StartBlock | null, agentId: string | null | undefined, agentName: string | null | undefined, companyId: string): { text: string; link: string; linkText: string } | null {
  if (!block || !agentId) return null;
  const who = agentName ?? "The assignee";
  if (block.noFunding.includes(agentId)) {
    // The wizard only sets the CEO's account; a worker's account is changed on the Agents page (BOS-4794 review).
    const fixAgents = block.ceoBlocked === false;
    return { text: `Not started: ${who} has no working account to run on yet.`, link: fixAgents ? "#/agents" : "#/setup", linkText: fixAgents ? "Agents" : "Connect one" };
  }
  if (block.items.some((i) => i.id === "runner")) return { text: `Not started: the runner isn't connected.`, link: `#/settings/${companyId}/runner`, linkText: "Start it" };
  return null;
}
