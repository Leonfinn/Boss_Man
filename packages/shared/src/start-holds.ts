// BOS-5074: one answer to "can this start, and if not, why?". Every hold a task or a company's agents can wait on has
// one code and one set of words here (Soo's page engineering/copy/bos-5074-words-for-a-task-that-hasnt-started): a
// short form for the Board card, a full form for the task page and the red bar, and a button where one makes sense.
// The table is total, so a hold added without words fails the typecheck.

import { inHandStartsWhenFull, inHandStartsWhenShort, type InHandHoldDetail } from "./work-in-hand.js";

export const START_HOLD_CODES = [
  // The owner must act (red).
  "account",
  "funding",
  "google_signin",
  "runner",
  "fence",
  "guard",
  "all_paused",
  "company_paused",
  "agent_paused",
  "budget",
  "project_cap",
  "ticket_cap",
  "plan",
  // It starts by itself (grey, no button), with a red variant where noted.
  "starting",
  "unproven",
  "update",
  "wrapup",
  "quiet_hours",
  "working_hours",
  "slots_agent",
  "next_up",
  "wip_agent",
  "hand_agent",
  "slots_company",
  "slots_all",
  "slots_background",
  "wip_company",
  "hand_company",
  "queue",
  "blocked",
  "quota",
  "used_up",
  "share",
  "budget_check",
  // No match: a stored reason not in the list, or nothing queued and nothing holding it.
  "unknown_reason",
  "no_start",
] as const;

export type StartHoldCode = (typeof START_HOLD_CODES)[number];

/** act: the owner must do something; wait: it starts by itself; starting: the run is about to begin. */
export type StartHoldTone = "act" | "wait" | "starting";

/** Variants Soo's words give for the same hold code. */
export type StartHoldVariant = "stopped" | "stale" | "firm" | "ownerQueue" | "ownerQueueBoth" | "question" | "reset" | "noReset";

export type StartHold = {
  code: StartHoldCode;
  /** The assignee's display name for a task ("CEO" reads as "the CEO"); null for a company-wide hold. */
  agentName?: string | null;
  /** The agent this hold is about, when it is not the whole company. */
  agentId?: string | null;
  companyName?: string | null;
  projectName?: string | null;
  /** An open owner card that answers this choice, so the button opens it. */
  cardId?: string | null;
  /** The stored reason text for an unknown hold. */
  reason?: string | null;
  /** Optional ending after which the wait ends, already written by the server in UTC (e.g. ", at 07:00 UTC"). */
  until?: string | null;
  /** False when only a worker is blocked and the fix is on the Agents page. */
  ceoBlocked?: boolean;
  /** True when only this worker is blocked, not the CEO. */
  workerOnly?: boolean;
  variant?: StartHoldVariant | null;
  /** BOS-5077: a missing Claude Code install's facts, so its row can use the same shared answer. */
  kind?: string | null;
  attempt?: number | null;
  nextTryAt?: string | null;
  installing?: boolean | null;
  /** BOS-4468: live work-in-hand detail for `hand_agent` and `hand_company`, so cards and task pages show "Starts when…". */
  inHand?: InHandHoldDetail | null;
};

export type StartHoldLink = { companyId: string };

type Words = {
  tone: StartHoldTone;
  /** Board card: one line. */
  short: string;
  /** Task page: the full sentence. */
  full: string;
  /** Button label; absent means no button. */
  button?: string | ((h: StartHold) => string);
  /** Where the button goes; absent means no link button. */
  href?: (h: StartHold, c: StartHoldLink) => string;
  /** A button that does the fix on the spot (resume company) instead of opening a link. */
  action?: "resume_company";
  /** The red bar's own words (it is not about one task, so it never uses the full form). */
  bar?: { heading: string; text?: string; button?: string; action?: "resume_company" };
  /** The Dashboard Right now usage line when this hold stops every agent (Soo's section I). */
  usage?: { state: string; text: string; pill: string; linkText?: string | ((h: StartHold) => string); href?: (h: StartHold, c: StartHoldLink) => string };
  variants?: Partial<Record<StartHoldVariant, Partial<Words>>>;
};

const settings = (page: string) => (h: StartHold, c: StartHoldLink) => `#/settings/${c.companyId}/${page}`;
const runnerPage = (h: StartHold, c: StartHoldLink) => `#/settings/${c.companyId}/runner`;

export const START_HOLD_WORDS: Record<StartHoldCode, Words> = {
  account: {
    tone: "act",
    short: "Not started: no account",
    full: "{who} can't start this yet: there is no working account to pay for the work.",
    button: (h) => (h.workerOnly && h.ceoBlocked === false ? `Open ${holdWho(h.agentName)}` : "Connect an account"),
    href: (h) => (h.workerOnly && h.ceoBlocked === false ? (h.agentId ? `#/agents/${h.agentId}` : "#/agents") : "#/setup"),
  },
  funding: {
    tone: "act",
    short: "Not started: no account",
    full: "{who} can't start this yet: no account is chosen to pay for the work.",
    button: "Choose an account",
    href: () => "#/setup",
  },
  google_signin: {
    tone: "act",
    short: "Not started: Google sign-in needed",
    full: "{who} can't start this yet: Google needs you to sign in.",
    button: "Open Funding",
    href: settings("funding"),
  },
  runner: {
    tone: "act",
    short: "Not started: runner is off",
    full: "{who} can't start this yet: the runner, where agents work, isn't connected.",
    button: "Open the runner page",
    href: runnerPage,
  },
  fence: {
    tone: "act",
    short: "Not started: your choice needed",
    full: "{who} can't start this yet: the agent fence, the lock that keeps each agent to its own files, isn't working on this machine. Choose whether agents may work without it.",
    button: "Choose",
    href: (h, c) => (h.cardId ? `#/decisions/${h.cardId}` : runnerPage(h, c)),
    bar: { heading: "Your agents can't start yet.", text: " The agent fence, the lock that keeps each agent to its own files, isn't working on this machine. Nothing starts until you choose what to do.", button: "Choose" },
    usage: { state: "No agent can start yet", text: "First, choose how agents may work on this machine.", pill: "Can't start yet", linkText: (h) => (h.cardId ? "Decisions" : "Runner settings") },
    variants: {
      stopped: {
        tone: "act",
        short: "Not started: agents are stopped",
        full: "{who} can't start this yet: you chose to keep agents stopped on this machine.",
        button: "Change this",
        href: runnerPage,
        bar: { heading: "Your agents are stopped, as you chose.", text: " The agent fence isn't working on this machine.", button: "Change this" },
        usage: { state: "Agents are stopped, as you chose", text: "You can change this in the runner settings.", pill: "Agents stopped", linkText: "Runner settings" },
      },
    },
  },
  guard: {
    tone: "act",
    short: "Not started: your choice needed",
    full: "{who} can't start this yet: the network guard, which keeps agents off your home network, isn't working on this machine. Choose whether agents may work without it.",
    button: "Choose",
    href: (h, c) => (h.cardId ? `#/decisions/${h.cardId}` : runnerPage(h, c)),
    bar: { heading: "Your agents can't start yet.", text: " The network guard, which keeps agents off your home network, isn't working on this machine. Nothing starts until you choose what to do.", button: "Choose" },
    usage: { state: "No agent can start yet", text: "First, choose how agents may work on this machine.", pill: "Can't start yet", linkText: (h) => (h.cardId ? "Decisions" : "Runner settings") },
    variants: {
      stopped: {
        tone: "act",
        short: "Not started: agents are stopped",
        full: "{who} can't start this yet: you chose to keep agents stopped on this machine.",
        button: "Change this",
        href: runnerPage,
        bar: { heading: "Your agents are stopped, as you chose.", text: " The network guard isn't working on this machine.", button: "Change this" },
        usage: { state: "Agents are stopped, as you chose", text: "You can change this in the runner settings.", pill: "Agents stopped", linkText: "Runner settings" },
      },
    },
  },
  all_paused: {
    tone: "act",
    short: "Not started: all work stopped",
    full: "You stopped all work, so nothing new starts in any company. Press Resume at the top of the page.",
  },
  company_paused: {
    tone: "act",
    short: "Not started: company paused",
    full: "{company} is paused, so nothing new starts.",
    button: "Resume",
    action: "resume_company",
    bar: { heading: "{company} is paused", text: ", so nothing new starts.", button: "Resume", action: "resume_company" },
  },
  agent_paused: {
    tone: "act",
    short: "Not started: {who} is paused",
    full: "{who} is paused, so this waits. Press Start next to their name on the Agents page.",
    button: (h) => `Open ${holdWho(h.agentName)}`,
    href: (h, c) => (h.agentId ? `#/agents/${h.agentId}` : "#/agents"),
  },
  budget: {
    tone: "act",
    short: "Not started: spending limit reached",
    full: "A spending limit has been reached. This starts when you raise it.",
    button: "Open Funding",
    href: settings("funding"),
    variants: {
      reset: {
        full: "A spending limit has been reached. This starts when you raise it, or when it resets{until}.",
      },
    },
  },
  project_cap: {
    tone: "act",
    short: "Not started: monthly cap reached",
    full: "{project} has reached its monthly spending cap. This starts next month, or when you raise the cap.",
    button: "Open Projects",
    href: () => "#/projects",
  },
  ticket_cap: {
    tone: "act",
    short: "Not started: task's cost cap reached",
    full: "This task has reached its cost cap. It starts when you raise the cap for tasks in {project}.",
    button: "Open Projects",
    href: () => "#/projects",
  },
  plan: {
    tone: "act",
    short: "Not started: plan needs approval",
    full: "{who} has written a plan for this task. Work starts when the plan is approved.",
    button: "Open Decisions",
    href: () => "#/decisions",
  },
  starting: {
    tone: "starting",
    short: "Starting soon",
    full: "{who} has this and will start in a moment.",
  },
  unproven: {
    tone: "wait",
    short: "Checking this machine",
    full: "Boss Man is checking that agents can work safely on this machine. This starts when the check passes.",
    variants: {
      stale: {
        tone: "act",
        short: "Not started: safety check failed",
        full: "Boss Man can't confirm that agents can work safely on this machine, so this hasn't started.",
        button: "Open the runner page",
        href: runnerPage,
        bar: { heading: "Your agents can't start yet.", text: " Boss Man can't confirm that agents can work safely on this machine.", button: "Open the runner page" },
        usage: { state: "No agent can start yet", text: "Boss Man can't confirm that agents can work safely on this machine.", pill: "Can't start yet", linkText: "Runner settings" },
      },
    },
  },
  update: {
    tone: "wait",
    short: "Waiting for an update",
    full: "Boss Man is being updated. This starts when the update is done.",
  },
  wrapup: {
    tone: "wait",
    short: "Waiting for an update",
    full: "Agents are finishing their work before an update. This starts when the update is done.",
  },
  quiet_hours: {
    tone: "wait",
    short: "Waiting: quiet hours",
    full: "It is your quiet hours, so this waits. It starts when they end{until}.",
  },
  working_hours: {
    tone: "wait",
    short: "Waiting: outside working hours",
    full: "This is outside {who}'s working hours. It starts when they begin{until}.",
  },
  slots_agent: {
    tone: "wait",
    short: "Waiting for {who}",
    full: "{who} is on another task and starts this one afterwards.",
  },
  next_up: {
    tone: "wait",
    short: "Next up for {who}",
    full: "{who} starts this after the task they are on now.",
  },
  wip_agent: {
    tone: "wait",
    short: "Waiting for {who}",
    full: "{who} already has as many tasks in progress as you allow. This starts when one of them finishes.",
  },
  hand_agent: {
    tone: "wait",
    short: "Waiting for {who}",
    full: "{who} already has as many started but unfinished tasks as you allow. This starts by itself when enough of them are merged, done or cancelled.",
  },
  slots_company: {
    tone: "wait",
    short: "Waiting for a free place",
    full: "Other agents are working. This starts when one of them finishes.",
  },
  slots_all: {
    tone: "wait",
    short: "Waiting for a free place",
    full: "Other agents are working. This starts when one of them finishes.",
  },
  slots_background: {
    tone: "wait",
    short: "Waiting for a free place",
    full: "Other agents are working. This starts when one of them finishes.",
  },
  wip_company: {
    tone: "wait",
    short: "Waiting for a free place",
    full: "{company} already has as many tasks in progress as you allow. This starts when one of them finishes.",
  },
  hand_company: {
    tone: "wait",
    short: "Waiting for a free place",
    full: "{company} already has as many started but unfinished tasks as you allow, apart from any places kept for urgent work. This starts by itself when enough of them are merged, done or cancelled.",
  },
  queue: {
    tone: "wait",
    short: "Waiting: queue is long",
    full: "Finished work is still waiting to be checked. This starts when that queue is shorter.",
    variants: {
      ownerQueue: {
        tone: "act",
        short: "Waiting: items need you",
        full: "You set new tasks to wait while this many items need your answer. This starts when fewer are waiting.",
        button: "Open Decisions",
        href: () => "#/decisions",
      },
      ownerQueueBoth: {
        tone: "act",
        short: "Waiting: items need you",
        full: "New tasks wait because items need your answer and finished work is still waiting to be checked. This starts when both queues are shorter.",
        button: "Open Decisions",
        href: () => "#/decisions",
      },
    },
  },
  blocked: {
    tone: "wait",
    short: "Waiting on something else",
    full: "This can't start until what it waits on is finished.",
    variants: {
      question: {
        tone: "act",
        short: "Not started: your answer needed",
        full: "This can't start until you answer a question.",
        button: "Open Decisions",
        href: () => "#/decisions",
      },
    },
  },
  quota: {
    tone: "wait",
    short: "Waiting: usage limit reached",
    full: "The account that pays for {who} has little or no usage left for now. This starts when it resets{until}.",
  },
  used_up: {
    tone: "wait",
    short: "Waiting: usage limit reached",
    full: "The account that pays for {who} has little or no usage left for now. This starts when it resets{until}.",
    variants: {
      noReset: {
        full: "The account that pays for {who} has little or no usage left for now. Boss Man tries again{until}.",
      },
    },
  },
  share: {
    tone: "wait",
    short: "Waiting: usage limit reached",
    full: "{company} has used its share of the account that pays for {who}. This starts when there is room again{until}.",
    variants: {
      firm: {
        tone: "act",
        short: "Not started: no share of the account",
        full: "{company} has no share of the account that pays for {who}, so this can't start.",
        button: "Open Funding",
        href: settings("funding"),
      },
    },
  },
  budget_check: {
    tone: "starting",
    short: "Starting soon",
    full: "Boss Man couldn't check the budget. It tries again within a minute or so.",
  },
  unknown_reason: {
    tone: "wait",
    short: "Not started yet",
    full: "This hasn't started yet. Boss Man's record says: {reason}.",
  },
  no_start: {
    tone: "wait",
    short: "Not started",
    full: "This hasn't started, and nothing is set to start it. Send {who} a message on this task to start it.",
  },
};

/** "the CEO" for the CEO, else the agent's own name; capitalised at the start of a sentence. */
export function holdWho(agentName: string | null | undefined, sentenceStart = false): string {
  const name = !agentName ? "the assignee" : agentName === "CEO" ? "the CEO" : agentName;
  return sentenceStart ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}

function resolved(hold: Pick<StartHold, "code" | "variant">): Words {
  const base = START_HOLD_WORDS[hold.code];
  const v = hold.variant ? base.variants?.[hold.variant] : undefined;
  return v ? { ...base, ...v } : base;
}

type HoldFields = Pick<StartHold, "agentName" | "agentId" | "companyName" | "projectName" | "cardId" | "reason" | "until" | "ceoBlocked" | "workerOnly" | "kind" | "attempt" | "nextTryAt" | "installing" | "inHand">;
type HoldSourced = Pick<StartHold, "code" | "variant"> & HoldFields;

function fill(template: string, hold: HoldFields, who?: string): string {
  const atStart = template.startsWith("{who}");
  const whoText = who ? (atStart ? who.charAt(0).toUpperCase() + who.slice(1) : who) : holdWho(hold.agentName, atStart);
  const company = hold.companyName?.trim() || "The company";
  const project = hold.projectName?.trim() || "this project";
  return template
    .replace(/\{who\}/g, whoText)
    .replace(/\{company\}/g, company)
    .replace(/\{project\}/g, project)
    .replace(/\{reason\}/g, hold.reason?.trim() || "no reason recorded")
    .replace(/\{until\}/g, hold.until ?? "");
}

export function startHoldShort(hold: Pick<HoldSourced, "code" | "variant"> & HoldFields): string {
  if ((hold.code === "hand_agent" || hold.code === "hand_company") && hold.inHand) {
    const who = hold.inHand.full === "agent" ? holdWho(hold.agentName ?? hold.inHand.who) : (hold.companyName?.trim() || hold.inHand.who || null);
    return inHandStartsWhenShort({ ...hold.inHand, who });
  }
  return fill(resolved(hold).short, hold);
}

export function startHoldFull(hold: Pick<HoldSourced, "code" | "variant"> & HoldFields, who?: string): string {
  if ((hold.code === "hand_agent" || hold.code === "hand_company") && hold.inHand) {
    const whoName = hold.inHand.full === "agent" ? (who ?? holdWho(hold.agentName ?? hold.inHand.who)) : (hold.companyName?.trim() || hold.inHand.who || null);
    return inHandStartsWhenFull({ ...hold.inHand, who: whoName });
  }
  return fill(resolved(hold).full, hold, who);
}

export function startHoldButton(hold: Pick<HoldSourced, "code" | "variant"> & HoldFields): string | null {
  const b = resolved(hold).button;
  if (!b) return null;
  return typeof b === "function" ? fill(b(hold as StartHold), hold) : fill(b, hold);
}

export function startHoldAction(hold: Pick<StartHold, "code" | "variant">): "resume_company" | undefined {
  return resolved(hold).action;
}

export function startHoldHref(hold: Pick<HoldSourced, "code" | "variant"> & HoldFields, companyId: string): string | null {
  const href = resolved(hold).href;
  return href ? href(hold as StartHold, { companyId }) : null;
}

export function startHoldTone(hold: Pick<StartHold, "code" | "variant"> | StartHoldCode): StartHoldTone {
  const h = typeof hold === "string" ? { code: hold, variant: null } : hold;
  return resolved(h).tone;
}

export const isActHold = (hold: Pick<StartHold, "code" | "variant"> | StartHoldCode): boolean => startHoldTone(hold) === "act";

/** The red bar's words for one hold, or null when the bar says nothing for it (all work stopped has its own banner). */
export function startHoldBar(hold: Pick<HoldSourced, "code" | "variant"> & HoldFields, companyId: string): { heading: string; text?: string; button?: string; href?: string; action?: "resume_company" } | null {
  const w = resolved(hold);
  if (!w.bar) return null;
  return { heading: fill(w.bar.heading, hold), text: w.bar.text ? fill(w.bar.text, hold) : undefined, button: w.bar.button, href: w.href ? w.href(hold as StartHold, { companyId }) : undefined, action: w.bar.action };
}

/** The Dashboard Right now usage line for a hold that stops every agent, or null when section I gives none. */
export function startHoldUsage(hold: StartHold, companyId: string): { state: string; text: string; pill: string; href: string; linkText: string } | null {
  const w = resolved(hold);
  const u = w.usage;
  if (!u) return null;
  const href = (u.href ?? w.href)?.(hold, { companyId });
  const linkText = typeof u.linkText === "function" ? u.linkText(hold) : u.linkText;
  if (!href || !linkText) return null;
  return { state: fill(u.state, hold), text: fill(u.text, hold), pill: u.pill, href, linkText };
}

/** Soo's section J: what one company's Resume button says under itself when the request fails. */
export function resumeFailWords(companyName: string | null | undefined, status: number, code?: string | null): string {
  const raw = companyName?.trim();
  const company = raw || "this company";
  const Company = company.charAt(0).toUpperCase() + company.slice(1);
  if (status === 0 || status === 502 || status === 503 || status === 504) return `Boss Man didn't answer, so ${company} may still be paused. Wait a few seconds, then press Resume again.`;
  if (status === 401) return "You have been signed out. Sign in, then press Resume again.";
  if (status === 409 && code === "in_progress") return `${Company} is being deleted right now, so it can't be resumed.`;
  if (status === 404) return `${Company} no longer exists. Reload the page.`;
  return `Something went wrong, so ${company} may still be paused. Wait a few seconds, then press Resume again.`;
}

export type StartPromiseBlock = { items?: Array<{ id: string }>; holds?: StartHold[]; noFunding?: string[]; ceoBlocked?: boolean; companyId?: string };

/** The wizard's tick and the Board's new-task form (section C of Soo's page). */
export function startPromise(input: { block: StartPromiseBlock | null; assigneeId: string; assigneeName: string; companyName: string; companyId: string; mode: "wizard" | "board" }): { text: string; link?: { href: string; label: string } } | null {
  const { block, assigneeId, assigneeName, companyName, mode } = input;
  const who = assigneeName === "CEO" ? "the CEO" : assigneeName;
  const capWho = who.charAt(0).toUpperCase() + who.slice(1);
  const say = (they: string, plain: string) => (mode === "wizard" ? `Give it to ${who}. ${they}` : `${capWho} ${plain}`);
  if (!block) return mode === "wizard" ? { text: `Give it to ${who}.` } : null;
  const holds = (block.holds ?? []).filter((h) => !h.agentId || h.agentId === assigneeId);
  const items = block.items ?? [];
  const legacy = !Array.isArray(block.holds);
  const noAccount = holds.some((h) => h.code === "account" || h.code === "funding") || (legacy ? items.some((i) => i.id === "claude" || i.id === "funding") : (block.noFunding ?? []).includes(assigneeId));
  const noRunner = holds.some((h) => h.code === "runner") || (legacy && items.some((i) => i.id === "runner"));
  const choice = holds.find((h) => (h.code === "fence" || h.code === "guard") && h.variant !== "stopped");
  const stopped = holds.find((h) => (h.code === "fence" || h.code === "guard") && h.variant === "stopped");
  const allPaused = holds.some((h) => h.code === "all_paused");
  const companyPaused = holds.some((h) => h.code === "company_paused");
  const agentPaused = holds.some((h) => h.code === "agent_paused");
  const others = holds.filter((h) => !["account", "funding", "runner", "fence", "guard", "all_paused", "company_paused", "agent_paused"].includes(h.code));
  if (choice) {
    const href = startHoldHref(choice, block.companyId ?? input.companyId);
    return { text: say("They can't start until you choose how agents may work on this machine.", "can't start until you choose how agents may work on this machine."), ...(href ? { link: { href, label: "Choose now" } } : {}) };
  }
  if (stopped) {
    const href = startHoldHref(stopped, block.companyId ?? input.companyId) ?? `#/settings/${input.companyId}/runner`;
    return { text: say("They can't start while agents are stopped on this machine.", "can't start while agents are stopped on this machine."), link: { href, label: "Change this" } };
  }
  if (allPaused) return { text: say("They start once you resume all work.", "starts once you resume all work.") };
  if (companyPaused) return { text: say(`They start once ${companyName} is resumed.`, `starts once ${companyName} is resumed.`) };
  if (agentPaused) return { text: say("They start once you press Start next to their name on the Agents page.", "starts once you press Start next to their name on the Agents page.") };
  if (noAccount && noRunner) return { text: say("They start once an account and the runner are connected.", "starts once an account and the runner are connected.") };
  if (noAccount) return { text: say("They start once an account is connected.", "starts once an account is connected.") };
  if (noRunner) return { text: say("They start once the runner is connected.", "starts once the runner is connected.") };
  if (others.length) return { text: say("They start when they can; the task says what it is waiting for.", "starts when they can; the task says what it is waiting for.") };
  return { text: mode === "wizard" ? `Give it to ${who} now. They start within a minute or so, if they are free.` : `${capWho} starts within a minute or so, if they are free.` };
}
