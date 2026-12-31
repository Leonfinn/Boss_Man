// "This host" panel wording (BOS-986): when a fact is missing or a check is failing, say in plain words what it is,
// what needs it and where it is entered or fixed, rather than the raw dotted name. The raw keys stay in the folded
// list; this is what the "Worth a look" line says, and the tests keep it in step with the facts the deployer reports.
import { actionClaim } from "@boss-man/shared";

export type HostFactsView = {
  hostName: string | null;
  reportedAt: string | null;
  ownerFacts: string[];
  /** BOS-990: whether the host's deployer script is the live version. Absent from an older server. */
  deployerScript?: { state: "current" | "behind" | "unknown" | "none"; since?: string };
  /** BOS-2890 review: how old the host's last report is, and whether it has gone quiet. Absent from an older server. */
  reportAge?: { ageMs: number; stale: boolean; reportedAt: string } | null;
  /** BOS-2674: what Boss Man knows about runners and runs, and what it is doing about each warning. Absent from an older server. */
  impact?: HostImpact;
  handling?: Record<string, WarningHandling>;
  facts: Record<string, { value: string; source: "host" | "owner"; at: string; conflict?: { confirmed: string; reported: string } }>;
};

/** A fact only the owner gives, in the words the panel uses for it. */
export const OWNER_FACT_LABELS: Record<string, string> = {
  "network.publicAddress": "Address you reach Boss Man at from outside",
  "repo.deployKeyAdded": "Deploy key added to the code host (yes or no)",
};

/** What a fact only the owner gives is for, and where it is entered. */
const OWNER_FACT_HELP: Record<string, { what: string; needs: string; where: string }> = {
  "network.publicAddress": {
    what: "the internet address (or name) you use to reach Boss Man from outside your network",
    needs: "cards that put an address in a step, such as opening Boss Man from your phone",
    where: "enter it in Facts only you can give, below, and press Confirm",
  },
  "repo.deployKeyAdded": {
    what: "whether the deploy key is already added on the code host (GitHub), so Boss Man can read and update the code",
    needs: "cards that set the code host up; without it Boss Man can't tell whether that step is still needed",
    where: "answer yes or no in Facts only you can give, below, and press Confirm",
  },
};

// What counts as a failing check is one rule shared with the server's close gate (BOS-1586).
export { CHECK_OK, CHECK_TROUBLE, isFailingCheck } from "@boss-man/shared";

/**
 * BOS-2481: facts a host reports as empty when all is well, so an empty value is not "missing": the reason the
 * code-host read failed (empty when it worked) and the live blue/green colour (empty on a host without blue/green).
 */
export const NORMALLY_EMPTY_FACTS: ReadonlySet<string> = new Set(["repo.probeWhy", "compose.liveColour", "docker.probeWhy"]);

/** The service names of unhealthy or restarting containers, "; "-joined (BOS-2481; the host writes it). */
export const UNHEALTHY_CONTAINERS_KEY = "check.container_status.unhealthyNames";

/** BOS-2781: staging-stack containers that are unhealthy or stopped, "; "-joined. They never count as a host warning. */
export const STAGING_UNHEALTHY_KEY = "check.container_status.stagingUnhealthyNames";
export const STAGING_STOPPED_KEY = "check.container_status.stagingStoppedNames";

/**
 * BOS-2781: the one quiet info line for faults in the staging stack, or null when there are none. Not a warning: it is
 * not counted in the folded header and raises nothing.
 */
export function stagingFaultLine(d: HostFactsView): string | null {
  const list = (k: string) => (d.facts[k]?.value ?? "").split("; ").map((s) => s.trim()).filter(Boolean);
  const unh = list(STAGING_UNHEALTHY_KEY);
  const stp = list(STAGING_STOPPED_KEY);
  if (!unh.length && !stp.length) return null;
  const bits: string[] = [];
  if (unh.length) bits.push(`${unh.length} container${unh.length === 1 ? "" : "s"} unhealthy (${unh.join(", ")})`);
  if (stp.length) bits.push(`${stp.length} container${stp.length === 1 ? "" : "s"} stopped (${stp.join(", ")})`);
  return `Staging: ${bits.join("; ")}. This doesn't affect your live Boss Man.`;
}

/**
 * BOS-4485: add-ons the host reports as `taken_down`: set up before, containers gone on purpose, volumes kept.
 * Not a warning: the panel shows them as stopped with how to start them again, and raises no alert. `stopped` is
 * different: containers exist but are not running (a crash), which stays a warning and is not shown here.
 */
export function stoppedAddonLine(d: HostFactsView): string | null {
  const stopped = Object.entries(d.facts)
    .filter(([k, f]) => k.startsWith("addon.") && f.value.trim().toLowerCase() === "taken_down")
    .map(([k]) => k.slice("addon.".length))
    .sort();
  if (!stopped.length) return null;
  const label = (a: string) => ({ tailscale: "private-network", ntfy: "phone-notification", penpot: "design-tool (Penpot)" }[a] ?? a);
  const names = stopped.map(label);
  const one = names.length === 1;
  const how = stopped.includes("penpot")
    ? " To start Penpot again, run its start command on the host from the Boss Man checkout: docker compose -p boss-man-penpot --env-file .env -f deploy/penpot.yml --profile penpot up -d."
    : " To start it again, start its containers on the host when you need it.";
  return `The ${names.join(", ")} add-on${one ? " is" : "s are"} stopped (set up before and taken down on purpose), so this isn't a warning and Boss Man has raised no alert.${one ? how : " Start the one you need again with its own start command on the host."}`;
}

/**
 * BOS-4485 review: how the reported-facts list shows a fact's value. An add-on's state is shown in words the owner
 * knows, never as its raw host value (so `addon.penpot = taken_down` reads as "stopped on purpose").
 */
export function factDisplayValue(key: string, value: string): string {
  if (!key.startsWith("addon.")) return value;
  const state = value.trim().toLowerCase();
  const words: Record<string, string> = {
    running: "running",
    taken_down: "stopped on purpose",
    stopped: "stopped",
    needs_login: "waiting for a login",
    not_set_up: "not set up",
    unknown: "unknown",
  };
  return words[state] ?? value;
}

/** The flattened value of the named stopped containers (the server writes it; see host-facts.ts). */
export const STOPPED_CONTAINERS_KEY = "check.container_status.stopped.names";

/**
 * Split the flattened stopped-container list back into entries (BOS-986). The server joins each entry with "; ",
 * which cannot occur inside a container name, so an entry that itself contains ", " (exit code, since when) stays
 * whole. Splitting on ", " printed fragments of a real report.
 */
export function stoppedContainerNames(value: string): string[] {
  return value
    .split("; ")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * What a failing check is, and what to do about it. `names` is the reported list of stopped containers, when there
 * is one, so the line names them. `probeWhy` is the host's own one-line reason the code-host read failed.
 */
export function failingCheckText(key: string, d: HostFactsView, names: string[], probeWhy: string): { what: string; fix: string } {
  const v = d.facts[key]?.value?.trim() ?? "";
  if (key === "check.container_status.notRunning") {
    const total = d.facts["check.container_status.total"]?.value?.trim();
    const who = names.length ? `the containers ${names.join("; ")}` : `${v} container${v === "1" ? "" : "s"}`;
    return {
      what: `${who} ${v === "1" ? "is" : "are"} not running${total ? ` (of ${total} in the Boss Man stack)` : ""}`,
      fix: "a stopped or crashed container holds nothing back by itself, but the part of Boss Man it runs is down. Pressing Build and update runners, or the next update, starts the stack again.",
    };
  }
  if (key === "check.container_status.unhealthy") {
    const unh = (d.facts[UNHEALTHY_CONTAINERS_KEY]?.value ?? "").split("; ").map((s) => s.trim()).filter(Boolean);
    return {
      what: unh.length
        ? `${v} container${v === "1" ? " is" : "s are"} restarting or unhealthy: ${unh.join(", ")}`
        : `${v} container${v === "1" ? " is" : "s are"} restarting or unhealthy (this host's deployer is too old to name them)`,
      fix: "a container that keeps restarting is failing its own health check. The next update restarts the stack.",
    };
  }
  if (key === "repo.probe") {
    return {
      what: `Boss Man could not read the code host${probeWhy ? `: ${probeWhy}` : ""}`,
      fix: "deploys that already have the code still work, so this only stops the next check of what is waiting. It is usually the key or the address the host uses for the code host (a network or key change).",
    };
  }
  if (key === "check.restart_counts.max") {
    return { what: `a container has restarted ${v} time${v === "1" ? "" : "s"}`, fix: "building and updating the runners from Settings → Server and runner → Updates restarts it cleanly." };
  }
  if (key === "check.state_file_sizes.ageSeconds" || key === "check.state_file_sizes.stale") {
    return { what: "the host's own record is out of date", fix: "the host deployer runs every minute; a stale record means it hasn't run. Check that Boss Man's update service is running on the host." };
  }
  // BOS-2481: never an empty name. An empty value is a fact the host reported with nothing in it; otherwise the check
  // is named by its key and its value.
  if (!v) return { what: `The host reported "${key}" with no value`, fix: "the host could not read it." };
  return { what: `The check "${key}" reports "${v}"`, fix: "this is a check the host runs about itself." };
}

/** What Boss Man knows about itself that decides whether a warning matters (the server works it out, BOS-2674). */
export type HostImpact = { runnersTotal: number; runnersConnected: number; runsGoing: number };
/** What Boss Man is doing about one warning: watching it, or the CEO was alerted (the server's host-warnings.ts). */
export type WarningHandling = {
  state: "watching" | "ceo_told" | "ceo_answered" | "owner_told" | "owner_answered";
  reports: number;
  since: string;
  alertedAt?: string;
  answer?: string;
  /** `agent`: the ticket's assignee (null when unassigned); `startedAt`: their first work run on it. Both absent from an older server. */
  ticket?: { ref: string; title: string; agent?: string | null; startedAt?: string };
};

/** Who acts on a warning that has a card or a ticket, from actionClaim (BOS-2737): never a fixed "looking into it". */
function warningClaim(h: WarningHandling): string {
  const t = h.ticket;
  return actionClaim({
    who: "The CEO",
    raisedAt: h.state === "watching" ? null : (h.alertedAt ?? true),
    ticket: t ? { ref: t.ref, agent: t.agent ?? null } : null,
    run: t?.agent && t.startedAt ? { agent: t.agent, startedAt: t.startedAt } : null,
    answered: h.state === "ceo_answered" ? { note: h.answer ?? null } : null,
  }).text;
}

/** The three plain lines under every warning: does it matter, what Boss Man is doing, whether the owner needs to act. */
export function warningAdvice(key: string, impact: HostImpact | undefined, handling: WarningHandling | undefined, reportedGap = "a few minutes"): { matters: string; doing: string; needs: string } {
  let matters: string;
  if (key in OWNER_FACT_HELP) {
    matters = `Only the cards that need it are held back (${OWNER_FACT_HELP[key]!.needs}). Agents keep working.`;
  } else if (!impact) {
    matters = "Boss Man can't tell yet whether anything is affected.";
  } else if (impact.runnersTotal > 0 && impact.runnersConnected < impact.runnersTotal) {
    const off = impact.runnersTotal - impact.runnersConnected;
    matters = `Possibly. ${off} of ${impact.runnersTotal} runner${impact.runnersTotal === 1 ? " is" : "s are"} not connected right now, so that work can't run until it is back.`;
  } else if (impact.runnersTotal === 0) {
    matters = "No runner is set up yet, so no agent work is running that this could hold up.";
  } else {
    const runners = `${impact.runnersTotal === 1 ? "The runner is" : `All ${impact.runnersTotal} runners are`} connected and ${impact.runsGoing === 0 ? "no runs are going" : `${impact.runsGoing} run${impact.runsGoing === 1 ? " is" : "s are"} going`}`;
    // Never promise more than the data shows: the runner link says nothing about the code host or an add-on.
    if (key === "repo.probe") matters = `Possibly. ${runners}, but Boss Man can't read the code host, so checks of what is waiting to deploy may be out of date.`;
    else if (key.startsWith("addon.")) matters = `Only the feature that add-on provides. ${runners}, so agent work itself is not held up by this.`;
    else matters = `No runner is affected. ${runners}. Boss Man can't tell more than that from this warning alone.`;
  }
  if (key in OWNER_FACT_HELP) return { matters, doing: "Nothing to do on Boss Man's side: only you can give this fact.", needs: `Yes: ${OWNER_FACT_HELP[key]!.where}.` };
  const doing = handling?.ticket
    ? `Ticket ${handling.ticket.ref}: ${handling.ticket.title}. ${warningClaim(handling)}`
    : handling?.state === "owner_told"
      ? "Sent straight to your Decisions queue (no agent checked it first because “Update and host alerts” is set to “Straight to me”)."
    : handling?.state === "owner_answered"
      ? "You answered this warning's card on your Decisions page. There is no ticket for it yet."
    : handling?.state === "ceo_answered"
      ? `${warningClaim(handling)} There is no ticket for it yet.`
    : handling?.state === "ceo_told"
      ? `${warningClaim(handling)} There is no ticket for it yet. If nobody answers within 30 minutes you are told.`
      : `Boss Man is watching it. If the next host report (in ${reportedGap}) still shows it, the CEO is told straight away.`;
  const needs =
    handling?.state === "owner_told" && !handling.ticket
      ? "Yes: check the card on your Decisions page."
      : handling?.state === "owner_answered" && !handling.ticket
        ? "No. Boss Man will raise a new card only if this warning clears and comes back."
        : "No. Boss Man will ask you with a card if that changes.";
  return { matters, doing, needs };
}

/** The line the "Worth a look" block adds for a missing fact or a failing check. */
export function problemText(key: string, d: HostFactsView, names: string[], probeWhy: string): string {
  if (key in OWNER_FACT_HELP) {
    const h = OWNER_FACT_HELP[key]!;
    return `${OWNER_FACT_LABELS[key] ?? key} is missing: ${h.what}. Cards need it for ${h.needs}; ${h.where}.`;
  }
  const what = failingCheckText(key, d, names, probeWhy);
  return `${what.what}. ${what.fix}`;
}
